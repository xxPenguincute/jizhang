// 「每周期预算（房租不计入，按天数折算整月）」的端到端测试
// 零依赖：Node 22 自带 WebSocket + 本机 Google Chrome（headless，走 CDP）
// 用法（项目根目录）：node tests/test-budget.mjs
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8793;
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

// 本测试固定用「每月 1 号起」的周期：已过天数 = 今天几号，总天数 = 本月天数
const NOW = new Date();
const TOTAL_DAYS = new Date(NOW.getFullYear(), NOW.getMonth() + 1, 0).getDate();
const ELAPSED = NOW.getDate();
const FULL = ELAPSED >= TOTAL_DAYS;
const USED_LBL = FULL ? '已用' : '折算整月';
const OVER_LBL = FULL ? '已超支' : '预计超支';
const fmt = n => { const v = Math.round(n * 100) / 100; return v.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); };
// 与页面同样的算法：(不含房租支出 ÷ 已过天数) × 本周期总天数
const proj = spent => Math.round(spent / ELAPSED * TOTAL_DAYS * 100) / 100;

// 记录日期用「今天」，保证落在当前周期里
// r1 居住+备注房租、r5 餐饮+备注租金、r6 居住无备注 → 都算房租
const SEED = `(() => {
  const f = d => d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
  const d0 = f(new Date());
  localStorage.setItem('jz_data_v1', JSON.stringify({
    version: 1, settings: {startDay: 1},
    categories: {
      expense: [{n:'餐饮',e:'🍚'},{n:'居住',e:'🏠'}],
      income: [{n:'工资',e:'💰'}]
    },
    records: [
      {id:'r1', type:'expense', amount:4420, category:'居住', date:d0, note:'房租', createdAt:6000},
      {id:'r2', type:'expense', amount:38.5, category:'餐饮', date:d0, note:'牛肉面', createdAt:5000},
      {id:'r3', type:'expense', amount:12, category:'餐饮', date:d0, note:'', createdAt:4000},
      {id:'r4', type:'income', amount:18600, category:'工资', date:d0, note:'', createdAt:3000},
      {id:'r5', type:'expense', amount:100, category:'餐饮', date:d0, note:'租金', createdAt:2000},
      {id:'r6', type:'expense', amount:300, category:'居住', date:d0, note:'', createdAt:1000}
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
    const data = async () => JSON.parse(await evalJS(`localStorage.getItem('jz_data_v1')`));
    const flat = s => s.replace(/\s+/g, '');
    const barWidth = async () => parseFloat(await evalJS(`document.querySelector('#budgetBox .bfill').style.width`));

    console.log(`（今天 ${NOW.getMonth()+1} 月 ${ELAPSED} 日，周期 ${ELAPSED}/${TOTAL_DAYS} 天）`);
    console.log('【1】初始未设置预算');
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/index.html` });
    await waitFor(() => evalJS(`document.readyState === 'complete' && !!document.getElementById('ledgerList')`));
    await evalJS(SEED);
    await reload();
    await waitFor(async () => (await text('#sumExpense')).trim() === '4,870.50');
    check(true, '初始支出合计 4,870.50');
    check((await text('#budgetBox')).includes('还没有设置每周期预算'), '账本顶部提示未设置预算');
    check((await text('#budgetBox #budgetEditBtn')).includes('去设置'), '有「去设置」按钮');
    await evalJS(`document.querySelector('nav button[data-view="settings"]').click()`);
    await sleep(300);
    check((await text('#budgetSetVal')).trim() === '未设置', '设置页显示「未设置」');
    check(await evalJS(`document.getElementById('budgetRentChk').checked`) === true, '「房租不计入预算」默认开启');

    console.log('【2】从设置页设置预算 3000（默认不含房租）');
    await evalJS(`document.getElementById('btnBudget').click()`);
    await sleep(350);
    check((await text('#utilTitle')).trim() === '预算设置', '打开预算设置面板');
    check(await evalJS(`document.getElementById('budgetRent').checked`) === true, '面板里开关默认勾选');
    await evalJS(`document.getElementById('budgetAmt').value = '3000'; document.getElementById('budgetSave').click()`);
    await sleep(450);
    check(!(await evalJS(`document.getElementById('utilSheet').classList.contains('show')`)), '保存后面板关闭');
    check((await text('#toast')).includes('预算已设为') && (await text('#toast')).includes('3,000.00'), `toast 提示（实际：${(await text('#toast')).trim()}）`);
    const exp1 = proj(50.5);
    const b1 = flat(await text('#budgetBox'));
    check(b1.includes('本周期预算（不含房租）'), '标题标注不含房租');
    check(b1.includes(USED_LBL + '¥' + fmt(exp1) + '/预算¥3,000.00'), `按 50.50 ÷ ${ELAPSED} × ${TOTAL_DAYS} 折算整月 ¥${fmt(exp1)}（实际：${b1}）`);
    check(b1.includes('剩余¥' + fmt(3000 - exp1)), `剩余 ¥${fmt(3000 - exp1)}`);
    check(b1.includes('实际已花¥50.50·已过' + ELAPSED + '/' + TOTAL_DAYS + '天'), `底部显示实际已花与天数（实际：${b1}）`);
    check(b1.includes('房租¥4,820.00未计入'), '显示房租 4,820.00 未计入（含居住分类与备注含租金）');
    check(Math.abs(await barWidth() - exp1 / 3000 * 100) < 0.02, `进度条按折算金额占比 ${(exp1/3000*100).toFixed(2)}%`);
    check(!(await evalJS(`document.querySelector('#budgetBox .bfill').classList.contains('over')`)), '未超支时进度条非红色');
    const d1 = await data();
    check(d1.budget.amount === 3000 && d1.budget.excludeRent === true, '预算已保存到 localStorage（3000 / 不含房租）');
    check((await text('#budgetSetVal')).trim() === '¥3,000.00', '设置页同步显示 ¥3,000.00');

    console.log('【3】从账本点「修改」把预算改成 40 → 按折算金额判定超支');
    await evalJS(`document.querySelector('nav button[data-view="ledger"]').click()`);
    await sleep(250);
    await evalJS(`document.getElementById('budgetEditBtn').click()`);
    await sleep(350);
    check(await evalJS(`document.getElementById('budgetAmt').value`) === '3000', '编辑面板带出当前预算 3000');
    await evalJS(`document.getElementById('budgetAmt').value = '40'; document.getElementById('budgetSave').click()`);
    await sleep(450);
    const b2 = flat(await text('#budgetBox'));
    check(b2.includes(USED_LBL + '¥' + fmt(exp1) + '/预算¥40.00'), '折算金额与预算 40.00 对比');
    check(b2.includes(OVER_LBL + '¥' + fmt(exp1 - 40)), `显示${OVER_LBL} ¥${fmt(exp1 - 40)}（实际：${b2}）`);
    check(await evalJS(`document.querySelector('#budgetBox .bfill').classList.contains('over')`), '超支时进度条变红（over 样式）');
    check(await barWidth() === 100, '超支时进度条封顶 100%');

    console.log('【4】关闭「房租不计入预算」→ 房租计入，再打开还原');
    await evalJS(`document.querySelector('nav button[data-view="settings"]').click()`);
    await sleep(250);
    await evalJS(`document.getElementById('budgetRentChk').click()`);
    await sleep(450);
    const exp3 = proj(4870.5);
    const b3 = flat(await text('#budgetBox'));
    check(b3.includes('本周期预算') && !b3.includes('不含房租'), '标题变回「本周期预算」');
    check(b3.includes(USED_LBL + '¥' + fmt(exp3)), `房租计入后按 4,870.50 折算 ¥${fmt(exp3)}（实际：${b3}）`);
    check(b3.includes(OVER_LBL + '¥' + fmt(exp3 - 40)), `超支 ¥${fmt(exp3 - 40)}`);
    check(b3.includes('实际已花¥4,870.50'), '底部实际已花显示 4,870.50');
    check(!b3.includes('未计入'), '不再显示「未计入」');
    const d3 = await data();
    check(d3.budget.amount === 40 && d3.budget.excludeRent === false, '开关状态已保存');
    await evalJS(`document.getElementById('budgetRentChk').click()`);
    await sleep(450);
    const b4 = flat(await text('#budgetBox'));
    check(b4.includes(USED_LBL + '¥' + fmt(exp1)) && b4.includes('实际已花¥50.50') && b4.includes('房租¥4,820.00未计入'), '重新开启后恢复为不含房租');

    console.log('【5】刷新后预算状态仍在');
    await reload();
    await waitFor(async () => (await text('#sumExpense')).trim() === '4,870.50');
    const b5 = flat(await text('#budgetBox'));
    check((await data()).budget.amount === 40 && b5.includes(OVER_LBL + '¥' + fmt(exp1 - 40)), `刷新后仍显示超支（${OVER_LBL}）`);
    // 改回 3000 继续测
    await evalJS(`document.getElementById('budgetEditBtn').click()`);
    await sleep(350);
    await evalJS(`document.getElementById('budgetAmt').value = '3000'; document.getElementById('budgetSave').click()`);
    await sleep(450);
    check(flat(await text('#budgetBox')).includes('剩余¥' + fmt(3000 - exp1)), `预算改回 3000，剩余 ¥${fmt(3000 - exp1)}`);

    console.log('【6】被排除统计的记录也不计入预算');
    await evalJS(`document.querySelector('.row[data-id="r2"]').click()`);
    await sleep(350);
    await evalJS(`document.getElementById('entryExcludeBtn').click()`);
    await sleep(500);
    const exp6 = proj(12);
    const b6 = flat(await text('#budgetBox'));
    check(b6.includes(USED_LBL + '¥' + fmt(exp6)) && b6.includes('实际已花¥12.00'), `排除牛肉面 38.50 后按 12.00 折算 ¥${fmt(exp6)}（实际：${b6}）`);
    check(b6.includes('剩余¥' + fmt(3000 - exp6)), '剩余同步更新');
    check(b6.includes('房租¥4,820.00未计入'), '房租金额不受影响');
    check(!(await evalJS(`document.querySelector('#budgetBox .bfill').classList.contains('over')`)), '不再超支');
    await evalJS(`document.querySelector('#ledgerExclBar button').click()`);
    await sleep(500);
    check(flat(await text('#budgetBox')).includes('实际已花¥50.50'), '恢复全部后预算回到 50.50');

    console.log('【7】非法金额与清除预算');
    await evalJS(`document.getElementById('budgetEditBtn').click()`);
    await sleep(350);
    await evalJS(`document.getElementById('budgetAmt').value = '0'; document.getElementById('budgetSave').click()`);
    await sleep(350);
    check((await text('#toast')).includes('请输入大于 0'), '输入 0 时提示请输入大于 0');
    check(await evalJS(`document.getElementById('utilSheet').classList.contains('show')`), '面板保持打开');
    await evalJS(`document.getElementById('budgetClear').click()`);
    await sleep(450);
    check(!(await evalJS(`document.getElementById('utilSheet').classList.contains('show')`)), '清除后面板关闭');
    check((await text('#toast')).includes('已清除预算'), 'toast 提示已清除预算');
    check((await text('#budgetBox')).includes('还没有设置每周期预算'), '账本恢复未设置状态');
    check((await text('#budgetSetVal')).trim() === '未设置', '设置页恢复未设置');
    check((await data()).budget.amount === 0, 'localStorage 里预算清零');

    console.log('【8】截图 + JS 错误检查');
    await evalJS(`document.getElementById('budgetEditBtn').click()`);
    await sleep(350);
    await evalJS(`document.getElementById('budgetAmt').value = '3000'; document.getElementById('budgetSave').click()`);
    await sleep(500);
    fs.mkdirSync('/tmp/jz-build', { recursive: true });
    let shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync('/tmp/jz-build/budget-ledger.png', Buffer.from(shot.data, 'base64'));
    await evalJS(`document.querySelector('nav button[data-view="settings"]').click()`);
    await sleep(400);
    shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync('/tmp/jz-build/budget-settings.png', Buffer.from(shot.data, 'base64'));
    await evalJS(`document.getElementById('btnBudget').click()`);
    await sleep(400);
    shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync('/tmp/jz-build/budget-editor.png', Buffer.from(shot.data, 'base64'));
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
