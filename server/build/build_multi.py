#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""从根目录 index.html 生成「多用户版」前端 server/public/index.html。

根目录的单机版保持原样、继续可直接用/部署到 GitHub Pages；
多用户版的差异全部写在同目录的 piece_a.js（数据层/账号/缓存）、
piece_b.js（合并规则/API/同步/账本设置/邀请/成员）和 extra.css 里。

用法（任意目录）：
    python3 server/build/build_multi.py

改完根目录 index.html 或 server/public/ 相关的样式/逻辑后都要重跑一次；
脚本会在每次替换时断言原文存在且唯一（根 index.html 改了结构会直接报错），
最后打印残留检查（多用户版里不应该再出现 GitHub 云同步 / 代记清单的代码）。
"""
import os

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))      # jizhang/
SRC = os.path.join(ROOT, 'index.html')
DST = os.path.join(ROOT, 'server', 'public', 'index.html')
HERE_BUILD = HERE


def read(p):
    with open(p, encoding='utf-8') as f:
        return f.read()


def rep(src, old, new, count=1):
    n = src.count(old)
    assert n == count, 'expected %d got %d for: %r' % (count, n, old[:80])
    return src.replace(old, new)


src = read(SRC)

# ---------------- CSS ----------------
src = rep(src, '</style>\n</head>', read(os.path.join(HERE_BUILD, 'extra.css')).rstrip() + '\n</style>\n</head>')

# ---------------- HTML：登录/注册浮层 ----------------
gate = """<!-- 登录 / 注册（未登录时显示，登录后隐藏） -->
<div id="authGate">
  <div class="auth-card">
    <div class="auth-logo"><img src="icon-180.png" alt=""></div>
    <div class="auth-title">记账</div>
    <div class="auth-sub">登录后账本跟着账号走，换设备也在</div>
    <div class="auth-tabs">
      <button type="button" data-mode="login" class="active">登录</button>
      <button type="button" data-mode="register">注册</button>
    </div>
    <input id="authUser" type="text" placeholder="用户名（2–20 位）" maxlength="20" autocomplete="username" autocapitalize="off" autocorrect="off" spellcheck="false">
    <input id="authPass" type="password" placeholder="密码（至少 6 位）" maxlength="64" autocomplete="current-password">
    <div class="auth-err" id="authErr"></div>
    <button type="button" class="auth-go" id="authGo">登录</button>
    <div class="auth-hint">新用户点上面「注册」就会自动创建账号和一本只属于你的「我的账本」。<br>忘记密码暂时只能重新注册一个账号，再把旧数据用「导出备份 / 从备份恢复」搬过来。</div>
  </div>
</div>

