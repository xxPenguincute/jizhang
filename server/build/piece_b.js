/* ============ 多用户：合并规则 / API / 同步 ============ */
// 多台设备同时改同一本账时按同一套规则合并，避免互相覆盖：
// 记录按 id 合并 + 修改时间 LWW（时间相同用确定性 tie-break）、删除墓碑只增不减、
// 清空水位线取更大值、设置/预算/分类按 updatedAt LWW。
function numOr0(v){ return (typeof v === 'number' && isFinite(v)) ? v : 0; }
function normRecord(rr){
  if(!rr || typeof rr !== 'object') return null;
  if(typeof rr.id !== 'string' || !rr.id || rr.id.length > 64) return null;
  if(rr.type !== 'expense' && rr.type !== 'income') return null;
  if(typeof rr.amount !== 'number' || !isFinite(rr.amount) || rr.amount <= 0) return null;
  if(typeof rr.category !== 'string' || !rr.category || rr.category.length > 20) return null;
  if(typeof rr.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(rr.date)) return null;
  const rec = {
    id: rr.id, type: rr.type,
    amount: Math.round(rr.amount * 100) / 100,
    category: rr.category, date: rr.date,
    note: typeof rr.note === 'string' ? rr.note.slice(0, 200) : '',
    createdAt: numOr0(rr.createdAt),
    updatedAt: numOr0(rr.updatedAt)
  };
  if(rr.exclude === true) rec.exclude = true;
  return rec;
}
function recTime(r){ return Math.max(numOr0(r.updatedAt), numOr0(r.createdAt)); }
function normDeletedMap(m){
  const out = {};
  if(m && typeof m === 'object' && !Array.isArray(m)){
    for(const k of Object.keys(m)){
      const v = m[k];
      if(typeof k === 'string' && k && k.length <= 64 && typeof v === 'number' && isFinite(v)) out[k] = v;
    }
  }
  return out;
}
function normCategories(c){
  if(!c || typeof c !== 'object') return null;
  const clean = (arr)=>{
    if(!Array.isArray(arr)) return [];
    const out = [];
    for(const it of arr){
      if(!it || typeof it !== 'object') continue;
      if(typeof it.n !== 'string' || !it.n || it.n.length > 20) continue;
      out.push({ n: it.n, e: (typeof it.e === 'string' && it.e) ? it.e.slice(0,4) : '📦' });
    }
    return out;
  };
  const ex = clean(c.expense), inc = clean(c.income);
  if(!ex.length || !inc.length) return null;
  return { expense: ex, income: inc, updatedAt: numOr0(c.updatedAt) };
}
function recTieKey(r){
  return (r.exclude ? '1' : '0') + '|' + r.type + '|' + r.amount + '|' + r.category + '|' + r.date + '|' + r.note;
}
function startDayTieKey(d){ return (d !== 1 ? '1' : '0') + '|' + String(d).padStart(2, '0'); }
function budgetTieKey(b){
  const n = normBudget(b);
  return (n.amount > 0 ? '1' : '0') + '|' + String(Math.round(n.amount * 100)).padStart(14, '0') + '|' + (n.excludeRent ? '1' : '0');
}
function categoriesTieKey(c){
  const n = normCategories(c);
  if(!n) return '';
  return String(n.expense.length + n.income.length).padStart(4, '0') + '|' + JSON.stringify([n.expense, n.income]);
}

