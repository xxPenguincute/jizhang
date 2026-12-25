// 「金额输入：页面数字键盘 + 设备自带键盘都能输入」的端到端测试
// 零依赖：Node 22 自带 WebSocket + 本机 Google Chrome（headless，走 CDP）
// 用法（项目根目录）：node tests/test-amount.mjs
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8795;
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

let fail = 0;
const check = (ok, what) => { if (ok) console.log('  ✓', what); else { fail++; console.log('  ✗', what); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

const SEED = `(() => {
  const f = d => d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
  const d0 = f(new Date());
  localStorage.setItem('jz_data_v1', JSON.stringify({
    version: 1, settings: {startDay: 1},
    categories: { expense: [{n:'餐饮',e:'🍚'},{n:'交通',e:'🚇'}], income: [{n:'工资',e:'💰'}] },
    records: []
  }));
})()`;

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
  const watchdog = setTimeout(() => { console.error('测试超时'); try { chrome.kill(); } catch {} process.exit(1); }, 90000);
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
    const data = async () => JSON.parse(await evalJS(`localStorage.getItem('jz_data_v1')`));
    const flat = s => s.replace(/\s+/g, '');
    const barWidth = async () => parseFloat(await evalJS(`document.querySelector('#budgetBox .bfill').style.width`));

    const setNative = async v => evalJS(`(()=>{ const i=document.getElementById('amountInput'); i.value=${JSON.stringify(v)}; i.dispatchEvent(new Event('input',{bubbles:true})); return i.value; })()`);
    const amtVal = () => evalJS(`document.getElementById('amountInput').value`);
    const openFab = async () => { await evalJS(`document.getElementById('fab').click()`); await sleep(350); };
    const key = async k => { await evalJS(`document.querySelector('#keypad .key[data-k="${k}"]').click()`); await sleep(60); };

    console.log('【1】打开记账面板：金额是真实输入框（inputmode=decimal）');
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/index.html` });
    await waitFor(() => evalJS(`document.readyState === 'complete' && !!document.getElementById('ledgerList')`));
    await evalJS(SEED);
    await reload();
    await waitFor(() => evalJS(`!!document.getElementById('fab')`));
    await openFab();
    check(await evalJS(`document.getElementById('entrySheet').classList.contains('show')`), '记一笔面板已打开');
    check(await evalJS(`(()=>{const i=document.getElementById('amountInput'); return i && i.tagName === 'INPUT'; })()`), '金额显示是真实 <input> 输入框');
    check(await evalJS(`document.getElementById('amountInput').getAttribute('inputmode')`) === 'decimal', 'inputmode=decimal，手机上会弹数字键盘');
    check(await evalJS(`document.getElementById('amountInput').getAttribute('enterkeyhint')`) === 'done', 'enterkeyhint=done');
    check((await amtVal()) === '', '初始金额为空（显示占位 0）');
    check(await evalJS(`!!document.getElementById('keypad')`), '页面数字键盘仍在');

    console.log('【2】页面数字键盘输入 → 输入框同步');
    await key('1'); await key('2'); await key('.'); await key('5');
    check((await amtVal()) === '12.5', `页面键盘按 1 2 . 5 后输入框为 12.5（实际 ${await amtVal()}）`);
    await key('del');
    check((await amtVal()) === '12.', `按删除后为 12.（实际 ${await amtVal()}）`);

    console.log('【3】设备键盘直接输入 → 状态同步、规则同页面键盘');
    check(await setNative('12.3') === '12.3', '设备键盘接着输 3 → 12.3');
    check(await setNative('12.345') === '12.34', '超过两位小数被截到两位');
    check(await setNative('12.3.4') === '12.34', '多个小数点只保留第一个');
    check(await setNative('abc') === '', '字母等非法字符被过滤');
    check(await setNative('007') === '7', '前导 0 被去掉');
    check(await setNative('0') === '0', '单独一个 0 保留');
    check(await setNative('123456789012') === '123456789', '整数最多 9 位');
    check(await setNative('１２．５') === '12.5', '全角数字与全角句号也认');
    check(await setNative('.5') === '0.5', '直接输小数点自动补 0.');
    check(await setNative('500') === '500', '设备键盘输入 500');
    await key('del');
    check((await amtVal()) === '50', `设备键盘输入后再按页面删除键 → 50（实际 ${await amtVal()}）`);
    await key('0');
    check((await amtVal()) === '500', '页面键盘继续按 0 → 500');

    console.log('【4】设备键盘按回车保存（Enter 提交）');
    await setNative('88.5');
    await evalJS(`document.getElementById('amountInput').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))`);
    await sleep(600);
    const d1 = await data();
    const rec1 = d1.records.find(r => r.amount === 88.5);
    check(!!rec1, '回车后记录已保存（金额 88.5）');
    check(rec1 && rec1.category === '餐饮', '分类取默认第一项「餐饮」');
    check((await text('#toast')).includes('88.50'), `toast 提示金额（实际：${(await text('#toast')).trim()}）`);
    check(!(await evalJS(`document.getElementById('entrySheet').classList.contains('show')`)), '保存后面板关闭');

    console.log('【5】再次打开：设备键盘输入金额 + 点页面「保存」键提交');
    await openFab();
    check((await amtVal()) === '', '新建时金额为空');
    check((await setNative('12')) === '12', '设备键盘输入 12');
    await key('ok');
    await sleep(600);
    const d2 = await data();
    check(d2.records.some(r => r.amount === 12), '点页面「保存」键也能保存设备键盘输入的金额 12');

    console.log('【6】编辑已有记录：带出原金额，两种键盘都能改');
    await evalJS(`document.querySelector('.row[data-id="${rec1.id}"]').click()`);
    await sleep(400);
    check(await evalJS(`document.getElementById('entryTitle').textContent`) === '编辑', '进入编辑面板');
    check((await amtVal()) === '88.5', `带出原金额 88.5（实际 ${await amtVal()}）`);
    await setNative('99.99');
    await key('ok');
    await sleep(600);
    const d3 = await data();
    check(d3.records.some(r => r.id === rec1.id && r.amount === 99.99), '编辑后用设备键盘改成 99.99 并保存');
    check((await text('#sumExpense')).trim() === '111.99', `账本顶部支出合计 111.99（实际 ${(await text('#sumExpense')).trim()}）`);

    console.log('【7】输入 0 时点保存 → 提示请输入金额；Esc 关闭面板');
    await openFab();
    await setNative('0');
    await key('ok');
    await sleep(350);
    check((await text('#toast')).includes('请输入金额'), '金额为 0 提示请输入金额');
    check(await evalJS(`document.getElementById('entrySheet').classList.contains('show')`), '面板保持打开');
    await evalJS(`document.getElementById('amountInput').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`);
    await sleep(450);
    check(!(await evalJS(`document.getElementById('entrySheet').classList.contains('show')`)), 'Esc 关闭记账面板');

    console.log('【8】点金额这一行任意位置也能聚焦输入框（调起设备键盘）');
    await openFab();
    await evalJS(`document.getElementById('amountInput').blur()`);
    check(await evalJS(`document.activeElement !== document.getElementById('amountInput')`), '先让输入框失焦');
    await evalJS(`document.getElementById('amountLine').click()`);
    await sleep(120);
    check(await evalJS(`document.activeElement === document.getElementById('amountInput')`), '点金额行后输入框获得焦点');

    console.log('【9】截图 + JS 错误检查');
    await setNative('128.50');
    await evalJS(`document.getElementById('amountInput').blur()`);
    await sleep(200);
    fs.mkdirSync('/tmp/jz-build', { recursive: true });
    let shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync('/tmp/jz-build/amount-entry.png', Buffer.from(shot.data, 'base64'));
    check(errs.length === 0, '无 JS 错误' + (errs.length ? '：' + errs.join(' | ') : ''));
  } finally {
    try { cdp && cdp.close(); } catch {}
    try { chrome.kill(); } catch {}
    server.close();
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  }

  console.log(fail === 0 ? '\n全部通过 \u2705\n' : `\n失败 ${fail} 项 \u274c\n`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch(e => { console.error('测试异常:', e); process.exit(1); });
