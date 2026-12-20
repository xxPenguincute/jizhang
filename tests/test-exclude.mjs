// 「备注作主标题」+「排除某笔消费看其余」的端到端测试
// 零依赖：Node 22 自带 WebSocket + 本机 Google Chrome（headless，走 CDP）
// 用法（项目根目录）：node tests/test-exclude.mjs
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8792;
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

// 记录日期用「今天」，保证落在当前周期里
const SEED = `(() => {
  const f = d => d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
  const t = new Date(), d0 = f(t);
  localStorage.setItem('jz_data_v1', JSON.stringify({
    version: 1, settings: {startDay: 1},
    categories: {
      expense: [{n:'餐饮',e:'🍚'},{n:'居住',e:'🏠'}],
      income: [{n:'工资',e:'💰'}]
    },
    records: [
      {id:'r1', type:'expense', amount:4420, category:'居住', date:d0, note:'房租', createdAt:3000},
      {id:'r2', type:'expense', amount:38.5, category:'餐饮', date:d0, note:'牛肉面', createdAt:2000},
      {id:'r3', type:'expense', amount:12, category:'餐饮', date:d0, note:'', createdAt:1000},
      {id:'r4', type:'income', amount:18600, category:'工资', date:d0, note:'', createdAt:500}
    ]
  }));
})()`;