// 把服务器返回的一份账本数据合并进当前 data；返回是否有变化
function mergeRemoteData(rem){
  if(!rem || typeof rem !== 'object') return false;
  let changed = false;

  // 清空水位线：两边取更大的
  const clearAt = Math.max(numOr0(data.clearedAt), numOr0(rem.clearedAt));
  if(clearAt > numOr0(data.clearedAt)){ data.clearedAt = clearAt; changed = true; }

  // 删除墓碑只增不减，时间取最大
  if(!data.deleted || typeof data.deleted !== 'object' || Array.isArray(data.deleted)) data.deleted = {};
  const remDel = normDeletedMap(rem.deleted);
  for(const id in remDel){
    if(!(numOr0(data.deleted[id]) >= remDel[id])){ data.deleted[id] = remDel[id]; changed = true; }
  }
  const dead = (id, t) => Math.max(numOr0(data.deleted[id]), clearAt) >= t;

  // 记录：按 id 合并，谁修改得更晚取谁；晚于墓碑/清空线的才算数
  const idx = new Map();
  for(let i = 0; i < data.records.length; i++) idx.set(data.records[i].id, i);
  if(Array.isArray(rem.records)){
    for(const rr of rem.records){
      const r = normRecord(rr);
      if(!r) continue;
      const t = recTime(r);
      if(t && dead(r.id, t)) continue;
      const at = idx.get(r.id);
      if(at === undefined){
        data.records.push(r); idx.set(r.id, data.records.length - 1); changed = true;
      }else{
        const cur = data.records[at];
        const tr = recTime(r), tc = recTime(cur);
        if(tr > tc || (tr === tc && recTieKey(r) > recTieKey(cur))){
          data.records[at] = r; changed = true;
        }
      }
    }
  }
  const kept = [];
  for(const r of data.records){
    const t = recTime(r);
    if(t && dead(r.id, t)){ changed = true; continue; }
    kept.push(r);
  }
  if(kept.length !== data.records.length) data.records = kept;

  // 设置 / 预算 / 分类：按最后修改时间取新的；时间相同（如旧数据都没有 updatedAt）按时确定性键比较
  const rs = rem.settings;
  if(rs && typeof rs === 'object' && typeof rs.startDay === 'number' && rs.startDay >= 1 && rs.startDay <= 31 && Math.floor(rs.startDay) === rs.startDay){
    const rt = numOr0(rs.updatedAt), lt = numOr0(data.settings.updatedAt);
    if(rt > lt || (rt === lt && startDayTieKey(rs.startDay) > startDayTieKey(data.settings.startDay))){
      if(data.settings.startDay !== rs.startDay){ data.settings.startDay = rs.startDay; changed = true; }
      if(rt > lt && numOr0(data.settings.updatedAt) !== rt){ data.settings.updatedAt = rt; changed = true; }
    }
  }
  const rb = normBudget(rem.budget), lb = normBudget(data.budget);
  const rbt = rb.updatedAt, lbt = lb.updatedAt;
  if(rbt > lbt || (rbt === lbt && budgetTieKey(rb) > budgetTieKey(lb))){
    if(rb.amount !== lb.amount || rb.excludeRent !== lb.excludeRent || rbt !== lbt){
      data.budget = rb; changed = true;
    }
  }
  const rc = normCategories(rem.categories);
  if(rc){
    const rct = rc.updatedAt, lct = numOr0(data.categories.updatedAt);
    if(rct > lct || (rct === lct && categoriesTieKey(rc) > categoriesTieKey(data.categories))){
      data.categories = rc; changed = true;
    }
  }
  return changed;
}

/* ---------- HTTP ---------- */
// 统一请求封装：自动带登录令牌；401 时清掉本地会话回到登录页；断网抛 network=true 的错误
async function api(method, path, body){
  const headers = { 'Accept': 'application/json' };
  if(auth && auth.token) headers['Authorization'] = 'Bearer ' + auth.token;
  if(body !== undefined) headers['Content-Type'] = 'application/json';
  let resp;
  try{
    resp = await fetch(path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: 'no-store'
    });
  }catch(e){
    const er = new Error('网络不可用');
    er.network = true;
    throw er;
  }
  let j = null;
  try{ j = await resp.json(); }catch(e){}
  if(resp.status === 401 && auth && path !== '/api/login' && path !== '/api/register'){
    forceLogout('登录已过期，请重新登录');
  }
  if(!resp.ok){
    const er = new Error((j && j.error) || ('请求失败（' + resp.status + '）'));
    er.status = resp.status;
    er.payload = j || null;
    throw er;
  }
  return j || {};
}

/* ---------- 同步（服务器 + 本地缓存 + 合并） ---------- */
let syncBusy = 0;        // 正在跑的同步请求数
let syncErr = '';        // 最近一次同步失败原因（显示在设置页）
let lastSyncAt = 0;      // 当前账本最近一次同步成功时间
let syncTimer = null;    // 防抖计时器
let syncChain = Promise.resolve();

function scheduleSync(){
  if(!auth || !currentBookId) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(()=>{
    syncTimer = null;
    if(auth && currentBookId) queueSync(currentBookId, false);
  }, AUTO_SYNC_DEBOUNCE_MS);
}
function queueSync(bookId, manual){
  syncChain = syncChain.then(()=> doSyncBook(bookId, manual)).catch(()=>{});
  return syncChain;
}

