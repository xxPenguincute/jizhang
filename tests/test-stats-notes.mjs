// 「统计页：每天柱状图 + 分类占比点进去看明细」和「记账面板：常用备注点选」端到端测试
// 零依赖：Node 22 自带 WebSocket + 本机 Google Chrome（headless，走 CDP）
// 用法（项目根目录）：node tests/test-stats-notes.mjs
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8796;
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

let fail = 0;
const check = (ok, what) => { if (ok) console.log('  ✓', what); else { fail++; console.log('  ✗', what); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- 种子数据：日期全部落在「当前自然月」内（周期起始日=1 号）----
const now = new Date();
const Y = now.getFullYear(), M = now.getMonth();
const pad = n => String(n).padStart(2, '0');
const dsOf = day => `${Y}-${pad(M + 1)}-${pad(day)}`;
const DAYS_IN_MONTH = new Date(Y, M + 1, 0).getDate();
const CUR_MONTH = M + 1;
const BASE = Date.now() - 500000;
let seq = 0;
const rec = (id, day, type, amount, category, note, extra = {}) => Object.assign({
  id, type, amount, category, date: dsOf(day), note,
  createdAt: BASE + (++seq) * 1000, updatedAt: BASE + seq * 1000,
}, extra);

const SEED_DATA = {
  version: 1,
  settings: { startDay: 1, updatedAt: 0 },
  budget: { amount: 0, excludeRent: true, updatedAt: 0 },
  categories: {
    expense: [{ n: '餐饮', e: '🍚' }, { n: '交通', e: '🚇' }, { n: '购物', e: '🛍' }, { n: '居住', e: '🏠' }],
    income: [{ n: '工资', e: '💰' }],
    updatedAt: 0,
  },
  records: [
    rec('s1', 1, 'expense', 10, '餐饮', '午饭'),
    rec('s2', 1, 'expense', 5, '交通', ''),
    rec('s3', 3, 'expense', 20, '餐饮', '午饭'),
    rec('s4', 3, 'expense', 30, '购物', '日用品'),
    rec('s5', 3, 'expense', 20, '餐饮', '晚饭'),
    rec('s6', 5, 'expense', 15, '餐饮', '午饭'),
    rec('s7', 12, 'expense', 100, '居住', '房租', { exclude: true }),
    rec('s8', 12, 'income', 500, '工资', '工资'),
    rec('s9', 20, 'expense', 40, '购物', ''),
  ],
};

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
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    // 拦掉单机版启动时的 GitHub 匿名只读请求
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
      while (Date.now() - t0 < timeout) { try { const v = await fn(); if (v) return v; } catch {} await sleep(80); }
      return false;
    };
    const reload = async () => {
      await cdp.send('Page.reload', { ignoreCache: true });
      await sleep(200);
      await waitFor(() => evalJS(`document.readyState === 'complete' && !!document.getElementById('ledgerList')`));
    };
    const text = sel => evalJS(`(document.querySelector(${JSON.stringify(sel)})||{}).textContent || ''`);
    const shown = sel => evalJS(`(()=>{ const el=document.querySelector(${JSON.stringify(sel)}); if(!el) return false; const s=getComputedStyle(el); return s.display!=='none' && s.visibility!=='hidden' && el.getClientRects().length>0; })()`);
    const click = sel => evalJS(`(()=>{ const el=document.querySelector(${JSON.stringify(sel)}); if(!el) return false; el.click(); return true; })()`);
    const flat = s => s.replace(/\s+/g, '');
    const data = async () => JSON.parse(await evalJS(`localStorage.getItem('jz_data_v1')`));
    const noteHist = async () => JSON.parse(await evalJS(`localStorage.getItem('jz_notes_v1') || '[]'`));
    const shot = async name => {
      fs.mkdirSync('/tmp/jz-build', { recursive: true });
      const s = await cdp.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync('/tmp/jz-build/' + name + '.png', Buffer.from(s.data, 'base64'));
    };
    const openStats = async () => { await evalJS(`document.querySelector('nav button[data-view="stats"]').click()`); await sleep(350); };
    const openLedger = async () => { await evalJS(`document.querySelector('nav button[data-view="ledger"]').click()`); await sleep(300); };
    const openFab = async () => { await click('#fab'); await sleep(380); };
    const closeEntry = async () => { await click('#entryCancel'); await sleep(380); };
    const dcol = day => `#dailyChart .dcol[data-ds="${dsOf(day)}"]`;
    const barHeight = day => evalJS(`document.querySelector('${dcol(day)} .dbar').style.height`);
    const chips = () => evalJS(`Array.from(document.querySelectorAll('#noteChips .nchip')).map(e => e.textContent)`);
    const chipOn = () => evalJS(`(document.querySelector('#noteChips .nchip.on') || {}).textContent || ''`);
    const setAmount = v => evalJS(`(()=>{ const i=document.getElementById('amountInput'); i.value=${JSON.stringify(v)}; i.dispatchEvent(new Event('input',{bubbles:true})); })()`);
    const setNote = v => evalJS(`(()=>{ const i=document.getElementById('noteInput'); i.value=${JSON.stringify(v)}; i.dispatchEvent(new Event('input',{bubbles:true})); })()`);
    const keyOk = async () => { await click('#keypad .key[data-k="ok"]'); await sleep(550); };

    // ============================================================
    console.log('【1】打开页面并灌入种子数据');
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/index.html` });
    await waitFor(() => evalJS(`document.readyState === 'complete' && !!document.getElementById('ledgerList')`));
    await evalJS(`localStorage.setItem('jz_data_v1', ${JSON.stringify(JSON.stringify(SEED_DATA))}); localStorage.removeItem('jz_notes_v1');`);
    await reload();
    check((await text('#sumExpense')).trim() === '140.00', `账本顶部支出 140.00（实际 ${(await text('#sumExpense')).trim()}；已排除的 100 不计）`);

    console.log('【1.5】记账面板 DOM 结构：页面键盘/保存键必须在面板里，不能被挤出去');
    await openFab();
    check(await evalJS(`document.getElementById('keypad').closest('#entrySheet') === document.getElementById('entrySheet')`), '页面数字键盘（含保存键）在 #entrySheet 里面');
    check(await evalJS(`!!document.getElementById('entryExcludeBtn').closest('#entryExcludeWrap') && document.getElementById('entryExcludeBtn').closest('#entrySheet') === document.getElementById('entrySheet')`), '「排除这笔」按钮在 #entryExcludeWrap 里面');
    check(await evalJS(`document.getElementById('noteChips').closest('#entrySheet') === document.getElementById('entrySheet')`), '常用备注行在 #entrySheet 里面');
    check(await evalJS(`(()=>{ const el=document.getElementById('entryExcludeWrap'); return getComputedStyle(el).display === 'none'; })()`), '新建记录时「排除这笔」整块隐藏');
    const okHit = await evalJS(`(()=>{ const k=document.querySelector('#keypad .key[data-k="ok"]'); const r=k.getBoundingClientRect(); if(!(r.width>0 && r.height>0)) return 'empty'; if(r.bottom > innerHeight || r.top < 0) return 'off:' + Math.round(r.top) + '/' + Math.round(r.bottom); const el=document.elementFromPoint(r.left + r.width/2, r.top + r.height/2); return (el === k || (el && k.contains(el))) ? 'ok' : 'covered:' + (el ? (el.id || el.className || el.tagName) : 'none'); })()`);
    check(okHit === 'ok', `面板打开时「保存」键完整显示在屏幕里且点得到（实际 ${okHit}）`);
    await closeEntry();

    console.log('【2】统计页：本周期每天的柱状图');
    await openStats();
    check(await shown('#view-stats'), '切到统计 tab');
    check((await text('#dailyTitle')).trim() === '每天花费', '第一张卡标题「每天花费」');
    check(flat(await text('#dailyAux')).includes('合计¥140.00'), `标题右侧显示合计 ¥140.00（实际：${(await text('#dailyAux')).trim()}）`);
    const barCount = await evalJS(`document.querySelectorAll('#dailyChart .dcol').length`);
    check(barCount === DAYS_IN_MONTH, `柱状图按天铺满本月：${barCount} 根柱子（本月 ${DAYS_IN_MONTH} 天）`);
    const h3 = parseFloat(await barHeight(3)), h1 = parseFloat(await barHeight(1)), h20 = parseFloat(await barHeight(20)), h2 = parseFloat(await barHeight(2));
    check(Math.abs(h3 - 100) < 0.01, `花得最多的 3 号柱子最高 100%（实际 ${h3}%）`);
    check(Math.abs(h1 - 15 / 70 * 100) < 0.2, `1 号柱高按比例 15/70≈21.4%（实际 ${h1}%）`);
    check(Math.abs(h20 - 40 / 70 * 100) < 0.2, `20 号柱高按比例 40/70≈57.1%（实际 ${h20}%）`);
    check(await evalJS(`document.querySelector('${dcol(2)}').classList.contains('zero')`) && h2 === 0, '没花钱的 2 号是零值柱子（zero，高 0）');
    check(await evalJS(`document.querySelector('${dcol(12)}').classList.contains('zero')`), '12 号只有被排除的房租和收入 → 支出柱为 0（排除的不算）');
    check(flat(await text(`${dcol(1)} .dlab`)) === '1', '1 号下方标了日号「1」');
    const labCount = await evalJS(`Array.from(document.querySelectorAll('#dailyChart .dlab')).filter(e => e.textContent.trim()).length`);
    check(labCount <= 8 && labCount >= 5, `日号只标在 1 号 / 5 的倍数，不挤在一起（实际标了 ${labCount} 个）`);

    console.log('【3】默认选中花得最多的那天，展示当天明细');
    check(await evalJS(`document.querySelector('#dailyChart .dcol.sel').dataset.ds`) === dsOf(3), '默认选中花得最多的 3 号');
    const dd0 = flat(await text('#dailyDetail'));
    check(dd0.includes(`${CUR_MONTH}月3日`) && dd0.includes('支出-70.00'), `明细头部显示 3 号与支出 -70.00（实际：${(await text('#dailyDetail .dd-head')).trim()}）`);
    const rows3 = await evalJS(`document.querySelectorAll('#dailyDetail .row').length`);
    check(rows3 === 3, `3 号明细列出 3 笔（实际 ${rows3}）`);
    const ddRows = flat(await text('#dailyDetail'));
    check(ddRows.includes('午饭') && ddRows.includes('晚饭') && ddRows.includes('日用品'), '3 号明细包含午饭 / 晚饭 / 日用品');

    console.log('【4】点别的柱子切换当天明细；零值那天有提示');
    await click(dcol(1)); await sleep(300);
    check(await evalJS(`document.querySelector('#dailyChart .dcol.sel').dataset.ds`) === dsOf(1), '点 1 号柱子后选中态切到 1 号');
    check(flat(await text('#dailyDetail')).includes('支出-15.00'), '1 号明细合计 -15.00');
    check(await evalJS(`document.querySelectorAll('#dailyDetail .row').length`) === 2, '1 号明细列出 2 笔');
    check((await text('#dailyDetail')).includes('交通'), '1 号明细里有交通 5 元那笔');
    await click(dcol(2)); await sleep(300);
    check(flat(await text('#dailyDetail')).includes('这天没有支出记录'), '点没花钱的 2 号：显示「这天没有支出记录」');
    check(await evalJS(`document.querySelectorAll('#dailyDetail .row').length`) === 0, '2 号明细没有记录行');
    await click(dcol(12)); await sleep(300);
    check((await text('#dailyDetail')).includes('这天没有支出记录'), '12 号（只有被排除的房租）也显示没有支出记录');
    check(!(await text('#dailyDetail')).includes('房租'), '被排除的房租不出现在统计明细里');

    console.log('【5】点当天明细里的一笔 → 打开编辑面板');
    await click(dcol(3)); await sleep(300);
    await evalJS(`Array.from(document.querySelectorAll('#dailyDetail .row')).find(el => el.textContent.includes('晚饭')).click()`);
    await sleep(400);
    check(await evalJS(`document.getElementById('entrySheet').classList.contains('show')`), '点明细记录打开记账面板');
    check((await text('#entryTitle')).trim() === '编辑', '面板标题是「编辑」');
    check(await evalJS(`document.getElementById('amountInput').value`) === '20', '带出这笔金额 20');
    check(await evalJS(`document.getElementById('noteInput').value`) === '晚饭', '带出这笔备注「晚饭」');
    await closeEntry();

    console.log('【6】分类占比：点一行看这个分类具体花在哪');
    await waitFor(() => evalJS(`!!document.querySelector('#catBars .barrow[data-cat="餐饮"] .chev')`), 3000);
    const catRows = await evalJS(`Array.from(document.querySelectorAll('#catBars .barrow')).map(e => e.dataset.cat)`);
    check(catRows.join(',') === '购物,餐饮,交通', `分类占比按金额排序：购物(70)、餐饮(65)、交通(5)（实际 ${catRows.join(',')}）`);
    check((await evalJS(`!!document.querySelector('#catBars .barrow .chev')`)), '每行有 › 提示可以点');
    await click('#catBars .barrow[data-cat="餐饮"]'); await sleep(450);
    check(await shown('#utilSheet'), '点「餐饮」打开明细弹层');
    check((await text('#utilTitle')).trim() === '餐饮 · 支出明细', `弹层标题「餐饮 · 支出明细」（实际：${(await text('#utilTitle')).trim()}）`);
    const dsTxt = flat(await text('#utilBody .detail-sum'));
    check(dsTxt.includes('合计¥65.00') && dsTxt.includes('4笔') && dsTxt.includes('占本周期支出46.4%'), `汇总：合计 ¥65.00 / 4 笔 / 占 46.4%（实际：${dsTxt}）`);
    check(await evalJS(`document.querySelectorAll('#utilBody .row[data-id]').length`) === 4, '列出餐饮的 4 笔');
    const catListTxt = await text('#utilBody');
    check(catListTxt.includes('午饭') && catListTxt.includes('晚饭') && catListTxt.includes(`${CUR_MONTH}月5日`) && catListTxt.includes(`${CUR_MONTH}月1日`), '明细里有每笔的备注/日期');
    const firstRow = await evalJS(`document.querySelector('#utilBody .row[data-id] .cat').textContent`);
    check(firstRow === '午饭', `按日期从新到旧排：第一笔是 5 号的午饭（实际 ${firstRow}）`);
    await shot('stats-cat-detail');

    console.log('【7】分类明细里点一笔 → 关闭弹层并打开编辑面板');
    await evalJS(`Array.from(document.querySelectorAll('#utilBody .row[data-id]')).find(el => el.textContent.includes('晚饭')).click()`);
    await sleep(450);
    check(!(await evalJS(`document.getElementById('utilSheet').classList.contains('show')`)), '明细弹层关闭');
    check(await evalJS(`document.getElementById('entrySheet').classList.contains('show')`), '记账面板打开');
    check((await text('#entryTitle')).trim() === '编辑' && await evalJS(`document.getElementById('noteInput').value`) === '晚饭', '打开的是「晚饭」那一笔');
    await closeEntry();

    console.log('【8】其他分类与「收入」切换');
    await openStats();
    await click('#catBars .barrow[data-cat="购物"]'); await sleep(450);
    check((await text('#utilTitle')).trim() === '购物 · 支出明细', '点「购物」弹层标题正确');
    const buyTxt = flat(await text('#utilBody .detail-sum'));
    check(buyTxt.includes('合计¥70.00') && buyTxt.includes('2笔') && buyTxt.includes('50.0%'), `购物：合计 70.00 / 2 笔 / 50.0%（实际：${buyTxt}）`);
    check(await evalJS(`document.querySelectorAll('#utilBody .row[data-id]').length`) === 2, '列出购物的 2 笔（含没填备注的那笔）');
    check((await text('#utilBody')).includes('购物'), '没备注的那笔用分类「购物」当标题');
    await evalJS(`document.getElementById('utilCancel').click()`); await sleep(380);
    await evalJS(`document.querySelector('.seg button[data-stype="income"]').click()`); await sleep(350);
    check((await text('#dailyTitle')).trim() === '每天收入', '切到收入：第一张卡标题变「每天收入」');
    check(flat(await text('#dailyAux')).includes('合计¥500.00'), '收入合计 ¥500.00');
    check(await evalJS(`document.querySelector('#dailyChart .dcol.sel').dataset.ds`) === dsOf(12), '收入默认选中 12 号（工资那笔）');
    check(flat(await text('#dailyDetail')).includes('收入+500.00'), '12 号明细显示收入 +500.00');
    await click('#catBars .barrow[data-cat="工资"]'); await sleep(450);
    check((await text('#utilTitle')).trim() === '工资 · 收入明细', '收入分类也能点进明细');
    check(flat(await text('#utilBody .detail-sum')).includes('合计¥500.00') && flat(await text('#utilBody .detail-sum')).includes('100.0%'), '工资明细：合计 500.00 / 100.0%');
    await evalJS(`document.getElementById('utilCancel').click()`); await sleep(380);
    await evalJS(`document.querySelector('.seg button[data-stype="expense"]').click()`); await sleep(350);
    await shot('stats-daily');

    // 深色模式也看一眼
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
    await sleep(350);
    await shot('stats-daily-dark');
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
    await sleep(250);

    console.log('【9】记账面板：常用备注标签');
    await openFab();
    check(await shown('#noteChips'), '打开记账面板显示「常用」备注标签');
    const chips0 = await chips();
    check(chips0[0] === '午饭', `用得最多的「午饭」排第一（实际：${chips0.join(' / ')}）`);
    check(chips0.includes('日用品') && chips0.includes('晚饭'), '账本里用过的备注也在候选里（日用品、晚饭）');
    check(chips0.length <= 6, `最多显示 6 个标签（实际 ${chips0.length} 个）`);
    check(chips0.join('|') !== '', '候选来自当前账本已有记录（第一次打开没有本地记录也有得选）');
    await evalJS(`Array.from(document.querySelectorAll('#noteChips .nchip')).find(e => e.textContent === '日用品').click()`);
    await sleep(150);
    check(await evalJS(`document.getElementById('noteInput').value`) === '日用品', '点标签「日用品」→ 备注框填入「日用品」');
    check(await chipOn() === '日用品', '被选中的标签高亮');
    await evalJS(`Array.from(document.querySelectorAll('#noteChips .nchip')).find(e => e.textContent === '日用品').click()`);
    await sleep(150);
    check(await evalJS(`document.getElementById('noteInput').value`) === '', '再点一次同一个标签 → 取消备注（清空）');
    await evalJS(`Array.from(document.querySelectorAll('#noteChips .nchip')).find(e => e.textContent === '午饭').click()`);
    await sleep(150);
    check(await evalJS(`document.getElementById('noteInput').value`) === '午饭', '再点「午饭」→ 备注变成「午饭」');
    await shot('entry-note-chips');

    console.log('【10】新填的备注会被记住，下次直接可选');
    await setNote('咖啡');
    await setAmount('18');
    await keyOk();
    check(!(await evalJS(`document.getElementById('entrySheet').classList.contains('show')`)), '记一笔「咖啡 18」已保存');
    let hist = await noteHist();
    const hit1 = hist.find(x => x.t === '咖啡');
    check(!!hit1 && hit1.c === 1, `本机记住了新备注「咖啡」（jz_notes_v1）`);
    check(JSON.parse(JSON.stringify(hist)).every(x => x.t !== ''), '空备注不会被记住');
    await openFab();
    const chips1 = await chips();
    check(chips1.includes('咖啡'), `重新打开记账面板，「咖啡」出现在常用标签里（${chips1.join(' / ')}）`);
    await evalJS(`Array.from(document.querySelectorAll('#noteChips .nchip')).find(e => e.textContent === '咖啡').click()`);
    await sleep(150);
    await setAmount('20');
    await keyOk();
    hist = await noteHist();
    check(hist.find(x => x.t === '咖啡').c === 2, '再用一次「咖啡」→ 次数累加到 2');
    const dAfter = await data();
    check(dAfter.records.filter(r => r.note === '咖啡').length === 2, '两笔「咖啡」记录都在账本里');
    check((await text('#sumExpense')).trim() === '178.00', `支出合计增加到 178.00（实际 ${(await text('#sumExpense')).trim()}）`);

    console.log('【11】编辑已有记录时也能点常用备注改备注');
    await openLedger();
    await evalJS(`Array.from(document.querySelectorAll('#ledgerList .row')).find(el => el.textContent.includes('咖啡')).click()`);
    await sleep(400);
    check(await shown('#noteChips') && await chipOn() === '咖啡', '编辑「咖啡」那笔时，对应标签高亮');
    await evalJS(`Array.from(document.querySelectorAll('#noteChips .nchip')).find(e => e.textContent === '午饭').click()`);
    await sleep(150);
    check(await evalJS(`document.getElementById('noteInput').value`) === '午饭', '点「午饭」标签把备注改成午饭');
    await keyOk();
    const dEdit = await data();
    check(dEdit.records.filter(r => r.note === '咖啡').length === 1 && dEdit.records.filter(r => r.note === '午饭').length === 4, '保存后一笔咖啡改成午饭（咖啡 1 笔、午饭 4 笔）');
    check((await text('#sumExpense')).trim() === '178.00', '改备注不影响金额合计');

    console.log('【12】刷新后常用备注仍在；没填备注保存不产生空标签');
    await reload();
    await openFab();
    const chips2 = await chips();
    check(chips2.includes('午饭') && chips2.includes('咖啡'), `刷新后常用标签还在（${chips2.join(' / ')}）`);
    check(chips2.length <= 6, `标签数仍不超过 6（实际 ${chips2.length}）`);
    await setAmount('1');
    await setNote('');
    await keyOk();
    const chips3 = await (async () => { await openFab(); const c = await chips(); await closeEntry(); return c; })();
    check(chips3.every(t => t.trim() !== ''), '没填备注保存后不会多出空标签');
    check((await text('#sumExpense')).trim() === '179.00', `合计 179.00（实际 ${(await text('#sumExpense')).trim()}）`);

    console.log('【13】JS 错误检查');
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
