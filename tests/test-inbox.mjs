// 代记清单（inbox.json）合并逻辑的端到端测试
// 零依赖：Node 22 自带 WebSocket + 本机 Google Chrome（headless，走 CDP）
// 用法（项目根目录）：node tests/test-inbox.mjs
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8791;
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const SEED = `(() => {
  localStorage.setItem('jz_data_v1', JSON.stringify({
    version: 1, settings: {startDay: 1},
    categories: {expense: [{n:'餐饮',e:'🍚'}], income: [{n:'工资',e:'💰'}]},
    records: [{id:'exist1', type:'expense', amount:20, category:'餐饮', date:'2026-12-18', note:'已有', createdAt: 1}]
  }));
})()`;

const INBOX = {
  version: 1,
  updatedAt: '2026-12-19T00:30:00+08:00',
  records: [
    { id: 'ai-001', type: 'expense', amount: 12.345, category: '餐饮', date: '2026-12-19', note: '牛肉面', createdAt: 100 },
    // 与手机里已有记录同 id：必须跳过，不能重复也不能覆盖
    { id: 'exist1', type: 'expense', amount: 999, category: '餐饮', date: '2026-12-19', note: '不该生效', createdAt: 2 },
    // 金额不是数字
    { id: 'bad-1', type: 'expense', amount: '18', category: '餐饮', date: '2026-12-19' },
    // 日期格式不对
    { id: 'bad-2', type: 'expense', amount: 18, category: '餐饮', date: '2026/12/19' },
    // 类型不对
    { id: 'bad-3', type: 'transfer', amount: 18, category: '餐饮', date: '2026-12-19' },
    // 同一份清单里重复的 id：只进一次
    { id: 'ai-001', type: 'expense', amount: 12.34, category: '餐饮', date: '2026-12-19', note: '重复', createdAt: 101 },
    // 收入 + 没写 note / createdAt
    { id: 'ai-002', type: 'income', amount: 18600, category: '工资', date: '2026-12-19' },
  ],
};

let fail = 0;
const check = (ok, what) => { if (ok) console.log('  ✓', what); else { fail++; console.log('  ✗', what); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- 静态服务（可控的 inbox.json） ---------- */
let inboxMode = 'ok';
let inboxHits = 0;
const MIME = { '.html': 'text/html; charset=utf-8', '.json': 'application/json; charset=utf-8', '.js': 'text/javascript', '.png': 'image/png' };
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/inbox.json') {
    inboxHits++;
    if (inboxMode === '404') { res.writeHead(404); res.end('not found'); return; }
    if (inboxMode === 'garbage') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{not json'); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(INBOX));
    return;
  }
  const rel = u.pathname === '/' ? '/index.html' : u.pathname;
  const file = path.join(ROOT, decodeURIComponent(rel));
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});