function mergeBookMeta(meta){
  if(!meta || typeof meta.id !== 'number') return;
  const i = store.books.findIndex(b => b.id === meta.id);
  const cur = i >= 0 ? store.books[i] : {};
  const next = Object.assign({}, cur, {
    id: meta.id,
    name: (typeof meta.name === 'string' && meta.name) ? meta.name : (cur.name || '账本'),
    role: meta.role || cur.role,
    ownerName: (typeof meta.ownerName === 'string') ? meta.ownerName : (cur.ownerName || ''),
    rev: (typeof meta.rev === 'number') ? meta.rev : numOr0(cur.rev),
    updatedAt: (typeof meta.updatedAt === 'number') ? meta.updatedAt : numOr0(cur.updatedAt),
    memberCount: (typeof meta.memberCount === 'number') ? meta.memberCount : (cur.memberCount || 1),
    isDefault: !!meta.isDefault
  });
  if(i >= 0) store.books[i] = next; else store.books.push(next);
}

async function doSyncBook(bookId, manual){
  if(!auth || !bookId) return false;
  syncBusy++;
  updateSyncStateUI();
  const isCurrent = () => bookId === currentBookId;
  try{
    let refreshed = false;
    for(let attempt = 0; attempt < 3; attempt++){
      const r = await api('GET', '/api/books/' + bookId);
      const meta = r.book;
      mergeBookMeta(meta);
      const canEdit = meta.role === 'owner' || meta.role === 'editor';
      const c = cacheOf(bookId);
      if(isCurrent()){
        if(r.data && typeof r.data === 'object') refreshed = mergeRemoteData(r.data) || refreshed;
        c.data = data;
        if(refreshed){ renderAll(); renderSettings(); }
      }else if(r.data && typeof r.data === 'object' && !c.dirty){
        c.data = normData(structuredClone(r.data));
      }
      if(canEdit && c.dirty){
        try{
          const res = await api('PUT', '/api/books/' + bookId, { rev: meta.rev, data: c.data });
          c.rev = res.rev;
          c.dirty = false;
          const b = store.books.find(x => x.id === bookId);
          if(b){ b.rev = res.rev; b.updatedAt = res.updatedAt; }
          persistStore();
        }catch(e){
          // 版本冲突：重新 GET（下一轮会 mergeRemoteData 合并后再 PUT）
          if(e && e.status === 409 && attempt < 2 && (isCurrent() || !c.dirty)) continue;
          throw e;
        }
      }else{
        c.rev = meta.rev;
        if(!canEdit) c.dirty = false;
        persistStore();
      }
      syncErr = '';
      if(isCurrent()) lastSyncAt = Date.now();
      updateSyncStateUI();
      if(manual && isCurrent()) toast(refreshed ? '已同步（合并了其他设备的修改）' : '已同步');
      return true;
    }
    throw new Error('同步冲突，请稍后再试');
  }catch(e){
    if(e && e.status === 401) return false;   // 已在 api() 里退出登录
    if(e && e.status === 403){
      // 被移出账本 / 已无权限：刷新列表，把已失效的账本去掉
      if(isCurrent()) toast('你已不在这个账本里');
      try{ await refreshBooks(); }catch(_){}
      if(isCurrent()) await pickDefaultBook();
      return false;
    }
    if(isCurrent()){
      syncErr = (e && e.message) ? e.message : '同步失败';
      updateSyncStateUI();
      if(manual) toast('同步失败：' + syncErr);
    }
    return false;
  }finally{
    syncBusy--;
    updateSyncStateUI();
  }
}

function syncStateText(){
  if(!auth) return '';
  const cur = currentBook();
  if(syncBusy > 0) return '同步中…';
  if(syncErr) return '同步失败：' + syncErr;
  if(lastSyncAt) return '已同步 ' + fmtClock(lastSyncAt);
  if(cur && cur.role === 'viewer') return '只读账本 · 等待同步';
  return '等待同步';
}
function updateSyncStateUI(){
  const cur = currentBook();
  if(cur && cur.role === 'viewer') document.body.classList.add('readonly-book');
  else document.body.classList.remove('readonly-book');
  const el = document.getElementById('syncState');
  if(el){
    el.textContent = syncStateText();
    el.classList.toggle('err', !!syncErr);
  }
}