<div id="app">"""
src = rep(src, '<div id="app">', gate)

# ---------------- HTML：设置页重排 ----------------
src = rep(src,
    '    <section class="view" id="view-settings">\n      <div class="sechead">记账周期</div>',
    '    <section class="view" id="view-settings">\n      <div id="settingsAccount"></div>\n      <div id="settingsEditable">\n      <div class="sechead">记账周期</div>')

src = rep(src,
    '      <div class="hint">删除分类不会删掉已经记过的账，那些记录会保留原来的分类名。</div>\n\n'
    '      <div class="sechead">云同步（GitHub）</div>\n'
    '      <div class="list" id="cloudBox"></div>\n\n'
    '      <div class="sechead">数据备份</div>',
    '      <div class="hint">删除分类不会删掉已经记过的账，那些记录会保留原来的分类名。</div>\n      </div>\n\n'
    '      <div class="sechead">数据备份</div>')

src = rep(src,
    '      <div class="hint">默认情况下数据只存在这台手机里，不会上传。打开 App 时只会从本网站读取一份公开的「代记清单」；如果开启了上面的云同步，这台设备记的账和改的设置才会写进你自己的 GitHub 仓库（公开可读）。建议每个月导出一次备份，存到微信收藏或邮箱——万一换手机或清了浏览器数据，账还能找回来。</div>\n\n'
    '      <div class="sechead">其他</div>\n'
    '      <div class="list">\n'
    '        <div class="item plain"><div class="ik">已记录</div><div class="iv" id="statCount">0 笔</div></div>\n'
    '        <div class="item danger" id="btnClear"><div class="ik">清空全部数据</div><div class="chev">›</div></div>\n'
    '      </div>\n'
    '      <div class="hint" style="text-align:center;padding-top:20px;">记账 · 数据默认存在本机</div>\n'
    '    </section>',
    '      <div class="hint">数据保存在服务器上（按账号和账本隔离），这台设备的浏览器里也留了一份离线缓存：没网也能看账、记账，联网后自动同步。建议偶尔导出一份备份文件——万一忘记账号或以后要换服务器，账还能找回来。</div>\n\n'
    '      <div id="settingsEditable2">\n'
    '      <div class="sechead">其他</div>\n'
    '      <div class="list">\n'
    '        <div class="item plain"><div class="ik">已记录</div><div class="iv" id="statCount">0 笔</div></div>\n'
    '        <div class="item danger" id="btnClear"><div class="ik">清空全部数据</div><div class="chev">›</div></div>\n'
    '      </div>\n'
    '      </div>\n'
    '      <div class="hint" style="text-align:center;padding-top:20px;">记账 · 多用户版（数据存在你的账号里，本机有离线缓存）</div>\n'
    '    </section>')

# ---------------- JS：数据层 ----------------
src = rep(src, "const KEY = 'jz_data_v1';\n\n", '')

nb_start = src.index('function normBudget(b){')
nb_end = src.index('function load(){', nb_start)
norm_budget = src[nb_start:nb_end]

a_start = src.index('let data = load();')
a_end = src.index('/* ============ 代记清单（inbox.json） ============ */')
piece_a = read(os.path.join(HERE_BUILD, 'piece_a.js')).rstrip() + '\n\n'
src = src[:a_start] + piece_a + norm_budget + src[a_end:]

# 用 piece_b 替换「代记清单 + GitHub 云同步」整段（直到 日期/周期）
b_start = src.index('/* ============ 代记清单（inbox.json） ============ */')
b_end = src.index('/* ============ 日期 / 周期 ============ */')
piece_b = read(os.path.join(HERE_BUILD, 'piece_b.js')).rstrip() + '\n\n'
src = src[:b_start] + piece_b + src[b_end:]

# renderSettings 里调用换成新的账本区块
src = rep(src, '  renderCloudSync();\n}', '  renderBookSettings();\n}')

# ---------------- JS：只读账本守卫 ----------------
src = rep(src, "function openEntry(id){\n  const sheet = document.getElementById('entrySheet');",
               "function openEntry(id){\n  if(!requireEdit()) return;\n  const sheet = document.getElementById('entrySheet');")
src = rep(src, "function deleteEntry(){\n  if(!entry || !entry.id) return;",
               "function deleteEntry(){\n  if(!requireEdit()) return;\n  if(!entry || !entry.id) return;")
src = rep(src, "function commitEntry(){\n  // 提交前以输入框当前内容为准",
               "function commitEntry(){\n  if(!requireEdit()) return;\n  // 提交前以输入框当前内容为准")
src = rep(src, "function openBudgetEditor(){\n", "function openBudgetEditor(){\n  if(!requireEdit()) return;\n")
src = rep(src, "function clearExcludedInCycle(){\n", "function clearExcludedInCycle(){\n  if(!requireEdit()) return;\n")
src = rep(src, "function doImport(){\n  const html =", "function doImport(){\n  if(!requireEdit()) return;\n  const html =")
src = rep(src, "document.getElementById('entryExcludeBtn').onclick = ()=>{\n  if(!entry || !entry.id) return;",
               "document.getElementById('entryExcludeBtn').onclick = ()=>{\n  if(!requireEdit()) return;\n  if(!entry || !entry.id) return;")

# ---------------- JS：备份恢复文案 ----------------
src = rep(src, '<b style="color:var(--danger)">恢复会覆盖掉现在手机里的全部记录</b>', '<b style="color:var(--danger)">恢复会覆盖掉当前账本里的全部记录</b>')
src = rep(src, "if(!confirm('确认用这份备份覆盖当前数据？\\n备份里有 '", "if(!confirm('确认用这份备份覆盖当前账本的数据？\\n备份里有 '")

# ---------------- JS：启动 ----------------
boot_start = src.index('/* ============ 启动 ============ */')
boot_end = src.index('</script>\n</body>')
boot = """/* ============ 启动 ============ */
if(navigator.storage && navigator.storage.persist){
  navigator.storage.persist().catch(()=>{});
}
if('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')){
  navigator.serviceWorker.register('sw.js').catch(()=>{});
}
document.querySelectorAll('nav button .ic').forEach(el=>{ el.innerHTML = pxIcon(el.textContent.trim()); });
bindAuthUI();
renderAll();
renderSettings();
renderBookSettings();
(async ()=>{
  if(!auth){ showAuthGate(''); return; }
  try{
    const me = await api('GET', '/api/me');
    auth.username = me.user.username;
    auth.userId = me.user.id;
    saveAuth();
    await enterApp();
  }catch(e){
    if(e && e.status === 401) return;    // api() 里已经退出并显示登录页
    await enterApp();                    // 断网：有缓存就先用缓存进
  }
})();
document.addEventListener('visibilitychange', ()=>{
  if(document.visibilityState !== 'visible') return;
  if(!auth || !currentBookId || syncBusy > 0) return;
  queueSync(currentBookId, false);
  refreshBooks().catch(()=>{});
});
window.addEventListener('online', ()=>{
  if(auth && currentBookId && syncBusy === 0) queueSync(currentBookId, false);
});
"""
src = src[:boot_start] + boot + src[boot_end:]

os.makedirs(os.path.dirname(DST), exist_ok=True)
with open(DST, 'w', encoding='utf-8') as f:
    f.write(src)
print('written', DST, len(src), 'bytes', src.count('\n') + 1, 'lines')

# 残留检查
bad_found = False
for bad in ('renderCloudSync', 'syncInbox', 'requestCloudSync', 'cloudBox', 'CLOUD.', 'SYNC_KEY', 'ownLedgerName', 'b64enc'):
    if bad in src:
        bad_found = True
        print('WARNING leftover:', bad, src.count(bad))
if not bad_found:
    print('clean: no leftover single-user cloud / inbox code')
