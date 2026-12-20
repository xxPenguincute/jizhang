// 「云同步（GitHub 直写）」的端到端测试
// 零依赖：Node 22 自带 WebSocket + 本机 Google Chrome（headless，走 CDP）
// 用法（项目根目录）：node tests/test-cloud.mjs
//
// 做法：本地起一个静态服务 + 一个假 GitHub Contents API（/__gh/...），
// 用 Page.addScriptToEvaluateOnNewDocument 把页面里的 https://api.github.com 改写到本地假接口，
// 然后用同一浏览器换 localStorage 模拟「设备 A / 设备 B」两台设备。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8794;
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const TOKEN = 'test-token-1234567890abcdef';
const GOOD_AUTH = 'Bearer ' + TOKEN;

let fail = 0;
const check = (ok, what) => { if (ok) console.log('  ✓', what); else { fail++; console.log('  ✗', what); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- 假 GitHub ---------- */
const ghFiles = new Map();   // name -> {sha, content(base64)}
let ghSeq = 0;
let ghCalls = [];            // {method, path}
let ghFail = null;           // '500'
let ghPermPush = true;
const ghPushNames = [];

const readBody = req => new Promise(resolve => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
});
const sendJson = (res, status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };

async function handleGh(req, res, u) {
  const p = u.pathname.slice('/__gh'.length);
  ghCalls.push({ method: req.method, path: p });
  if (ghFail) return sendJson(res, 500, { message: 'Server Error' });
  // 公开仓库：不带 Authorization 的 GET 允许（匿名只读）；带了错误 token 一律 401；写操作必须带对 token
  const auth = req.headers.authorization || '';
  if (auth && auth !== GOOD_AUTH) return sendJson(res, 401, { message: 'Bad credentials' });
  const authed = auth === GOOD_AUTH;
  const repoPath = '/repos/xxPenguincute/jizhang';
  if (req.method === 'GET' && p === repoPath) {
    return sendJson(res, 200, { full_name: 'xxPenguincute/jizhang', permissions: { push: ghPermPush, pull: true } });
  }
  if (p.indexOf(repoPath + '/contents') === 0) {
    const rest = p.slice((repoPath + '/contents').length);
    if (rest === '' || rest === '/') {
      if (req.method !== 'GET') return sendJson(res, 405, { message: 'Method Not Allowed' });
      const arr = [...ghFiles.entries()].map(([name, f]) => ({ name, path: name, type: 'file', sha: f.sha, size: f.content.length }));
      return sendJson(res, 200, arr);
    }
    const name = decodeURIComponent(rest.replace(/^\//, ''));
    if (req.method === 'GET') {
      const f = ghFiles.get(name);
      if (!f) return sendJson(res, 404, { message: 'Not Found' });
      return sendJson(res, 200, { name, path: name, type: 'file', sha: f.sha, encoding: 'base64', content: f.content });
    }
    if (req.method === 'PUT') {
      if (!authed) return sendJson(res, 401, { message: 'Bad credentials' });
      let body = {};
      try { body = JSON.parse(await readBody(req)); } catch (e) {}
      if (typeof body.content !== 'string') return sendJson(res, 422, { message: 'Invalid content' });
      const cur = ghFiles.get(name);
      if (cur) { if (body.sha !== cur.sha) return sendJson(res, 409, { message: 'sha mismatch' }); }
      else if (body.sha) return sendJson(res, 422, { message: 'sha not found' });
      const sha = 'sha' + (++ghSeq);
      ghFiles.set(name, { sha, content: body.content });
      ghPushNames.push(name);
      return sendJson(res, 200, { content: { path: name, sha } });
    }
  }
  return sendJson(res, 404, { message: 'Not Found' });
}

const snapOf = name => {
  const f = ghFiles.get(name);
  if (!f) return null;
  try { return JSON.parse(Buffer.from(f.content, 'base64').toString('utf8')); } catch (e) { return null; }
};

/* ---------- 静态服务 ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.json': 'application/json; charset=utf-8', '.js': 'text/javascript', '.png': 'image/png' };
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname.startsWith('/__gh/')) return handleGh(req, res, u);
  if (u.pathname === '/inbox.json') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"version":1,"records":[]}'); return; }
  const rel = u.pathname === '/' ? '/index.html' : u.pathname;
  const file = path.join(ROOT, decodeURIComponent(rel));
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});

/* ---------- CDP ---------- */
function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const pending = new Map();
    const listeners = new Map();
    ws.onopen = () => resolve({
      send(method, params = {}) {
        return new Promise((res, rej) => { const i = ++id; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); });
      },
      on(method, fn) { if (!listeners.has(method)) listeners.set(method, []); listeners.get(method).push(fn); },
      close() { try { ws.close(); } catch {} },
    });
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) {
        const { res, rej } = pending.get(m.id); pending.delete(m.id);
        m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
      } else if (m.method && listeners.has(m.method)) {
        for (const f of listeners.get(m.method)) f(m.params);
      }
    };
    ws.onerror = () => reject(new Error('CDP WebSocket 连接失败'));
  });
}