async function refreshBooks(){
  const r = await api('GET', '/api/books');
  const list = Array.isArray(r.books) ? r.books : [];
  store.books = list.map(b => ({
    id: b.id, name: b.name, role: b.role, ownerName: b.ownerName || '',
    rev: numOr0(b.rev), updatedAt: numOr0(b.updatedAt),
    memberCount: b.memberCount || 1, isDefault: !!b.isDefault
  }));
  const ids = new Set(store.books.map(b => b.id));
  for(const k of Object.keys(store.cache)){
    if(!ids.has(Number(k)) && Number(k) !== currentBookId) delete store.cache[k];
  }
  if(currentBookId && !ids.has(currentBookId)){
    currentBookId = null; store.current = null;
  }
  persistStore();
  renderBookSettings();
  return store.books;
}

async function pickDefaultBook(){
  const def = store.books.find(b => b.isDefault) || store.books[0];
  if(def){ await openBook(def.id); return; }
  currentBookId = null; store.current = null; persistStore();
  data = structuredClone(DEFAULT_DATA);
  renderAll(); renderSettings(); renderBookSettings();
}

/* ---------- 切换账本 ---------- */
async function openBook(id, opts){
  id = Number(id);
  if(!id) return;
  const doSync = !(opts && opts.sync === false);
  const prev = currentBookId;
  if(prev && prev !== id){
    clearTimeout(syncTimer); syncTimer = null;
    // 切走前把旧账本还没推上去的改动排进同步队列（不阻塞切换）
    if(auth && cacheOf(prev).dirty) queueSync(prev, false);
  }
  closeEntry(); closeUtil();
  currentBookId = id; store.current = id;
  lastSyncAt = 0; syncErr = '';
  const c = cacheOf(id);
  data = normData(c.data ? structuredClone(c.data) : null);
  if(!c.data) c.data = data;
  cycleOffset = 0;
  persistStore();
  updateSyncStateUI();
  renderAll(); renderSettings(); renderBookSettings();
  document.getElementById('main').scrollTop = 0;
  if(doSync) queueSync(id, false);
}

/* ---------- 登录 / 注册 ---------- */
let authMode = 'login';
function bindAuthUI(){
  document.querySelectorAll('#authGate .auth-tabs button').forEach(btn => {
    btn.onclick = ()=>{
      authMode = btn.dataset.mode === 'register' ? 'register' : 'login';
      document.querySelectorAll('#authGate .auth-tabs button').forEach(x => x.classList.toggle('active', x === btn));
      const go = document.getElementById('authGo');
      go.textContent = authMode === 'login' ? '登录' : '注册并开始记账';
      document.getElementById('authPass').setAttribute('autocomplete', authMode === 'login' ? 'current-password' : 'new-password');
      document.getElementById('authErr').textContent = '';
    };
  });
  const go = document.getElementById('authGo');
  go.onclick = submitAuth;
  ['authUser', 'authPass'].forEach(id => {
    document.getElementById(id).addEventListener('keydown', (ev)=>{
      if(ev.key === 'Enter'){ ev.preventDefault(); submitAuth(); }
    });
  });
}

async function submitAuth(){
  const userEl = document.getElementById('authUser');
  const passEl = document.getElementById('authPass');
  const errEl = document.getElementById('authErr');
  const go = document.getElementById('authGo');
  if(go.disabled) return;
  const username = userEl.value.trim();
  const password = passEl.value;
  if(!username){ errEl.textContent = '请输入用户名'; userEl.focus(); return; }
  if(!password){ errEl.textContent = '请输入密码'; passEl.focus(); return; }
  if(authMode === 'register' && password.length < 6){ errEl.textContent = '密码至少 6 位'; passEl.focus(); return; }
  errEl.textContent = '';
  go.disabled = true;
  go.textContent = authMode === 'login' ? '登录中…' : '注册中…';
  try{
    const r = await api('POST', authMode === 'login' ? '/api/login' : '/api/register', {username, password});
    auth = {token: r.token, userId: r.user.id, username: r.user.username};
    saveAuth();
    // 新登录：清掉本地可能残留的其它账号缓存
    store = {books: [], current: null, cache: {}};
    currentBookId = null;
    persistStore();
    try{ localStorage.removeItem('jz_notes_v1'); }catch(e){}
    passEl.value = '';
    syncErr = ''; lastSyncAt = 0;
    const wasRegister = authMode === 'register';
    await enterApp();
    toast(wasRegister ? '注册成功，已经为你建好「我的账本」' : '欢迎回来，' + auth.username);
  }catch(e){
    errEl.textContent = (e && e.message) ? e.message : '出错了，请重试';
  }finally{
    go.disabled = false;
    go.textContent = authMode === 'login' ? '登录' : '注册并开始记账';
  }
}

