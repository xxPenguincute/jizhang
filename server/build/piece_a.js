let data = structuredClone(DEFAULT_DATA);

// 载入一份账本数据并补齐缺的字段（旧数据/旧备份缺字段也能正常显示）
function normData(d){
  if(!d || typeof d !== 'object' || Array.isArray(d)) return structuredClone(DEFAULT_DATA);
  if(!d.settings) d.settings = {startDay:1};
  if(typeof d.settings.startDay !== 'number') d.settings.startDay = 1;
  if(typeof d.settings.updatedAt !== 'number' || !isFinite(d.settings.updatedAt)) d.settings.updatedAt = 0;
  d.budget = normBudget(d.budget);
  if(!d.categories) d.categories = structuredClone(DEFAULT_DATA.categories);
  if(!Array.isArray(d.categories.expense)) d.categories.expense = structuredClone(DEFAULT_DATA.categories.expense);
  if(!Array.isArray(d.categories.income)) d.categories.income = structuredClone(DEFAULT_DATA.categories.income);
  if(typeof d.categories.updatedAt !== 'number' || !isFinite(d.categories.updatedAt)) d.categories.updatedAt = 0;
  if(!Array.isArray(d.records)) d.records = [];
  if(!d.deleted || typeof d.deleted !== 'object' || Array.isArray(d.deleted)) d.deleted = {};
  if(typeof d.clearedAt !== 'number' || !isFinite(d.clearedAt)) d.clearedAt = 0;
  return d;
}

/* ============ 多用户：本地缓存 / 账号状态 ============ */
// 数据存在服务器上（按账号和账本隔离），本机 localStorage 只留一份离线缓存：
//   jz_auth_v1  = {token, userId, username}
//   jz_books_v1 = {books:[...云端账本列表], current:当前账本id, cache:{[id]:{data, rev, dirty}}}
// dirty=true 表示本地有还没推上去的修改，联网后自动 PUT 到服务器。
const AUTH_KEY = 'jz_auth_v1';
const STORE_KEY = 'jz_books_v1';
const AUTO_SYNC_DEBOUNCE_MS = 900;

let saveTimer = null;
// silent=true：只写本地缓存、不标脏、不触发上传（合并服务器数据时用）
function save(silent){
  if(!currentBookId) return;
  const b = currentBook();
  if(b && b.role === 'viewer'){ toast('这个账本只有查看权限'); return; }
  const c = cacheOf(currentBookId);
  c.data = data;
  if(!silent) c.dirty = true;
  persistStore();
  if(!silent) scheduleSync();
}

let auth = loadAuth();                 // {token, userId, username} | null
function loadAuth(){
  try{
    const a = JSON.parse(localStorage.getItem(AUTH_KEY) || 'null');
    return (a && typeof a === 'object' && a.token) ? a : null;
  }catch(e){ return null; }
}
function saveAuth(){
  try{
    if(auth) localStorage.setItem(AUTH_KEY, JSON.stringify(auth));
    else localStorage.removeItem(AUTH_KEY);
  }catch(e){}
}

function loadStore(){
  try{
    const s = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
    if(s && typeof s === 'object'){
      return {
        books: Array.isArray(s.books) ? s.books : [],
        current: (typeof s.current === 'number') ? s.current : null,
        cache: (s.cache && typeof s.cache === 'object' && !Array.isArray(s.cache)) ? s.cache : {}
      };
    }
  }catch(e){}
  return {books: [], current: null, cache: {}};
}
let store = loadStore();
let currentBookId = store.current;
function persistStore(){
  try{ localStorage.setItem(STORE_KEY, JSON.stringify(store)); }
  catch(e){ console.error('保存本地缓存失败', e); }
}
function cacheOf(bookId){
  const k = String(bookId);
  let c = store.cache[k];
  if(!c || typeof c !== 'object') c = store.cache[k] = {data: null, rev: 0, dirty: false};
  return c;
}
function currentBook(){ return store.books.find(b => b.id === currentBookId) || null; }
function isViewer(){ const b = currentBook(); return !!b && b.role === 'viewer'; }
// 只读账本统一拦截：任何会改数据的操作前先问一句
function requireEdit(){
  if(auth && isViewer()){ toast('这个账本只有查看权限'); return false; }
  return true;
}
function roleText(role){
  return role === 'owner' ? '所有者' : role === 'editor' ? '可编辑' : role === 'viewer' ? '只读' : '';
}
function fmtClock(ts){ const d = new Date(ts); return pad(d.getHours()) + ':' + pad(d.getMinutes()); }
function fmtDateTime(ts){
  const d = new Date(ts);
  return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + fmtClock(ts);
}
