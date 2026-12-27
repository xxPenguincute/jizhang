// 「多用户版」端到端测试：真实 Python 后端 + 无头 Chrome 走 UI 流程
// 零 npm 依赖：Node 22 自带 WebSocket/fetch + 本机 Google Chrome（headless，走 CDP）
// 用法（项目根目录）：node server/tests/test_e2e.mjs
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');             // jizhang/
const SERVER_DIR = path.resolve(HERE, '..');            // jizhang/server
const PORT = 8797;
const BASE = `http://127.0.0.1:${PORT}`;
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PYTHON = process.env.PYTHON || 'python3';
const SHOTS = '/tmp/jz-build';

let fail = 0;
const check = (ok, what) => { if (ok) console.log('  ✓', what); else { fail++; console.log('  ✗', what); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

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

async function waitPort(url, tries = 80) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url); if (r.status < 500) return true; } catch {}
    await sleep(100);
  }
  return false;
}

async function main() {
  if (!fs.existsSync(CHROME)) { console.error('找不到 Google Chrome：' + CHROME); process.exit(2); }
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jz-multi-data-'));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'jz-multi-chrome-'));
  const py = spawn(PYTHON, [path.join(SERVER_DIR, 'app.py'), '--host', '127.0.0.1', '--port', String(PORT),
    '--data-dir', dataDir, '--public', path.join(SERVER_DIR, 'public'), '--quiet', '--no-rate-limit', '--backup-hours', '0'],
    { stdio: ['ignore', 'ignore', 'pipe'] });
  let pyErr = '';
  py.stderr.on('data', d => { pyErr += d.toString(); });
  const chrome = spawn(CHROME, [
    '--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + profile,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--disable-background-networking', '--disable-gpu', '--hide-scrollbars',
    '--no-sandbox', '--disable-dev-shm-usage', 'about:blank',
  ], { stdio: 'ignore' });
  const watchdog = setTimeout(() => { console.error('测试超时'); try { chrome.kill(); } catch {} try { py.kill(); } catch {} process.exit(1); }, 150000);
  watchdog.unref?.();

  let cdp;
  try {
    if (!(await waitPort(BASE + '/manifest.json'))) throw new Error('后端没有起来：' + pyErr.slice(0, 400));
    const portFile = path.join(profile, 'DevToolsActivePort');
    for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) await sleep(100);
    const [dport] = fs.readFileSync(portFile, 'utf8').split('\n');
    const tgt = await (await fetch(`http://127.0.0.1:${dport}/json/new?about:blank`, { method: 'PUT' })).json();
    cdp = await connect(tgt.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });

    var errs = [];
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
    const text = sel => evalJS(`(document.querySelector(${JSON.stringify(sel)})||{}).textContent || ''`);
    const click = sel => evalJS(`(()=>{ const el=document.querySelector(${JSON.stringify(sel)}); if(!el) return false; el.click(); return true; })()`);
    const shown = sel => evalJS(`(()=>{ const el=document.querySelector(${JSON.stringify(sel)}); if(!el) return false; const s=getComputedStyle(el); return s.display!=='none' && s.visibility!=='hidden' && el.getClientRects().length>0; })()`);
    const flat = s => s.replace(/\s+/g, '');
    const shot = async name => {
      fs.mkdirSync(SHOTS, { recursive: true });
      const s = await cdp.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(SHOTS, name + '.png'), Buffer.from(s.data, 'base64'));
    };
    const auth = () => evalJS(`(()=>{ try{ return JSON.parse(localStorage.getItem('jz_auth_v1')); }catch(e){ return null; } })()`);
    const store = () => evalJS(`(()=>{ try{ return JSON.parse(localStorage.getItem('jz_books_v1')); }catch(e){ return null; } })()`);
    const apiGet = async (p, token) => {
      const r = await fetch(BASE + p, { headers: { Authorization: 'Bearer ' + token } });
      let body = null; try { body = await r.json(); } catch {}
      return { status: r.status, body };
    };
    const apiPut = async (p, token, body) => {
      const r = await fetch(BASE + p, { method: 'PUT', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      let j = null; try { j = await r.json(); } catch {}
      return { status: r.status, body: j };
    };

    const submitAuth = async (mode, username, password) => {
      await click(`#authGate .auth-tabs button[data-mode="${mode}"]`);
      await sleep(80);
      await evalJS(`(()=>{ document.getElementById('authUser').value=${JSON.stringify(username)}; document.getElementById('authPass').value=${JSON.stringify(password)}; document.getElementById('authGo').click(); })()`);
    };
    const loginOk = async (username, password) => {
      await submitAuth('login', username, password);
      const ok = await waitFor(() => evalJS(`!document.getElementById('authGate').classList.contains('show') && !!document.getElementById('app') && getComputedStyle(document.getElementById('app')).display !== 'none'`), 8000);
      if (ok) await waitFor(async () => (await store()) && (await store()).books.length > 0, 6000);
      return !!ok;
    };
    const logout = async () => {
      await click('nav button[data-view="settings"]');
      await sleep(350);
      await click('#btnLogout');
      await waitFor(() => evalJS(`document.getElementById('authGate').classList.contains('show')`), 5000);
    };
    const gotoSettings = async () => { await click('nav button[data-view="settings"]'); await sleep(350); };
    const gotoLedger = async () => { await click('nav button[data-view="ledger"]'); await sleep(250); };
    const addRecord = async (amountStr) => {
      await gotoLedger();
      await click('#fab'); await sleep(380);
      await evalJS(`(()=>{ const i=document.getElementById('amountInput'); i.value=${JSON.stringify(amountStr)}; i.dispatchEvent(new Event('input',{bubbles:true})); })()`);
      await click('#keypad .key[data-k="ok"]'); await sleep(500);
    };
    const waitSynced = async (token, bookId, pred, timeout = 8000) => {
      let last = null;
      const ok = await waitFor(async () => {
        const r = await apiGet(`/api/books/${bookId}`, token);
        if (r.status !== 200) return false;
        last = r.body;
        return pred ? pred(r.body) : true;
      }, timeout);
      return ok ? last : last;
    };
    const bookOf = async (token, name) => {
      const r = await apiGet('/api/books', token);
      const list = r.body.books || [];
      return (name ? list.find(b => b.name === name) : (list.find(b => b.isDefault) || list[0])) || null;
    };

    // ============================================================
    console.log('【1】打开首页：未登录显示登录/注册页');
    await cdp.send('Page.navigate', { url: BASE + '/index.html' });
    await waitFor(() => evalJS(`document.readyState === 'complete' && !!document.getElementById('ledgerList')`));
    await waitFor(() => evalJS(`document.getElementById('authGate').classList.contains('show')`), 5000);
    check(await shown('#authGate'), '显示登录/注册页（#authGate）');
    check(!(await shown('#app')), '没登录时看不到记账主界面');
    check(!(await shown('#fab')), '没登录时看不到加号');
    await shot('multi-auth-gate');

    console.log('【2】错误提示：空用户名 / 错密码 / 重复注册');
    await evalJS(`(()=>{ document.getElementById('authUser').value=''; document.getElementById('authPass').value=''; document.getElementById('authGo').click(); })()`);
    await sleep(150);
    check((await text('#authErr')).includes('请输入用户名'), '空用户名提示「请输入用户名」');
    await submitAuth('register', 'alice_dev', 'secret123');
    const okA = await waitFor(() => evalJS(`!document.getElementById('authGate').classList.contains('show') && !!document.getElementById('app') && getComputedStyle(document.getElementById('app')).display !== 'none'`), 8000);
    check(okA, '注册 alice_dev 后进入主界面');
    await waitFor(async () => (await store()) && (await store()).books.length === 1, 6000);
    await waitFor(async () => (await text('#syncState')) !== '' && !flat(await text('#syncState')).includes('同步中') && !flat(await text('#syncState')).includes('等待'), 6000);
    const a1 = await auth();
    check(a1 && a1.username === 'alice_dev' && typeof a1.token === 'string' && a1.token.length > 20, '本地保存了 alice_dev 的登录令牌');
    const st1 = await store();
    check(st1 && st1.books.length === 1 && st1.books[0].name === '我的账本' && st1.books[0].role === 'owner' && st1.books[0].isDefault, '注册后自动有一本「我的账本」（所有者）');
    check((await text('#cycleTitle')).includes('月') || (await text('#cycleTitle')).length > 0, '主界面渲染出周期标题');

    console.log('【3】记一笔 → 自动同步到服务器');
    await gotoLedger();
    await click('#fab'); await sleep(380);
    check(await evalJS(`document.getElementById('keypad').closest('#entrySheet') === document.getElementById('entrySheet')`), '记账面板里包含页面数字键盘与保存键');
    const okHit = await evalJS(`(()=>{ const k=document.querySelector('#keypad .key[data-k="ok"]'); const r=k.getBoundingClientRect(); if(!(r.width>0 && r.height>0)) return 'empty'; if(r.bottom > innerHeight || r.top < 0) return 'off'; const el=document.elementFromPoint(r.left + r.width/2, r.top + r.height/2); return (el === k || (el && k.contains(el))) ? 'ok' : 'covered'; })()`);
    check(okHit === 'ok', '保存键显示在屏幕内且点得到（实际 ' + okHit + '）');
    await click('#entryCancel'); await sleep(380);
    await addRecord('38.5');
    const abook = await bookOf(a1.token);
    const srv1 = await waitSynced(a1.token, abook.id, r => Array.isArray(r.data && r.data.records) && r.data.records.some(x => x.amount === 38.5), 8000);
    check(srv1 && srv1.data.records.some(x => x.amount === 38.5 && x.type === 'expense'), '服务器已收到记录 38.50');
    check((await text('#sumExpense')).trim() === '38.50', `账本顶部支出 38.50（实际 ${(await text('#sumExpense')).trim()}）`);
    const st1b = await store();
    check(st1b.cache[String(abook.id)] && st1b.cache[String(abook.id)].dirty === false, '推送成功后本地 dirty 清零');
    check((await store()).books[0].rev >= 1, '本地账本 rev ≥ 1');

    console.log('【4】设置页：我的账本 / 账号区块');
    await gotoSettings();
    await waitFor(async () => (await text('#settingsAccount')).includes('当前登录'), 4000);
    const accTxt = flat(await text('#settingsAccount'));
    check(accTxt.includes('我的账本') && accTxt.includes('所有者') && accTxt.includes('alice_dev'), '设置页显示账本「我的账本 / 所有者」和账号 alice_dev');
    check(accTxt.includes('已同步'), `同步状态显示已同步（实际：${flat(await text('#syncState'))}）`);
    await shot('multi-settings-books');

    console.log('【5】重复用户名注册失败、错误密码登录失败');
    await logout();
    await submitAuth('register', 'alice_dev', 'secret123');
    await waitFor(async () => (await text('#authErr')).length > 0, 4000);
    check((await text('#authErr')).includes('已被注册'), `重复注册提示（实际：${(await text('#authErr')).trim()}）`);
    await submitAuth('login', 'alice_dev', 'wrongpass');
    await waitFor(async () => (await text('#authErr')).includes('不对'), 4000);
    check((await text('#authErr')).includes('用户名或密码不对'), '错误密码提示「用户名或密码不对」');

    console.log('【6】注册第二个账号 bob：看不到 alice 的账');
    await submitAuth('register', 'bob_dev', 'secret123');
    const okB = await waitFor(() => evalJS(`!document.getElementById('authGate').classList.contains('show') && getComputedStyle(document.getElementById('app')).display !== 'none'`), 8000);
    check(okB, '注册 bob_dev 并进入主界面');
    await waitFor(async () => { const s = await store(); return s && s.books.length === 1; }, 6000);
    const b1 = await auth();
    check(b1.username === 'bob_dev', '当前登录账号是 bob_dev');
    await waitFor(async () => (await text('#sumExpense')).trim() === '0.00', 5000);
    check((await text('#sumExpense')).trim() === '0.00', 'bob 的「我的账本」是空的（支出 0.00），看不到 alice 的 38.50');
    const st2 = await store();
    check(st2.books.length === 1 && st2.books[0].id !== abook.id, 'bob 的账本列表只有自己的账本');
    const bbook = await bookOf(b1.token);
    const cross = await apiGet(`/api/books/${abook.id}`, b1.token);
    check(cross.status === 403, 'bob 直接调接口读 alice 的账本 → 403');
    await addRecord('100');
    const srvB = await waitSynced(b1.token, bbook.id, r => r.data && r.data.records && r.data.records.some(x => x.amount === 100), 8000);
    check(srvB && srvB.data.records.length === 1, 'bob 记的 100 只进了自己的账本');

    console.log('【7】alice 生成「只读」邀请码');
    await logout();
    check(await loginOk('alice_dev', 'secret123'), 'alice_dev 重新登录成功');
    await gotoSettings();
    await click('#btnInvite'); await sleep(400);
    check((await text('#utilTitle')).includes('邀请别人加入'), '打开邀请弹层');
    await evalJS(`(()=>{ document.getElementById('invRole').value='viewer'; document.getElementById('invTtl').value='168'; document.getElementById('invGo').click(); })()`);
    const invOk = await waitFor(async () => (await text('#invCode')).trim().length >= 6, 5000);
    check(!!invOk, '生成了只读邀请码');
    const viewerCode = (await text('#invCode')).trim();
    await shot('multi-invite-sheet');
    check(flat(await text('#invList')).includes(viewerCode) && flat(await text('#invList')).includes('只读'), '活跃邀请码列表里有这个只读邀请码');
    await click('#utilCancel'); await sleep(350);

    console.log('【8】bob 用邀请码加入 → 只读模式：能看不能改');
    await logout();
    check(await loginOk('bob_dev', 'secret123'), 'bob_dev 重新登录成功');
    await gotoSettings();
    await click('#btnJoinBook'); await sleep(400);
    await evalJS(`(()=>{ document.getElementById('joinCode').value=${JSON.stringify(viewerCode)}; document.getElementById('joinGo').click(); })()`);
    const joined = await waitFor(async () => { const s = await store(); return s && s.books.length === 2 && s.current === abook.id; }, 8000);
    check(!!joined, 'bob 加入后被切到 alice 的「我的账本」');
    await waitFor(async () => (await text('#sumExpense')).trim() === '38.50', 6000);
    check((await text('#sumExpense')).trim() === '38.50', 'bob 能看到 alice 记的 38.50');
    await waitFor(async () => document.body.classList.contains('readonly-book'), 5000);
    check(await evalJS(`document.body.classList.contains('readonly-book')`), '只读账本给 body 加了 readonly-book');
    check(!(await shown('#fab')), '只读账本隐藏加号按钮');
    await gotoSettings();
    await waitFor(async () => (await text('#settingsAccount')).includes('只读'), 4000);
    check(!(await shown('#settingsEditable')), '只读账本隐藏可编辑设置区块（周期/预算/分类）');
    const accB = flat(await text('#settingsAccount'));
    check(accB.includes('退出账本') && !(await evalJS(`!!document.getElementById('btnInvite')`)) && !(await evalJS(`!!document.getElementById('btnRenameBook')`)), '只读成员没有「邀请别人 / 改名」，有「退出账本」');
    await gotoLedger();
    await evalJS(`document.querySelector('.row').click()`); await sleep(300);
    check(!(await evalJS(`document.getElementById('entrySheet').classList.contains('show')`)), '只读账本点记录不会打开编辑面板');
    check((await text('#toast')).includes('只有查看权限'), `点记录提示只有查看权限（实际：${(await text('#toast')).trim()}）`);
    await shot('multi-readonly-ledger');
    await evalJS(`document.querySelector('nav button[data-view="stats"]').click()`); await sleep(350);
    check(flat(await text('#dailyAux')).includes('合计¥38.50'), '只读账本统计页也显示每天柱状图与合计');
    await click('#catBars .barrow[data-cat="餐饮"]'); await sleep(400);
    check((await text('#utilTitle')).trim() === '餐饮 · 支出明细' && flat(await text('#utilBody')).includes('只读账本'), '只读账本可查看分类明细（提示只读）');
    await evalJS(`document.querySelector('#utilBody .row[data-id]').click()`); await sleep(300);
    check(!(await evalJS(`document.getElementById('entrySheet').classList.contains('show')`)) && await evalJS(`document.getElementById('utilSheet').classList.contains('show')`), '只读账本在分类明细里点某一笔不会打开编辑面板');
    await click('#utilCancel'); await sleep(300);
    await gotoLedger(); await sleep(200);
    await gotoSettings(); await sleep(300);
    await shot('multi-readonly-settings');

    console.log('【9】alice 在成员管理里把 bob 改成「可编辑」');
    await logout();
    check(await loginOk('alice_dev', 'secret123'), 'alice_dev 登录');
    await gotoSettings();
    await waitFor(async () => (await text('#settingsAccount')).includes('成员'), 4000);
    await click('#btnMembers'); await sleep(450);
    await waitFor(async () => (await text('#memList')).includes('bob_dev'), 5000);
    const memTxt = flat(await text('#memList'));
    check(memTxt.includes('alice_dev') && memTxt.includes('bob_dev') && memTxt.includes('所有者') && memTxt.includes('只读'), '成员列表显示 alice(所有者) 和 bob(只读)');
    await shot('multi-members');
    await click('#memList [data-uid]');   // 把 bob 改为可编辑
    const changed = await waitFor(async () => flat(await text('#memList')).includes('可编辑'), 5000);
    check(!!changed, '点「改为可编辑」后成员列表里 bob 变成可编辑');
    await click('#utilCancel'); await sleep(350);

    console.log('【10】bob 重新登录：共享账本变成可编辑，记账后 alice 也能看到（合并）');
    await logout();
    check(await loginOk('bob_dev', 'secret123'), 'bob_dev 登录');
    const b2 = await auth();
    check((await store()).books.find(b => b.id === abook.id).role === 'editor', '列表里共享账本角色已更新为 editor');
    await gotoSettings();
    const bkSel = `.book-item[data-book="${abook.id}"]`;
    await waitFor(() => shown(bkSel), 4000);
    await click(bkSel); await sleep(700);
    await waitFor(async () => !document.body.classList.contains('readonly-book'), 5000);
    check(!(await evalJS(`document.body.classList.contains('readonly-book')`)), '可编辑后不再是只读模式');
    check(await shown('#fab'), '加号按钮重新出现');
    await addRecord('12');
    const afterB = await waitSynced(b2.token, abook.id, r => r.data && r.data.records && r.data.records.length === 2 && r.data.records.some(x => x.amount === 12), 8000);
    check(afterB && afterB.data.records.length === 2, 'bob 用页面记的 12 推到服务器（与 38.50 共存，2 笔）');
    check((await text('#sumExpense')).trim() === '50.50', `bob 端支出合计 50.50（实际 ${(await text('#sumExpense')).trim()}）`);

    await logout();
    check(await loginOk('alice_dev', 'secret123'), 'alice_dev 重新登录拉取合并');
    const bkSelA = `.book-item[data-book="${abook.id}"]`;
    await gotoSettings();
    if (await shown(bkSelA)) { await click(bkSelA); await sleep(700); }
    await gotoLedger();
    await waitFor(async () => (await text('#sumExpense')).trim() === '50.50', 7000);
    check((await text('#sumExpense')).trim() === '50.50', 'alice 端也看到 2 笔合计 50.50（合并了 bob 记的 12）');

    console.log('【11】并发修改：服务器上有别人新版本时，本地再记一笔会先合并再重试');
    const a2 = await auth();
    const curSrv = await apiGet(`/api/books/${abook.id}`, a2.token);
    // 模拟另一端直接改服务器（加一笔 5 元），此时 alice 页面本地 rev 已过期
    const injected = JSON.parse(JSON.stringify(curSrv.body.data));
    const now = Date.now();
    injected.records.push({ id: 'other-device-1', type: 'expense', amount: 5, category: '餐饮', date: injected.records[0].date, note: '另一端', createdAt: now, updatedAt: now });
    const put1 = await apiPut(`/api/books/${abook.id}`, a2.token, { rev: curSrv.body.book.rev, data: injected });
    check(put1.status === 200, '服务器被另一端推进了一版（含 5 元记录）' + (put1.status !== 200 ? '（实际 ' + put1.status + '：' + JSON.stringify(put1.body) + '）' : ''));
    await addRecord('7');
    const merged = await waitSynced(a2.token, abook.id, r => r.data && r.data.records && r.data.records.length === 4 && r.data.records.some(x => x.id === 'other-device-1') && r.data.records.some(x => x.amount === 7), 10000);
    check(merged && merged.data.records.length === 4, '客户端遇到 409 后合并重试成功：服务器同时有另一端的 5 元和本地的 7 元（共 4 笔）');
    await waitFor(async () => (await text('#sumExpense')).trim() === '62.50', 6000);
    check((await text('#sumExpense')).trim() === '62.50', `alice 端合计 62.50（实际 ${(await text('#sumExpense')).trim()}）`);

    console.log('【12】新建 / 改名 / 删除账本');
    await gotoSettings();
    await evalJS(`window.prompt = () => '旅行账本'`);
    await click('#btnNewBook'); await sleep(800);
    await waitFor(async () => { const s = await store(); return s && s.books.length === 2; }, 6000);
    const st3 = await store();
    const travel = st3.books.find(b => b.name === '旅行账本');
    check(!!travel && st3.current === travel.id, '新建「旅行账本」并自动切过去');
    check((await text('#sumExpense')).trim() === '0.00', '新账本是空的');
    await gotoSettings();
    await evalJS(`window.prompt = () => '云南旅行'`);
    await click('#btnRenameBook'); await sleep(700);
    await waitFor(async () => flat(await text('#settingsAccount')).includes('云南旅行'), 5000);
    check(flat(await text('#settingsAccount')).includes('云南旅行'), '改名成功：云南旅行');

    console.log('【13】bob 退出共享账本 / alice 移除成员');
    await logout();
    check(await loginOk('bob_dev', 'secret123'), 'bob_dev 登录');
    await gotoSettings();
    await waitFor(() => shown(bkSel), 4000);
    await click(bkSel); await sleep(700);
    await gotoSettings();
    await evalJS(`window.confirm = () => true`);
    await click('#btnLeaveBook'); await sleep(800);
    await waitFor(async () => { const s = await store(); return s && !s.books.some(b => b.id === abook.id); }, 6000);
    check(!(await store()).books.some(b => b.id === abook.id), 'bob 退出共享账本后列表里不再有它');
    const bAfter = await auth();
    const afterLeave = await apiGet(`/api/books/${abook.id}`, bAfter.token);
    check(afterLeave.status === 403, '退出后 bob 再读 alice 账本 → 403');
    check((await store()).current === bbook.id, 'bob 自动切回自己的「我的账本」');

    console.log('【14】alice 删除非默认账本；默认账本不能删');
    await logout();
    check(await loginOk('alice_dev', 'secret123'), 'alice_dev 登录');
    await gotoSettings();
    await waitFor(async () => flat(await text('#settingsAccount')).includes('云南旅行'), 4000);
    const travelItem = await evalJS(`Array.from(document.querySelectorAll('.book-item')).find(el => el.textContent.includes('云南旅行'))?.dataset.book`);
    await click(`.book-item[data-book="${travelItem}"]`); await sleep(700);
    await gotoSettings();
    check(await evalJS(`!!document.getElementById('btnDelBook')`), '非默认账本有「删除账本」按钮');
    await evalJS(`window.confirm = () => true`);
    await click('#btnDelBook'); await sleep(900);
    await waitFor(async () => { const s = await store(); return s && s.books.length === 1; }, 6000);
    const st4 = await store();
    check(st4.books.length === 1 && st4.books[0].isDefault && st4.current === st4.books[0].id, '删除「云南旅行」后回到默认账本');
    check(!(await evalJS(`!!document.getElementById('btnDelBook')`)), '默认账本没有删除按钮');

    console.log('【15】页面刷新后保持登录（带令牌免登录）');
    await cdp.send('Page.reload', { ignoreCache: true });
    await waitFor(() => evalJS(`document.readyState === 'complete' && !!document.getElementById('ledgerList')`));
    await waitFor(() => evalJS(`!document.getElementById('authGate').classList.contains('show') && getComputedStyle(document.getElementById('app')).display !== 'none'`), 8000);
    check(!(await shown('#authGate')), '刷新后不显示登录页（令牌仍有效）');
    await waitFor(async () => (await text('#sumExpense')).trim() === '62.50', 8000);
    check((await text('#sumExpense')).trim() === '62.50', '刷新后账本数据仍在（62.50）');

    console.log('【16】退出登录清掉缓存；浏览器的令牌被清');
    await logout();
    check(await evalJS(`localStorage.getItem('jz_auth_v1') === null`), '退出登录后本地令牌已清除');
    check(await evalJS(`JSON.parse(localStorage.getItem('jz_books_v1')).cache && Object.keys(JSON.parse(localStorage.getItem('jz_books_v1')).cache).length === 0`), '退出登录后本地账本缓存已清空');
    await shot('multi-auth-gate-after');

    console.log('【17】JS 错误检查');
    check(errs.length === 0, '全程无 JS 报错' + (errs.length ? '：' + errs.join(' | ') : ''));
  } catch (e) {
    console.error('测试异常:', e);
    console.error('页面报错:', (typeof errs !== 'undefined' && errs) ? errs.join(' | ') : 'n/a');
    fail++;
  } finally {
    clearTimeout(watchdog);
    try { cdp && cdp.close(); } catch {}
    try { chrome.kill(); } catch {}
    try { py.kill(); } catch {}
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  }

  console.log(fail === 0 ? '\n全部通过 ✅\n' : `\n失败 ${fail} 项 ❌\n`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch(e => { console.error('测试异常:', e); process.exit(1); });