function showAuthGate(msg){
  document.getElementById('authGate').classList.add('show');
  document.getElementById('app').style.display = 'none';
  document.getElementById('fab').style.display = 'none';
  document.getElementById('mask').classList.remove('show');
  document.getElementById('entrySheet').classList.remove('show');
  document.getElementById('utilSheet').classList.remove('show');
  document.body.classList.remove('readonly-book');
  const err = document.getElementById('authErr');
  if(err) err.textContent = msg || '';
  setTimeout(()=>{ const u = document.getElementById('authUser'); if(u && !u.value) u.focus(); }, 80);
}
function hideAuthGate(){
  document.getElementById('authGate').classList.remove('show');
  document.getElementById('app').style.display = '';
  document.getElementById('fab').style.display = '';
  document.getElementById('authErr').textContent = '';
}
function clearLocalSession(){
  auth = null; saveAuth();
  store = {books: [], current: null, cache: {}};
  currentBookId = null;
  persistStore();
  // 常用备注是本机记账面板的快捷标签：退出登录时一起清掉，免得换账号后看到上一个人的备注
  try{ localStorage.removeItem('jz_notes_v1'); }catch(e){}
  data = structuredClone(DEFAULT_DATA);
  cycleOffset = 0;
  lastSyncAt = 0; syncErr = '';
}
function forceLogout(msg){
  clearLocalSession();
  showAuthGate(msg || '');
}
async function doLogout(){
  try{ if(auth) await api('POST', '/api/logout', {}); }catch(e){}
  clearLocalSession();
  renderAll();
  renderBookSettings();
  showAuthGate('');
  toast('已退出登录');
}

async function enterApp(){
  hideAuthGate();
  let offline = false;
  try{
    await refreshBooks();
  }catch(e){
    if(e && e.status === 401) return;
    offline = true;
    if(!store.books.length){ showAuthGate('当前连不上服务器，请检查网络后再试'); return; }
  }
  let bid = currentBookId;
  if(!bid || !store.books.some(b => b.id === bid)){
    const def = store.books.find(b => b.isDefault) || store.books[0];
    bid = def ? def.id : null;
  }
  if(!bid){ renderAll(); renderSettings(); renderBookSettings(); return; }
  await openBook(bid, {sync: false});
  if(offline){
    syncErr = '网络不可用，先用本机缓存';
    updateSyncStateUI();
    toast('当前没网，先用本机缓存');
  }else{
    queueSync(bid, false);
  }
}