let fail = 0;
const check = (ok, what) => { if (ok) console.log('  ✓', what); else { fail++; console.log('  ✗', what); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

const MIME = { '.html': 'text/html; charset=utf-8', '.json': 'application/json; charset=utf-8', '.js': 'text/javascript', '.png': 'image/png' };
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/inbox.json') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"version":1,"records":[]}'); return; }
  const rel = u.pathname === '/' ? '/index.html' : u.pathname;
  const file = path.join(ROOT, decodeURIComponent(rel));
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});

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
  const watchdog = setTimeout(() => { console.error('测试超时'); try { chrome.kill(); } catch {} process.exit(1); }, 60000);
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
      while (Date.now() - t0 < timeout) { try { const v = await fn(); if (v) return v; } catch {} await sleep(100); }
      return false;
    };
    const reload = async () => {
      await cdp.send('Page.reload', { ignoreCache: true });
      await sleep(150);
      await waitFor(() => evalJS(`document.readyState === 'complete'`));
    };
    const text = sel => evalJS(`(document.querySelector(${JSON.stringify(sel)})||{}).textContent || ''`);
    const shown = async sel => evalJS(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});return !!e && getComputedStyle(e).display !== 'none';})()`);
    const record = async id => JSON.parse(await evalJS(`localStorage.getItem('jz_data_v1')`)).records.find(r => r.id === id);

    console.log('【1】列表主标题：备注优先，没备注用分类');
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/index.html` });
    await waitFor(() => evalJS(`document.readyState === 'complete' && !!document.getElementById('ledgerList')`));
    await evalJS(SEED);
    await reload();
    await waitFor(async () => (await text('#sumExpense')).trim() === '4,470.50');
    check(true, '初始合计 4,470.50');
    const r1cat = (await text('.row[data-id="r1"] .cat')).trim();
    const r1note = (await text('.row[data-id="r1"] .note')).trim();
    check(r1cat === '房租' && r1note === '居住', `有备注：主标题「${r1cat}」，副标题「${r1note}」`);
    const r2cat = (await text('.row[data-id="r2"] .cat')).trim();
    check(r2cat === '牛肉面', `有备注（餐饮）：主标题「${r2cat}」`);
    const r3cat = (await text('.row[data-id="r3"] .cat')).trim();
    const r3hasNote = await evalJS(`!!document.querySelector('.row[data-id="r3"] .note')`);
    check(r3cat === '餐饮' && !r3hasNote, '没备注：主标题直接用分类「餐饮」，且没有第二行');
    check((await text('#sumIncome')).trim() === '18,600.00', '收入合计 18,600.00');
    check((await text('#sumBalance')).trim() === '14,129.50', `初始结余 14,129.50（实际 ${(await text('#sumBalance')).trim()}）`);
    check(!(await shown('#ledgerExclBar')), '未排除时没有排除提示条');

    console.log('【2】打开房租 → 排除这笔（不计入统计）');
    await evalJS(`document.querySelector('.row[data-id="r1"]').click()`);
    await sleep(350);
    check(await shown('#entryExcludeWrap'), '编辑面板里出现排除按钮');
    check((await text('#entryExcludeBtn')).includes('排除这笔'), '按钮文案：排除这笔，不计入统计');
    await evalJS(`document.getElementById('entryExcludeBtn').click()`);
    await sleep(450);
    check((await text('#sumExpense')).trim() === '50.50', `排除房租后支出合计变为 50.50（实际 ${(await text('#sumExpense')).trim()}）`);
    check((await text('#sumIncome')).trim() === '18,600.00', '收入合计不受影响');
    check((await text('#sumBalance')).trim() === '14,129.50', `结余仍按全部记录算（含已排除），保持 14,129.50（实际 ${(await text('#sumBalance')).trim()}）`);
    check((await text('.dayhead')).includes('支出 50.50'), `当天小计同步变成 50.50（实际：${(await text('.dayhead')).trim()}）`);
    check(await evalJS(`document.querySelector('.row[data-id="r1"]').classList.contains('excl')`), '房租那一行变淡划掉（excl 样式）');
    check((await text('.row[data-id="r1"] .note')).includes('已排除'), '该行标注「已排除，不计入统计」');
    check(await shown('#ledgerExclBar'), '账本页出现排除提示条');
    const barTxt = (await text('#ledgerExclBar')).replace(/\s+/g, '');
    check(barTxt.includes('已排除1笔') && barTxt.includes('4,420.00') && barTxt.includes('结余按全部记录算'), `提示条内容正确（实际：${barTxt}）`);
    check((await record('r1')).exclude === true, '排除状态已保存到 localStorage');
    check((await text('#toast')).includes('已排除'), '有 toast 提示');

    console.log('【3】刷新后排除状态仍在');
    await reload();
    await waitFor(async () => (await text('#sumExpense')).trim() === '50.50');
    check((await text('#sumExpense')).trim() === '50.50' && await shown('#ledgerExclBar'), '刷新后仍排除房租，提示条还在');
    await evalJS(`document.querySelector('.row[data-id="r1"]').click()`);
    await sleep(350);
    check((await text('#entryExcludeBtn')).includes('恢复计入'), '再次打开时按钮变为「恢复计入统计」');

    console.log('【4】统计页也排除它');
    await evalJS(`document.getElementById('entryCancel').click()`);
    await sleep(300);
    await evalJS(`document.querySelector('nav button[data-view="stats"]').click()`);
    await sleep(300);
    const bars = (await text('#catBars')).replace(/\s+/g, '');
    check(!bars.includes('居住'), '分类占比里没有「居住」');
    check(bars.includes('餐饮') && bars.includes('100.0%'), `分类占比只剩餐饮 100.0%（实际：${bars}）`);
    check(await shown('#statsExclBar'), '统计页也显示排除提示条');

    console.log('【5】恢复全部');
    await evalJS(`document.querySelector('#statsExclBar button').click()`);
    await sleep(450);
    check((await text('#sumExpense')).trim() === '4,470.50', '恢复后支出合计回到 4,470.50');
    check((await text('#sumBalance')).trim() === '14,129.50', '恢复后结余仍是 14,129.50');
    check(!(await shown('#ledgerExclBar')), '提示条消失');
    check(!(await record('r1')).exclude, '记录上的 exclude 标记已清除');
    check(!(await evalJS(`document.querySelector('.row[data-id="r1"]').classList.contains('excl')`)), '房租行恢复为正常样式');
    const bars2 = (await text('#catBars')).replace(/\s+/g, '');
    check(bars2.includes('居住') && bars2.includes('餐饮'), '统计里居住、餐饮都回来了');

    console.log('【6】截图 + JS 错误检查');
    await evalJS(`document.querySelector('nav button[data-view="ledger"]').click()`);
    await evalJS(`document.querySelector('.row[data-id="r1"]').click()`);
    await sleep(300);
    await evalJS(`document.getElementById('entryExcludeBtn').click()`);
    await sleep(500);
    fs.mkdirSync('/tmp/jz-build', { recursive: true });
    let shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync('/tmp/jz-build/exclude-ledger.png', Buffer.from(shot.data, 'base64'));
    await evalJS(`document.querySelector('nav button[data-view="stats"]').click()`);
    await sleep(500);
    shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync('/tmp/jz-build/exclude-stats.png', Buffer.from(shot.data, 'base64'));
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