async function main() {
  if (!fs.existsSync(CHROME)) { console.error('找不到 Google Chrome：' + CHROME); process.exit(2); }
  await new Promise(r => server.listen(PORT, '127.0.0.1', r));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'jz-chrome-'));
  const chrome = spawn(CHROME, [
    '--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + profile,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--disable-background-networking', '--disable-gpu', '--hide-scrollbars',
    '--no-sandbox', '--disable-dev-shm-usage', 'about:blank',
  ], { stdio: 'ignore' });
  const watchdog = setTimeout(() => { console.error('测试超时'); try { chrome.kill(); } catch {} process.exit(1); }, 120000);
  watchdog.unref?.();

  let cdp;
  try {
    const portFile = path.join(profile, 'DevToolsActivePort');
    for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) await sleep(100);
    const [dport] = fs.readFileSync(portFile, 'utf8').split('\n');
    const tgt = await (await fetch(`http://127.0.0.1:${dport}/json/new?about:blank`, { method: 'PUT' })).json();
    cdp = await connect(tgt.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    // 页面脚本跑之前：confirm 一律同意；把 api.github.com 的 fetch 改写到本地假接口
    const shim = `(() => {
      window.confirm = () => true;
      const realFetch = window.fetch.bind(window);
      window.fetch = function(input, init){
        let url = (typeof input === 'string') ? input : ((input && input.url) || '');
        if(url.indexOf('https://api.github.com') === 0){
          url = 'http://127.0.0.1:${PORT}/__gh' + url.slice('https://api.github.com'.length);
          if(typeof input === 'string') input = url;
        }
        return realFetch(input, init);
      };
    })();`;
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: shim });

    const errs = [];
    cdp.on('Runtime.exceptionThrown', p => errs.push('EXCEPTION: ' + (p.exceptionDetails.exception?.description || p.exceptionDetails.text)));
    cdp.on('Runtime.consoleAPICalled', p => { if (p.type === 'error') errs.push('CONSOLE error: ' + p.args.map(a => a.value ?? a.description ?? '').join(' ')); });

    const evalJS = async expr => {
      const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    };
    const waitFor = async (fn, timeout = 8000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < timeout) {
        try { const v = await fn(); if (v) return v; } catch (e) {}
        await sleep(100);
      }
      return false;
    };
    const reload = async () => {
      await cdp.send('Page.reload', { ignoreCache: true });
      await sleep(150);
      await waitFor(() => evalJS(`document.readyState === 'complete'`));
    };
    const text = sel => evalJS(`(document.querySelector(${JSON.stringify(sel)})||{}).textContent || ''`);
    const getData = async () => JSON.parse(await evalJS(`localStorage.getItem('jz_data_v1')`));
    const getSync = async () => JSON.parse(await evalJS(`localStorage.getItem('jz_sync_v1')`));
    const snapStorage = async () => JSON.parse(await evalJS(`JSON.stringify({d: localStorage.getItem('jz_data_v1'), s: localStorage.getItem('jz_sync_v1')})`));
    const restoreStorage = async (obj) => {
      await evalJS(`(()=>{ localStorage.setItem('jz_data_v1', ${JSON.stringify(obj.d)}); localStorage.setItem('jz_sync_v1', ${JSON.stringify(obj.s)}); })()`);
      await reload();
    };
    const nav = async view => {
      await evalJS(`document.querySelector('nav button[data-view="${view}"]').click()`);
      await sleep(250);
    };
    const flat = s => s.replace(/\s+/g, '');

    const SEED = `(() => {
      const f = d => d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
      const d0 = f(new Date());
      localStorage.removeItem('jz_sync_v1');
      localStorage.setItem('jz_data_v1', JSON.stringify({
        version: 1,
        settings: { startDay: 1, updatedAt: 100 },
        budget: { amount: 3000, excludeRent: true, updatedAt: 100 },
        categories: {
          expense: [{n:'餐饮',e:'🍚'},{n:'交通',e:'🚇'}],
          income: [{n:'工资',e:'💰'}],
          updatedAt: 100
        },
        records: [
          {id:'a1', type:'expense', amount:38.5, category:'餐饮', date:d0, note:'牛肉面', createdAt:1000, updatedAt:1000},
          {id:'a2', type:'income', amount:18600, category:'工资', date:d0, note:'', createdAt:2000, updatedAt:2000}
        ]
      }));
    })()`;

    console.log('【1】未填 token：匿名只读拉取，不写任何文件');
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/index.html` });
    await waitFor(() => evalJS(`document.readyState === 'complete' && !!document.getElementById('ledgerList')`));
    await evalJS(SEED);
    await reload();
    await waitFor(async () => (await text('#sumExpense')).trim() === '38.50');
    await nav('settings');
    await waitFor(async () => (await text('#cloudState')).trim().includes('只读同步'), 5000);
    check((await text('#cloudState')).trim().includes('只读同步'), `设置页显示「只读同步（未填 token）」（实际：${(await text('#cloudState')).trim()}）`);
    check(await evalJS(`!!document.getElementById('cloudNowBtn') && document.getElementById('cloudNowBtn').textContent === '读取云端'`), '无 token 时也有「读取云端」按钮');
    check(ghCalls.length > 0 && ghCalls.every(c => c.method === 'GET'), `只发匿名 GET 读取公开仓库（实际 ${ghCalls.length} 次）`);
    check(ghPushNames.length === 0 && ghFiles.size === 0, '没填 token 时不会写任何文件');
    check(await evalJS(`localStorage.getItem('jz_sync_v1') !== null && JSON.parse(localStorage.getItem('jz_sync_v1')).deviceId.length >= 4`), '已生成并保存本机设备 id');

    console.log('【2】错误的 token：提示无效，不保存');
    await evalJS(`document.getElementById('cloudTokenInput').value = 'bad-token-xxxxxxxxxxxxxxxxxxxx'; document.getElementById('cloudSaveBtn').click()`);
    const badToast = await waitFor(async () => (await text('#toast')).includes('token 无效'), 5000);
    check(!!badToast, `toast 提示 token 无效（实际：${JSON.stringify((await text('#toast')).trim())}）`);
    await sleep(300);
    check((await text('#cloudState')).trim().includes('只读同步'), '状态仍为只读同步（没有变成已开启）');
    check((await getSync()).token === '', '没有保存错误的 token');
    check(ghFiles.size === 0, '没有写任何文件');

    console.log('【3】正确的 token：校验通过 → 推送本机清单');
    await evalJS(`document.getElementById('cloudTokenInput').value = ${JSON.stringify(TOKEN)}; document.getElementById('cloudSaveBtn').click()`);
    const pushedFirst = await waitFor(async () => {
      const s = await getSync();
      return s && s.token === TOKEN && s.ownSha && ghFiles.has('ledger-' + s.deviceId + '.json');
    }, 8000);
    check(!!pushedFirst, 'token 已保存并推送了本机 ledger 文件');
    const syncA = await getSync();
    const aFile = 'ledger-' + syncA.deviceId + '.json';
    check(syncA.lastSyncAt > 0, '记录了上次同步时间');
    check(syncA.deviceName === '电脑', `设备名默认按 UA 取（实际：${syncA.deviceName}）`);
    await waitFor(async () => (await text('#cloudState')).trim().includes('上次同步'), 4000);
    check((await text('#cloudState')).trim().includes('上次同步'), '设置页显示「上次同步 hh:mm」');
    check(await evalJS(`document.getElementById('cloudTokenInput').value === ''`), '保存后输入框清空，不回显 token');
    const snapA1 = snapOf(aFile);
    check(!!snapA1 && snapA1.deviceId === syncA.deviceId && snapA1.data.records.length === 2, '清单文件包含设备 id 与 2 笔记录');
    check(snapA1.data.settings.startDay === 1 && snapA1.data.settings.updatedAt === 100, '清单含设置（startDay + updatedAt）');
    check(snapA1.data.budget.amount === 3000 && snapA1.data.budget.excludeRent === true, '清单含预算设置');
    check(snapA1.data.records.some(r => r.id === 'a1' && r.amount === 38.5 && r.note === '牛肉面'), '清单含记录原文（牛肉面 38.5）');
    check(ghPushNames.filter(n => n === aFile).length === 1, '首次同步只写了一次自己的清单');

    const savedA = await snapStorage();

    console.log('【4】设备 B：换一份本机存储 → 打开即拉到 A 的账和设置');
    await evalJS(`(()=>{
      localStorage.setItem('jz_sync_v1', JSON.stringify({token: ${JSON.stringify(TOKEN)}, deviceId:'pc01', deviceName:'电脑B', lastSyncAt:0, ownSha:'', seen:{}}));
      localStorage.removeItem('jz_data_v1');
    })()`);
    await reload();
    const bGot = await waitFor(async () => {
      const d = await getData();
      return d && d.records && d.records.length === 2;
    }, 8000);
    check(!!bGot, 'B 打开后合并到 A 的 2 笔记录');
    const bData1 = await getData();
    const bA1 = bData1.records.find(r => r.id === 'a1');
    check(!!bA1 && bA1.amount === 38.5 && bA1.note === '牛肉面', 'B 拿到 A 的记录（牛肉面 38.5）');
    check(bData1.settings.startDay === 1 && bData1.budget.amount === 3000, 'B 拿到 A 的设置与预算');
    check(bData1.categories.expense.length === 2 && bData1.categories.expense.some(c => c.n === '交通'), 'B 采用 A 的分类列表（只有 2 个）');
    check((await evalJS(`document.getElementById('ledgerList').innerText`)).includes('牛肉面'), 'B 的账本页面渲染出合并进来的记录');
    const bFileCreated = await waitFor(async () => {
      const s = snapOf('ledger-pc01.json');
      return s && s.deviceId === 'pc01' && s.data.records.length === 2;
    }, 6000);
    check(!!bFileCreated, 'B 首次同步后生成自己的清单 ledger-pc01.json（含合并来的 2 笔）');

    console.log('【5】设备 B：记一笔 25 + 周期改 10 号 + 预算 5000 → 自动推送 ledger-pc01.json');
    await evalJS(`document.getElementById('fab').click()`);
    await sleep(350);
    await evalJS(`(()=>{ document.querySelector('#keypad .key[data-k="2"]').click(); document.querySelector('#keypad .key[data-k="5"]').click(); document.querySelector('#keypad .key[data-k="ok"]').click(); })()`);
    await waitFor(async () => (await getData()).records.length === 3, 4000);
    await nav('settings');
    await evalJS(`(()=>{ const sel = document.getElementById('startDaySel'); sel.value = '10'; sel.dispatchEvent(new Event('change')); })()`);
    await sleep(300);
    await evalJS(`document.getElementById('btnBudget').click()`);
    await sleep(350);
    await evalJS(`document.getElementById('budgetAmt').value = '5000'; document.getElementById('budgetSave').click()`);
    await sleep(400);
    const bData2 = await getData();
    const newRec = bData2.records.find(r => r.amount === 25);
    check(!!newRec && newRec.id && newRec.type === 'expense' && newRec.category === '餐饮', 'B 记的 25 元记录已保存到本机');
    check(bData2.settings.startDay === 10 && bData2.settings.updatedAt > 100, 'B 的 startDay=10 且 updatedAt 已更新');
    check(bData2.budget.amount === 5000 && bData2.budget.updatedAt > 100, 'B 的预算 5000 且 updatedAt 已更新');
    const pushedB = await waitFor(async () => {
      const s = snapOf('ledger-pc01.json');
      return s && s.data && s.data.settings.startDay === 10 && s.data.budget.amount === 5000 &&
        s.data.records.length === 3 && s.data.records.some(r => r.amount === 25);
    }, 10000);
    check(!!pushedB, 'B 的新记录 / 新设置 / 新预算自动推送到了 ledger-pc01.json');
    const savedB = await snapStorage();

    console.log('【6】回到设备 A：打开即合并 B 的记录、预算与周期');
    await restoreStorage(savedA);
    const aGot = await waitFor(async () => {
      const d = await getData();
      return d && d.records && d.records.length === 3 && d.settings.startDay === 10;
    }, 8000);
    check(!!aGot, 'A 打开后合并到 B 的 3 笔记录与 startDay=10');
    const aData1 = await getData();
    check(aData1.records.some(r => r.amount === 25), 'A 拿到 B 记的 25 元那笔');
    check(aData1.budget.amount === 5000, 'A 采纳了 B 改的预算 5000');
    check(aData1.budget.excludeRent === true, '预算其他字段保持（房租不计入）');
    await waitFor(async () => flat(await text('#sumExpense')) === '63.50', 4000);
    check(flat(await text('#sumExpense')) === '63.50', `A 的账本合计变为 63.50（38.5 + 25，实际 ${flat(await text('#sumExpense'))}）`);
    const aRepushed = await waitFor(async () => {
      const s = snapOf(aFile);
      return s && s.data.records.length === 3 && s.data.settings.startDay === 10;
    }, 8000);
    check(!!aRepushed, 'A 合并后把自己的清单也更新为完整状态（含 B 那笔与 startDay=10）');
    const savedA2 = await snapStorage();

    console.log('【7】A 修改已有记录（38.5 → 50）→ B 打开看到新金额');
    await nav('ledger');
    await evalJS(`document.querySelector('.row[data-id="a1"]').click()`);
    await sleep(400);
    await evalJS(`(()=>{ for(let i=0;i<6;i++) document.querySelector('#keypad .key[data-k="del"]').click(); document.querySelector('#keypad .key[data-k="5"]').click(); document.querySelector('#keypad .key[data-k="0"]').click(); document.querySelector('#keypad .key[data-k="ok"]').click(); })()`);
    const aEdited = await waitFor(async () => (await getData()).records.find(r => r.id === 'a1').amount === 50, 4000);
    check(!!aEdited, 'A 把牛肉面改成 50');
    const aEditPushed = await waitFor(async () => {
      const s = snapOf(aFile);
      const r = s && s.data.records.find(x => x.id === 'a1');
      return r && r.amount === 50 && r.updatedAt > 1000;
    }, 8000);
    check(!!aEditPushed, '修改后的记录（含新 updatedAt）推送成功');
    await restoreStorage(savedB);
    const bGotEdit = await waitFor(async () => {
      const d = await getData();
      const r = d && d.records.find(x => x.id === 'a1');
      return r && r.amount === 50;
    }, 8000);
    check(!!bGotEdit, 'B 打开后 a1 被更新为 50（按 updatedAt 取新）');
    const bRepush = await waitFor(async () => {
      const s = snapOf('ledger-pc01.json');
      const r = s && s.data.records.find(x => x.id === 'a1');
      return r && r.amount === 50;
    }, 8000);
    check(!!bRepush, 'B 合并后把 a1=50 回写到 ledger-pc01.json');
    const savedB2 = await snapStorage();

    console.log('【8】A 删除一笔（工资）→ B 打开同步删除');
    await restoreStorage(savedA2);
    await waitFor(async () => (await getData()).records.length === 3, 8000);
    check((await evalJS(`!!document.querySelector('.row[data-id="a2"]')`)) === true, 'A 账本里能看到待删除的工资那笔');
    await evalJS(`document.querySelector('.row[data-id="a2"]').click()`);
    await sleep(400);
    await evalJS(`document.getElementById('entryDelete').click()`);
    const aDeleted = await waitFor(async () => {
      const d = await getData();
      return d.records.length === 2 && !d.records.some(r => r.id === 'a2') && d.deleted && d.deleted.a2 > 0;
    }, 4000);
    check(!!aDeleted, 'A 删除记录并写入墓碑 deleted.a2');
    const delPushed = await waitFor(async () => {
      const s = snapOf(aFile);
      return s && !s.data.records.some(r => r.id === 'a2') && s.data.deleted && s.data.deleted.a2 > 0;
    }, 8000);
    check(!!delPushed, '删除与墓碑推送到了 ledger-A');
    await restoreStorage(savedB2);
    const bGotDel = await waitFor(async () => {
      const d = await getData();
      return d && d.records.length === 2 && !d.records.some(r => r.id === 'a2') && d.deleted && d.deleted.a2 > 0;
    }, 8000);
    check(!!bGotDel, 'B 打开后 a2 被墓碑删掉，且本机也记下 deleted.a2');
    check(!(await evalJS(`document.getElementById('ledgerList').innerText`)).includes('工资'), 'B 账本页面不再显示工资那笔');

    console.log('【9】同步失败提示与恢复');
    await nav('settings');
    ghFail = '500';
    await evalJS(`document.getElementById('cloudNowBtn').click()`);
    const failShown = await waitFor(async () => (await text('#cloudState')).includes('同步失败'), 6000);
    check(!!failShown, `失败时设置页显示「同步失败：…」（实际：${JSON.stringify((await text('#cloudState')).trim())}）`);
    check(flat(await text('#cloudState')).includes('GitHub服务暂时不可用'), '失败原因可读（GitHub 服务暂时不可用）');
    ghFail = null;
    await evalJS(`document.getElementById('cloudNowBtn').click()`);
    const recovered = await waitFor(async () => (await text('#cloudState')).includes('上次同步') && !(await text('#cloudState')).includes('失败'), 8000);
    check(!!recovered, '网络恢复后点「立即同步」状态回到上次同步');

    console.log('【10】磁盘上的合并规则细测（直接调 mergeCloudSnapshot）');
    const savedCur = await snapStorage();
    const r1 = await evalJS(`(()=>{
      const before = data.records.find(r => r.id === 'a1');
      mergeCloudSnapshot({data:{records:[{id:'a1',type:'expense',amount:999,category:'餐饮',date:before.date,note:'旧',createdAt:1000,updatedAt:1500}]}});
      const afterOld = data.records.find(r => r.id === 'a1').amount;
      mergeCloudSnapshot({data:{records:[{id:'a1',type:'expense',amount:66,category:'餐饮',date:before.date,note:'新',createdAt:1000,updatedAt:9999999999998}]}});
      const afterNew = data.records.find(r => r.id === 'a1');
      return {before: before.amount, afterOld, afterNewAmt: afterNew.amount, afterNewNote: afterNew.note};
    })()`);
    check(r1.afterOld === r1.before, '更旧时间戳的远端记录不覆盖本地（999 无效）');
    check(r1.afterNewAmt === 66 && r1.afterNewNote === '新', '更新时间戳的远端记录覆盖本地（66/新）');
    const r2 = await evalJS(`(()=>{
      const rec = data.records.find(r => r.id === 'a1');
      mergeCloudSnapshot({data:{records:[{id:'a1',type:'expense',amount:77,category:'餐饮',date:rec.date,note:'x',createdAt:1000,updatedAt:9999999999990}]}});
      const amtBeforeDel = data.records.find(r => r.id === 'a1').amount;
      mergeCloudSnapshot({data:{deleted:{a1: 9999999999999}}});
      const gone = !data.records.some(r => r.id === 'a1');
      mergeCloudSnapshot({data:{records:[{id:'a1',type:'expense',amount:88,category:'餐饮',date:rec.date,note:'y',createdAt:1000,updatedAt:9999999999995}]}});
      const stillGone = !data.records.some(r => r.id === 'a1');
      return {amtBeforeDel, gone, stillGone};
    })()`);
    check(r2.amtBeforeDel === 66, '（确认未被上一步之外改动）');
    check(r2.gone === true, '新墓碑能删除已有记录');
    check(r2.stillGone === true, '即使再收到更旧时间的同 id 记录，也不会复活');
    const r3 = await evalJS(`(()=>{
      const T = Date.now() + 500000;
      const beforeCount = data.records.length;
      mergeCloudSnapshot({data:{
        clearedAt: T,
        records: [
          {id:'old-1', type:'expense', amount:10, category:'餐饮', date:'2026-12-01', note:'旧', createdAt:T-5000, updatedAt:T-5000},
          {id:'new-1', type:'expense', amount:20, category:'餐饮', date:'2026-12-19', note:'新', createdAt:T+5000, updatedAt:T+5000}
        ],
        deleted: { 'old-0': T }
      }});
      const ids = data.records.map(r => r.id);
      return {beforeCount, hasOld: ids.includes('old-1'), hasNew: ids.includes('new-1'), clearedAt: data.clearedAt};
    })()`);
    check(r3.hasOld === false, '清空水位线之前的远端记录被丢弃');
    check(r3.hasNew === true, '清空水位线之后的新记录仍能进来');
    check(r3.clearedAt > 0, '清空水位线已合并记录');
    const r4 = await evalJS(`(()=>{
      const cur = JSON.parse(JSON.stringify({s: data.settings.startDay, b: data.budget.amount, cats: data.categories.expense.map(c=>c.n)}));
      mergeCloudSnapshot({data:{
        settings:{startDay:25, updatedAt:5},
        budget:{amount:1, excludeRent:false, updatedAt:5},
        categories:{expense:[{n:'X',e:'😀'}], income:[{n:'Y',e:'💰'}], updatedAt:5}
      }});
      const afterOld = {s: data.settings.startDay, b: data.budget.amount, cats: data.categories.expense.map(c=>c.n)};
      mergeCloudSnapshot({data:{
        settings:{startDay:25, updatedAt:9999999999999},
        budget:{amount:1, excludeRent:false, updatedAt:9999999999999},
        categories:{expense:[{n:'X',e:'😀'}], income:[{n:'Y',e:'💰'}], updatedAt:9999999999999}
      }});
      const afterNew = {s: data.settings.startDay, b: data.budget.amount, cats: data.categories.expense.map(c=>c.n), rent: data.budget.excludeRent};
      return {cur, afterOld, afterNew};
    })()`);
    check(JSON.stringify(r4.afterOld) === JSON.stringify(r4.cur), '设置/预算/分类：更旧的远端不覆盖');
    check(r4.afterNew.s === 25 && r4.afterNew.b === 1 && r4.afterNew.rent === false && r4.afterNew.cats.join() === 'X', '设置/预算/分类：更新的远端覆盖并保留字段');
    const r5 = await evalJS(`(()=>{
      const before = data.records.length;
      mergeCloudSnapshot({data:{records:[
        {id:'bad-1', type:'transfer', amount:10, category:'餐饮', date:'2026-12-19'},
        {id:'bad-2', type:'expense', amount:-5, category:'餐饮', date:'2026-12-19'},
        {id:'bad-3', type:'expense', amount:5, category:'餐饮', date:'2026/12/19'},
        {id:'', type:'expense', amount:5, category:'餐饮', date:'2026-12-19'}
      ]}});
      return {before, after: data.records.length};
    })()`);
    check(r5.after === r5.before, '非法远端记录（类型/金额/日期/id）全部丢弃');

    console.log('【11】旧数据（没有 updatedAt）的改动也能合并，且各端收敛');
    const legacyRes = await evalJS(`(()=>{
      const bak = JSON.parse(JSON.stringify(data));
      // 一台设备：什么都还没在云同步后改过（updatedAt 全是 0，记录也没有 updatedAt）
      data.settings = { startDay: 1, updatedAt: 0 };
      data.budget = { amount: 0, excludeRent: true, updatedAt: 0 };
      data.deleted = {};
      data.clearedAt = 0;
      data.categories = { expense: [{n:'餐饮',e:'🍚'}], income: [{n:'工资',e:'💰'}], updatedAt: 0 };
      data.records = [
        {id:'L1', type:'expense', amount:10, category:'餐饮', date:'2026-12-19', note:'旧账', createdAt:1000},
        {id:'L2', type:'expense', amount:20, category:'餐饮', date:'2026-12-19', note:'房租', createdAt:2000}
      ];
      // 另一台设备：之前在旧版 App 改过预算 4000、起始日 25、加过分类、排除过 L2
      const remoteLegacy = {
        settings: { startDay: 25, updatedAt: 0 },
        budget: { amount: 4000, excludeRent: true, updatedAt: 0 },
        categories: { expense: [{n:'餐饮',e:'🍚'},{n:'交通',e:'🚇'}], income: [{n:'工资',e:'💰'}], updatedAt: 0 },
        records: [
          {id:'L1', type:'expense', amount:10, category:'餐饮', date:'2026-12-19', note:'旧账', createdAt:1000},
          {id:'L2', type:'expense', amount:20, category:'餐饮', date:'2026-12-19', note:'房租', createdAt:2000, exclude:true}
        ]
      };
      const c1 = mergeCloudSnapshot({ data: remoteLegacy });
      const got = { changed:c1, sd:data.settings.startDay, bud:data.budget.amount,
        cats:data.categories.expense.length, ex: !!data.records.find(r=>r.id==='L2').exclude };
      // 反向：远端是不带 exclude 的旧记录，不能把已排除的改回来
      const c2 = mergeCloudSnapshot({ data: { records: [
        {id:'L2', type:'expense', amount:20, category:'餐饮', date:'2026-12-19', note:'房租', createdAt:2000}
      ] } });
      const kept = !!data.records.find(r=>r.id==='L2').exclude && c2 === false;
      // 另一台原本预算 800 的旧设备，合并 4000 会采纳 4000
      const b0 = data.budget;
      data.budget = { amount: 800, excludeRent: true, updatedAt: 0 };
      const c3 = mergeCloudSnapshot({ data: { budget: { amount: 4000, excludeRent: true, updatedAt: 0 } } });
      const upTo = data.budget.amount;
      data.budget = { amount: 4000, excludeRent: true, updatedAt: 0 };
      const c4 = mergeCloudSnapshot({ data: { budget: { amount: 800, excludeRent: true, updatedAt: 0 } } });
      const stays = data.budget.amount;
      data.budget = b0;
      data = bak;
      return { got, kept, c3, upTo, c4, stays };
    })()`);
    check(legacyRes.got.changed === true && legacyRes.got.bud === 4000, `旧预算 4000 能覆盖默认的 0（实际：${legacyRes.got.bud}）`);
    check(legacyRes.got.sd === 25 && legacyRes.got.cats === 2, '旧起始日 25 与旧分类列表能合并进来');
    check(legacyRes.got.ex === true, '旧版排除的那笔 L2 能合并为已排除');
    check(legacyRes.kept === true, '远端未排除的旧记录不会把排除状态改回去');
    check(legacyRes.c3 === true && legacyRes.upTo === 4000 && legacyRes.c4 === false && legacyRes.stays === 4000, '两边旧预算不同时都收敛到同一个值（4000）');

    console.log('【12】合并规则升级：清空 seen 后重新拉取其他设备清单');
    const filesBak = new Map(ghFiles);
    ghFiles.clear();
    const legacySnap = {
      version: 1, deviceId: 'legacy', deviceName: '旧设备', updatedAt: 1,
      data: {
        version: 1,
        settings: { startDay: 28, updatedAt: 555 },
        budget: { amount: 4321, excludeRent: true, updatedAt: 555 },
        categories: { expense: [{n:'餐饮',e:'🍚'},{n:'交通',e:'🚇'}], income: [{n:'工资',e:'💰'}], updatedAt: 555 },
        records: [{id:'legacy-1', type:'expense', amount:12, category:'餐饮', date:'2026-12-19', note:'旧设备账', createdAt:555, updatedAt:555}],
        deleted: {}, clearedAt: 0
      }
    };
    ghFiles.set('ledger-legacy.json', { sha: 'sha-legacy', content: Buffer.from(JSON.stringify(legacySnap)).toString('base64') });
    await evalJS(`(()=>{
      const s = JSON.parse(localStorage.getItem('jz_sync_v1'));
      s.seen = {'ledger-legacy.json': 'sha-legacy'};
      s.mergeVer = 1;
      localStorage.setItem('jz_sync_v1', JSON.stringify(s));
      localStorage.removeItem('jz_data_v1');
    })()`);
    await reload();
    const legacyPulled = await waitFor(async () => {
      const d = await getData();
      return d && d.budget && d.budget.amount === 4321 && d.settings.startDay === 28 && d.records.some(r => r.id === 'legacy-1');
    }, 8000);
    check(!!legacyPulled, '升级后即使 seen 里记着旧 sha，也会重新拉取并合并（预算 4321 / 起始日 28）');
    check((await getSync()).mergeVer === 2, '合并规则版本已写入 jz_sync_v1（=2）');
    ghFiles.clear();
    for (const [k, v] of filesBak) ghFiles.set(k, v);

    console.log('【13】全新设备没填 token：打开即只读合并云端全部记录');
    const pushesBefore = ghPushNames.length;
    ghFiles.clear();
    const td = (() => { const f = d => d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); return f(new Date()); })();
    const phoneSnap = {
      version: 1, deviceId: 'phone9', deviceName: '手机', updatedAt: 999999,
      data: {
        version: 1,
        settings: { startDay: 1, updatedAt: 999999 },
        budget: { amount: 4000, excludeRent: true, updatedAt: 999999 },
        categories: { expense: [{n:'餐饮',e:'🍚'},{n:'交通',e:'🚇'}], income: [{n:'工资',e:'💰'}], updatedAt: 999999 },
        records: [
          {id:'p1', type:'expense', amount:60, category:'交通', date:td, note:'打车', createdAt:999, updatedAt:999999},
          {id:'p2', type:'income', amount:11983.44, category:'工资', date:td, note:'', createdAt:999, updatedAt:999999}
        ],
        deleted: {}, clearedAt: 0
      }
    };
    ghFiles.set('ledger-phone9.json', { sha: 'sha-phone9', content: Buffer.from(JSON.stringify(phoneSnap)).toString('base64') });
    await evalJS(`(()=>{ localStorage.removeItem('jz_data_v1'); localStorage.removeItem('jz_sync_v1'); })()`);
    await reload();
    const roGot = await waitFor(async () => {
      const d = await getData();
      return d && d.records && d.records.some(r => r.id === 'p1') && d.records.some(r => r.id === 'p2');
    }, 8000);
    check(!!roGot, '匿名只读拉取并合并了 ledger-phone9.json 的记录');
    const roData = await getData();
    check(roData.records.find(r => r.id === 'p2').amount === 11983.44, '合并到收入记录（工资 11983.44）');
    check(roData.budget.amount === 4000, '合并到云端预算 4000');
    await waitFor(async () => flat(await text('#sumExpense')) === '60.00' && flat(await text('#sumIncome')) === '11,983.44', 4000);
    check(flat(await text('#sumExpense')) === '60.00' && flat(await text('#sumIncome')) === '11,983.44', `账本顶部显示支出 60.00 / 收入 11,983.44（实际 ${flat(await text('#sumExpense'))} / ${flat(await text('#sumIncome'))}）`);
    check(flat(await text('#sumBalance')) === '11,923.44', `结余 11,923.44（实际 ${flat(await text('#sumBalance'))}）`);
    check(ghPushNames.length === pushesBefore, '没填 token 时不会上传（没有新的 PUT 写入）');
    check([...ghFiles.keys()].filter(n => /^ledger-/.test(n) && n !== 'ledger-phone9.json').length === 0, '新设备没有生成自己的 ledger 文件');
    check(JSON.stringify(await getSync()).includes('"token":""'), 'token 仍为空（没填）');
    await nav('settings');
    await waitFor(async () => (await text('#cloudState')).trim().includes('只读同步'), 4000);
    check((await text('#cloudState')).trim().includes('只读同步'), '设置页显示只读同步状态');
    await evalJS(`document.getElementById('cloudNowBtn').click()`);
    const roToast = await waitFor(async () => (await text('#toast')).includes('只读'), 5000);
    check(!!roToast, '点「读取云端」提示「已读取云端记录（只读）」');
    ghFiles.clear();
    for (const [k, v] of filesBak) ghFiles.set(k, v);

    // 恢复现场并截图
    await restoreStorage(savedCur);
    await sleep(400);
    await nav('settings');
    await waitFor(async () => (await text('#cloudState')).includes('上次同步'), 6000);
    await evalJS(`document.getElementById('cloudBox').scrollIntoView({block:'center'})`);
    await sleep(350);
    fs.mkdirSync('/tmp/jz-build', { recursive: true });
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync('/tmp/jz-build/cloud-settings.png', Buffer.from(shot.data, 'base64'));

    check(errs.length === 0, '无 JS 错误' + (errs.length ? '：' + errs.join(' | ') : ''));
  } finally {
    try { cdp && cdp.close(); } catch {}
    try { chrome.kill(); } catch {}
    server.close();
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  }

  console.log(fail === 0 ? '\n全部通过 ✅\n' : `\n失败 ${fail} 项 ❌\n`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch(e => { console.error('测试异常:', e); process.exit(1); });