/* ---------- 设置页：账本 / 账号 ---------- */
function renderBookSettings(){
  const box = document.getElementById('settingsAccount');
  if(!box) return;
  const cur = currentBook();
  let h = '<div class="sechead">我的账本</div><div class="list">';
  if(!store.books.length){
    h += '<div class="item plain"><div class="ik">' + (navigator.onLine === false ? '当前离线，账本列表还没加载' : '还没有账本') + '</div></div>';
  }
  for(const b of store.books){
    const on = b.id === currentBookId;
    let meta = roleText(b.role);
    if(b.role !== 'owner' && b.ownerName) meta += ' · ' + b.ownerName + ' 的';
    if(b.memberCount > 1) meta += ' · ' + b.memberCount + ' 人';
    h += '<div class="item book-item' + (on ? ' on' : '') + '" data-book="' + b.id + '">' +
      '<div class="ik" style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + (on ? '● ' : '') + esc(b.name) + '</div>' +
      '<div class="iv">' + esc(meta) + '</div>' +
      (on ? '<span class="book-cur">当前</span>' : '<div class="chev">›</div>') + '</div>';
  }
  h += '</div>';
  if(cur){
    h += '<div class="book-meta"><span id="syncState"></span><button type="button" class="btn mini" id="btnSyncNow">立即同步</button></div>';
    h += '<div class="book-acts">';
    h += '<button type="button" class="btn mini" id="btnNewBook">新建账本</button>';
    h += '<button type="button" class="btn mini" id="btnJoinBook">加入共享账本</button>';
    if(cur.role === 'owner' || cur.role === 'editor') h += '<button type="button" class="btn mini" id="btnInvite">邀请别人</button>';
    h += '<button type="button" class="btn mini" id="btnMembers">成员' + (cur.memberCount ? ' ' + cur.memberCount : '') + '</button>';
    if(cur.role === 'owner') h += '<button type="button" class="btn mini" id="btnRenameBook">改名</button>';
    if(cur.role === 'owner' && !cur.isDefault) h += '<button type="button" class="btn mini danger" id="btnDelBook">删除账本</button>';
    if(cur.role !== 'owner') h += '<button type="button" class="btn mini danger" id="btnLeaveBook">退出账本</button>';
    h += '</div>';
    if(cur.role === 'viewer') h += '<div class="hint" style="margin:0 14px 10px;">这是共享给你的「只读」账本：可以看账和统计，不能增删改。想一起记的话，让账本所有者把你的权限改成「可编辑」。</div>';
  }
  h += '<div class="sechead">账号</div><div class="list">' +
    '<div class="item plain"><div class="ik">当前登录</div><div class="iv">' + esc(auth ? auth.username : '—') + '</div></div>' +
    '<div class="item" id="btnLogout"><div class="ik">退出登录</div><div class="chev">›</div></div>' +
    '</div>' +
    '<div class="hint">每个账号默认有自己的「我的账本」，里面的账只有自己看得到。要一起记同一本账：切到那本账 → 点「邀请别人」生成邀请码发给对方 → 对方登录后在「加入共享账本」里填邀请码。邀请时可以选「可编辑」或「只读」，之后还能在「成员」里随时调整或移除。</div>';
  box.innerHTML = h;
  box.querySelectorAll('.book-item').forEach(el => {
    el.onclick = ()=>{ const id = Number(el.dataset.book); if(id && id !== currentBookId) openBook(id); };
  });
  const on = (id, fn)=>{ const el = box.querySelector('#' + id); if(el) el.onclick = fn; };
  on('btnSyncNow', ()=>{ if(currentBookId){ lastSyncAt = 0; queueSync(currentBookId, true); } });
  on('btnNewBook', createBookFlow);
  on('btnJoinBook', openJoinSheet);
  on('btnInvite', openInviteSheet);
  on('btnMembers', openMembersSheet);
  on('btnRenameBook', renameBookFlow);
  on('btnDelBook', deleteBookFlow);
  on('btnLeaveBook', leaveBookFlow);
  on('btnLogout', doLogout);
  updateSyncStateUI();
}

/* ---------- 账本操作 ---------- */
async function createBookFlow(){
  const name = prompt('新账本的名字（比如：旅行、装修）');
  if(name === null) return;
  const n = name.trim();
  if(!n){ toast('请输入账本名称'); return; }
  try{
    const r = await api('POST', '/api/books', {name: n});
    await refreshBooks();
    await openBook(r.book.id);
    toast('已创建账本「' + r.book.name + '」');
  }catch(e){ toast(e.message || '创建失败'); }
}

async function renameBookFlow(){
  const cur = currentBook();
  if(!cur) return;
  const name = prompt('账本名称', cur.name);
  if(name === null) return;
  const n = name.trim();
  if(!n || n === cur.name) return;
  try{
    await api('PATCH', '/api/books/' + cur.id, {name: n});
    await refreshBooks();
    renderBookSettings();
    toast('已改名为「' + n + '」');
  }catch(e){ toast(e.message || '改名失败'); }
}

async function deleteBookFlow(){
  const cur = currentBook();
  if(!cur) return;
  if(cur.isDefault){ toast('默认账本不能删除'); return; }
  if(!confirm('删除账本「' + cur.name + '」？\n里面的所有记录都会被删掉，其他成员也会失去访问。')) return;
  if(!confirm('再确认一次：真的删除「' + cur.name + '」吗？')) return;
  try{
    await api('DELETE', '/api/books/' + cur.id, undefined);
    await refreshBooks();
    toast('已删除');
    await pickDefaultBook();
  }catch(e){ toast(e.message || '删除失败'); }
}

async function leaveBookFlow(){
  const cur = currentBook();
  if(!cur || cur.role === 'owner') return;
  if(!confirm('退出共享账本「' + cur.name + '」？\n退出后需要重新用邀请码才能再加入。')) return;
  try{
    await api('POST', '/api/books/' + cur.id + '/leave', {});
    await refreshBooks();
    toast('已退出账本');
    await pickDefaultBook();
  }catch(e){ toast(e.message || '退出失败'); }
}