/* ---------- 极简 CDP 客户端 ---------- */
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
    // 在受限沙箱里跑测试时需要：否则 renderer 会崩溃（Inspector.targetCrashed）
    '--no-sandbox', '--disable-dev-shm-usage', 'about:blank',
  ], { stdio: 'ignore' });
  // 防止异常情况下无限挂起
  const watchdog = setTimeout(() => { console.error('测试超时'); try { chrome.kill(); } catch {} process.exit(1); }, 60000);
  watchdog.unref?.();

  let cdp;
  try {
    // 等 Chrome 写出端口
    const portFile = path.join(profile, 'DevToolsActivePort');
    for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) await sleep(100);
    const [dport] = fs.readFileSync(portFile, 'utf8').split('\n');
    const tgt = await (await fetch(`http://127.0.0.1:${dport}/json/new?about:blank`, { method: 'PUT' })).json();
    cdp = await connect(tgt.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    // 页面现在会在没填 token 时匿名只读拉取 GitHub 公开仓库；测试里拦掉外网请求，返回空目录列表
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
      const realFetch = window.fetch.bind(window);
      window.fetch = function(input, init){
        const url = (typeof input === 'string') ? input : ((input && input.url) || '');
        if(url.indexOf('https://api.github.com') === 0) return Promise.resolve(new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } }));
        return realFetch(input, init);
      };
    })();` });

    const errs = [];
    cdp.on('Runtime.exceptionThrown', p => errs.push('EXCEPTION: ' + (p.exceptionDetails.exception?.description || p.exceptionDetails.text)));
    cdp.on('Runtime.consoleAPICalled', p => { if (p.type === 'error') errs.push('CONSOLE error: ' + p.args.map(a => a.value ?? a.description ?? '').join(' ')); });

    const evalJS = async expr => {
      const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    };
    const waitFor = async (fn, timeout = 6000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < timeout) {
        try { const v = await fn(); if (v) return v; } catch {}
        await sleep(100);
      }
      return false;
    };
    const reload = async () => {
      await cdp.send('Page.reload', { ignoreCache: true });
      await sleep(150);
      await waitFor(() => evalJS(`document.readyState === 'complete'`));
    };
    const records = async () => JSON.parse(await evalJS(`localStorage.getItem('jz_data_v1')`)).records;
    const waitHits = async n => waitFor(async () => inboxHits >= n, 6000);

    console.log('【1】首次打开：合并代记清单');
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/index.html` });
    await waitFor(() => evalJS(`document.readyState === 'complete' && !!document.getElementById('ledgerList')`));
    await evalJS(SEED);
    const h0 = inboxHits;
    await reload();
    const merged = await waitFor(async () => { const r = await records(); return r && r.length === 3; });
    check(inboxHits > h0, '确实请求了同源 inbox.json');
    check(!!merged, '合并后本机共有 3 笔记录');
    const recs = await records();
    const byId = Object.fromEntries(recs.map(r => [r.id, r]));
    check(byId['ai-001'] && byId['ai-001'].amount === 12.35, '金额保留两位小数（12.345 → 12.35）');
    check(byId['exist1'] && byId['exist1'].amount === 20 && byId['exist1'].note === '已有', '已存在的同 id 记录不被覆盖');
    check(!Object.keys(byId).some(i => i.startsWith('bad-')), '非法记录（金额/日期/类型）被丢弃');
    check(recs.filter(r => r.id === 'ai-001').length === 1, '同 id 在清单里重复只进一次');
    check(byId['ai-002'] && byId['ai-002'].note === '' && typeof byId['ai-002'].createdAt === 'number', '缺省 note/createdAt 被兜底');
    check(byId['ai-001'].note === '牛肉面', '备注保留');
    const toast1 = await evalJS(`document.getElementById('toast').textContent`);
    check(toast1.includes('已同步 2 笔代记'), `toast 提示同步数量（实际：${JSON.stringify(toast1)}）`);
    const cnt = (await evalJS(`document.getElementById('statCount').textContent`)).trim();
    check(cnt === '3 笔', `设置页统计笔数更新（实际：${JSON.stringify(cnt)}）`);

    console.log('【2】再次打开：同一份清单不重复合并');
    const h1 = inboxHits;
    await reload();
    await waitHits(h1 + 1);
    await sleep(500);
    const recs2 = await records();
    check(recs2.length === 3, `重复打开后仍是 3 笔（实际 ${recs2.length}）`);
    const toast2 = await evalJS(`document.getElementById('toast').textContent`);
    check(!toast2.includes('已同步'), '没有新记录时不弹同步提示');

    console.log('【3】清单 404 / 内容损坏：静默跳过，不影响使用');
    inboxMode = '404';
    await evalJS(SEED);
    let h = inboxHits;
    await reload();
    await waitHits(h + 1);
    await sleep(300);
    check((await records()).length === 1, '404 时本机记录不变');
    inboxMode = 'garbage';
    h = inboxHits;
    await reload();
    await waitHits(h + 1);
    await sleep(300);
    check((await records()).length === 1, '损坏的 JSON 不导致崩溃、本机记录不变');

    console.log('【4】合并后的账本正常渲染');
    inboxMode = 'ok';
    await evalJS(SEED);
    h = inboxHits;
    await reload();
    await waitFor(async () => (await records()).length === 3);
    await sleep(600);
    const txt = await evalJS(`document.getElementById('ledgerList').innerText`);
    check(txt.includes('牛肉面') && txt.includes('已有'), '账本列表里能看到合并进来的代记');
    fs.mkdirSync('/tmp/jz-build', { recursive: true });
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync('/tmp/jz-build/inbox-merged.png', Buffer.from(shot.data, 'base64'));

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

main().catch(e => { console.error(e); process.exit(1); });