function openJoinSheet(){
  const html =
    '<div style="padding:6px 14px 12px;font-size:13px;color:var(--text-secondary);line-height:1.7;">把对方给你的邀请码填在下面，加入后就能和对方看同一本账（能不能记账由发邀请的人决定）。</div>' +
    '<input class="form-inp" id="joinCode" placeholder="粘贴邀请码" maxlength="32" autocomplete="off" autocapitalize="off" spellcheck="false">' +
    '<div class="msg-line" id="joinMsg"></div>' +
    '<div class="btnrow"><div class="btn primary" id="joinGo">加入</div></div>';
  openUtil('加入共享账本', html, ()=>{
    const go = document.getElementById('joinGo');
    const inp = document.getElementById('joinCode');
    const msg = document.getElementById('joinMsg');
    const run = async ()=>{
      const code = inp.value.trim();
      if(!code){ msg.textContent = '请先填写邀请码'; return; }
      if(go.dataset.busy) return;
      go.dataset.busy = '1'; go.style.opacity = '.5'; msg.textContent = '';
      try{
        const r = await api('POST', '/api/invites/' + encodeURIComponent(code) + '/accept', {});
        await refreshBooks();
        closeUtil();
        await openBook(r.book.id);
        toast(r.joined ? ('已加入「' + r.book.name + '」（' + roleText(r.book.role) + '）') : ('你已经在这本账里（' + roleText(r.book.role) + '）'));
      }catch(e){
        msg.textContent = e.message || '加入失败';
      }finally{
        delete go.dataset.busy; go.style.opacity = '';
      }
    };
    go.onclick = run;
    inp.addEventListener('keydown', (ev)=>{ if(ev.key === 'Enter'){ ev.preventDefault(); run(); } });
    setTimeout(()=> inp.focus(), 80);
  });
}

function openInviteSheet(){
  const cur = currentBook();
  if(!cur) return;
  if(cur.role !== 'owner' && cur.role !== 'editor'){ toast('只有所有者或可编辑成员能邀请别人'); return; }
  const html =
    '<div style="padding:4px 14px 12px;font-size:13px;color:var(--text-secondary);line-height:1.7;">选好对方加入后能做什么，生成一个邀请码发给对方。同一个邀请码可以邀请多个人，到期自动失效，也可以随时撤销。</div>' +
    '<div class="form-lab">加入后能做什么</div>' +
    '<select class="form-sel" id="invRole">' +
      '<option value="editor">可编辑 —— 能记账、改账、改预算和分类</option>' +
      '<option value="viewer">只读 —— 只能看账和统计，不能改</option>' +
    '</select>' +
    '<div class="form-lab">有效期</div>' +
    '<select class="form-sel" id="invTtl">' +
      '<option value="24">24 小时</option><option value="168" selected>7 天</option><option value="720">30 天</option>' +
    '</select>' +
    '<div class="btnrow"><div class="btn primary" id="invGo">生成邀请码</div></div>' +
    '<div id="invOut"></div>' +
    '<div class="form-lab" style="padding-top:4px;">还没过期的邀请码</div>' +
    '<div class="list" id="invList" style="margin:0 14px 16px;"></div>';
  openUtil('邀请别人加入「' + cur.name + '」', html, ()=>{
    const out = document.getElementById('invOut');
    const listEl = document.getElementById('invList');
    const loadList = async ()=>{
      try{
        const r = await api('GET', '/api/books/' + cur.id + '/invites');
        const items = r.invites || [];
        if(!items.length){ listEl.innerHTML = '<div class="inv-row"><span class="grow">还没有有效的邀请码</span></div>'; return; }
        listEl.innerHTML = items.map(it =>
          '<div class="inv-row"><span class="cd">' + esc(it.code) + '</span>' +
          '<span class="grow">' + esc(it.roleText) + ' · ' + fmtDateTime(it.expiresAt) + ' 到期 · 已用 ' + it.uses + ' 次</span>' +
          '<button type="button" class="btn mini" data-rev="' + esc(it.code) + '">撤销</button></div>'
        ).join('');
        listEl.querySelectorAll('[data-rev]').forEach(btn => {
          btn.onclick = async ()=>{
            try{ await api('DELETE', '/api/invites/' + encodeURIComponent(btn.dataset.rev), undefined); toast('已撤销'); loadList(); }
            catch(e){ toast(e.message || '撤销失败'); }
          };
        });
      }catch(e){
        listEl.innerHTML = '<div class="inv-row"><span class="grow">读取失败：' + esc(e.message || '') + '</span></div>';
      }
    };
    document.getElementById('invGo').onclick = async ()=>{
      const role = document.getElementById('invRole').value;
      const ttl = parseInt(document.getElementById('invTtl').value, 10);
      const go = document.getElementById('invGo');
      if(go.dataset.busy) return;
      go.dataset.busy = '1'; go.style.opacity = '.5';
      try{
        const r = await api('POST', '/api/books/' + cur.id + '/invites', {role, ttlHours: ttl});
        out.innerHTML =
          '<div class="form-lab" style="padding-top:4px;">邀请码（' + esc(r.invite.roleText) + '，' + fmtDateTime(r.invite.expiresAt) + ' 前有效）</div>' +
          '<div class="inv-code" id="invCode">' + esc(r.invite.code) + '</div>' +
          '<div class="btnrow"><div class="btn primary" id="invCopy">复制邀请码</div></div>';
        document.getElementById('invCopy').onclick = async ()=>{
          try{ await navigator.clipboard.writeText(r.invite.code); toast('已复制邀请码'); }
          catch(e){
            try{
              const el = document.getElementById('invCode');
              const rg = document.createRange(); rg.selectNodeContents(el);
              const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(rg);
              toast('已选中，请长按复制');
            }catch(e2){ toast('复制失败，请手动记下'); }
          }
        };
        loadList();
      }catch(e){ toast(e.message || '生成失败'); }
      finally{ delete go.dataset.busy; go.style.opacity = ''; }
    };
    loadList();
  });
}

function openMembersSheet(){
  const cur = currentBook();
  if(!cur) return;
  const html = '<div class="list" id="memList" style="margin:0 14px 12px;"></div>' +
    '<div class="hint" id="memHint" style="margin:0 14px 16px;"></div>';
  openUtil('成员 · ' + cur.name, html, ()=>{
    const listEl = document.getElementById('memList');
    const hintEl = document.getElementById('memHint');
    const isOwner = cur.role === 'owner';
    const draw = (members)=>{
      hintEl.textContent = isOwner
        ? '你是这本账的所有者：可以把成员改成「可编辑」或「只读」，也可以把成员移出这本账。'
        : '只有账本所有者能调整成员权限；你可以查看成员列表。';
      listEl.innerHTML = members.map(m => {
        const canManage = isOwner && m.role !== 'owner' && m.username !== (auth && auth.username);
        return '<div class="mem-row"><span class="nm">' + esc(m.username) + (m.username === (auth && auth.username) ? '（我）' : '') + '</span>' +
          '<span class="rl">' + roleText(m.role) + '</span>' +
          (canManage
            ? '<button type="button" class="btn mini" data-role="' + (m.role === 'editor' ? 'viewer' : 'editor') + '" data-uid="' + m.userId + '">' + (m.role === 'editor' ? '改为只读' : '改为可编辑') + '</button>' +
              '<button type="button" class="btn mini danger" data-kick="' + m.userId + '">移除</button>'
            : '') + '</div>';
      }).join('');
      listEl.querySelectorAll('[data-role]').forEach(btn => {
        btn.onclick = async ()=>{
          try{
            const r = await api('PATCH', '/api/books/' + cur.id + '/members/' + btn.dataset.uid, {role: btn.dataset.role});
            draw(r.members || []);
            await refreshBooks();
            toast('已改为' + roleText(btn.dataset.role));
          }catch(e){ toast(e.message || '修改失败'); }
        };
      });
      listEl.querySelectorAll('[data-kick]').forEach(btn => {
        btn.onclick = async ()=>{
          if(!confirm('把这个成员移出账本？对方将不能再看到这本账。')) return;
          try{
            const r = await api('DELETE', '/api/books/' + cur.id + '/members/' + btn.dataset.kick, undefined);
            draw(r.members || []);
            await refreshBooks();
            toast('已移除');
          }catch(e){ toast(e.message || '移除失败'); }
        };
      });
    };
    api('GET', '/api/books/' + cur.id + '/members')
      .then(r => draw(r.members || []))
      .catch(e => { listEl.innerHTML = '<div class="mem-row"><span class="nm">读取失败：' + esc(e.message || '') + '</span></div>'; });
  });
}
