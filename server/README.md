# 多用户版（`server/`）

同一套记账 App 的「带账号」版本：一台自己的服务器存数据，每个人一个账号，各自默认有一本只属于自己的「我的账本」；同一本账也可以用**邀请码**共享给别人一起记（可编辑 / 只读，事后还能改或移出成员）。

> 根目录的 `index.html` + `sw.js` + `manifest.json` 是原来的**单机版**，这次完全没改，照旧可以本地打开或部署到 GitHub Pages。多用户版是独立的 `server/` 目录。

## 目录结构

```
server/
├── app.py               后端：Python 3 标准库 + SQLite，零第三方依赖（约 940 行）
├── public/              多用户版前端（由 build 脚本生成，可直接部署）
│   ├── index.html       生成文件：不要手改；改根 index.html 或 build/ 后重跑脚本
│   ├── sw.js            离线缓存（跳过 /api/ 请求，网络优先）
│   ├── manifest.json
│   └── icon-180/192/512.png
├── build/
│   ├── build_multi.py   从根 index.html 生成 server/public/index.html（可复现）
│   ├── piece_a.js       多用户版数据层 / 账号 / 本地缓存 / save()
│   ├── piece_b.js       合并规则 / API / 同步 / 账本设置 / 邀请 / 成员
│   └── extra.css        多用户版新增样式（登录页、账本列表、弹层表单等）
├── deploy/
│   ├── install.sh       一键部署 / 升级（Ubuntu 24.04 / Debian 12，需 root）
│   ├── jizhang.service  systemd 服务（127.0.0.1:8787，权限收紧）
│   └── Caddyfile        Caddy 反代模板（自动 HTTPS）
└── tests/
    ├── test_api.py      后端接口测试（23 项，urllib + unittest）
    └── test_e2e.mjs     端到端测试（真实后端 8797 + 无头 Chrome，55+ 项）
```

## 本机运行与测试

在仓库根目录（`jizhang/`）执行：

```bash
# 启动服务（默认 127.0.0.1:8787，数据在 server/data/）
python3 server/app.py
# 浏览器打开 http://127.0.0.1:8787

# 后端接口测试（自动用临时数据库、随机端口）
python3 server/tests/test_api.py

# 端到端测试（真的起 Python 后端 + 无头 Chrome，跑完自动清理临时数据）
node server/tests/test_e2e.mjs

# 改了根 index.html 或 server/build/ 里的素材后，重新生成多用户版前端
python3 server/build/build_multi.py
```

`app.py` 常用参数：`--host`（默认 127.0.0.1）、`--port`（8787）、`--data-dir`（默认 `server/data`）、`--public`、`--no-rate-limit`（仅测试）、`--quiet`、`--no-trust-proxy`（直接暴露公网时才用）、`--backup-hours`（默认 6，0 关闭）。

## 账号、账本与权限

| 角色 | 看账 / 统计 | 记账 / 改账 / 改预算分类 | 生成邀请码 | 改成员权限 / 移除成员 | 改名 | 删除账本 |
|---|---|---|---|---|---|---|
| 所有者 `owner` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅（默认账本除外） |
| 可编辑 `editor` | ✅ | ✅ | ✅ | ❌ | ❌ | ❌ |
| 只读 `viewer` | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ |

- **注册完全开放**：用户名 2–20 位（字母/数字/下划线/中文），密码至少 6 位。注册成功自动创建一本 `is_default=1` 的「我的账本」，默认账本不能删除、不能退出，所有者不能被改权限或移除。
- **邀请码**：所有者或可编辑成员生成；类型 `editor` / `viewer`；有效期 1–720 小时（界面给 24 小时 / 7 天 / 30 天）；可随时撤销；同一个码可以被多人使用（用一次 `uses+1`），到期自动失效。
- **加入共享账本**：任何登录用户在设置页点「加入共享账本」粘贴邀请码；已经是成员则按现有角色提示。
- **退出 / 移除 / 降级**：成员可随时退出共享账本（自己切回默认账本）；所有者可把成员改成可编辑/只读或移出。权限变化后对方下次同步/刷新即生效（页面收到 403 会刷新列表并切回自己的账本）。
- **没有找回密码**：目前忘记密码只能重新注册账号，再用「导出备份 → 从备份恢复」把旧数据搬过来（登录页上已写明）。

## 同步与数据

- **本地优先**：`localStorage` 里两份：
  - `jz_auth_v1`：`{token, userId, username}`
  - `jz_books_v1`：`{books:[账本元信息+role], current:当前账本 id, cache:{[id]:{data, rev, dirty}}}`
- **写流程**：任何修改 → `save()` 写本地缓存并标 `dirty=true` → 900ms 防抖 → `doSyncBook`：先 `GET /api/books/<id>`，把远端数据按合并规则合并进本地，若 `dirty` 再 `PUT /api/books/<id>`（带 `rev` 乐观锁）。遇到 `409`（别人先推了一版）会重新 `GET` → 合并 → 再 `PUT`，最多 3 轮。成功后 `dirty=false`、`rev` 更新。
- **合并规则**与单机版 GitHub 云同步完全同一套（`mergeRemoteData`）：
  - 记录按 `id` 合并，`recTime = max(updatedAt, createdAt)` 大者胜，时间相同用 `recTieKey` 确定性比较；`normRecord` 校验字段，非法记录丢弃。
  - 删除墓碑 `deleted[id]` 与清空水位线 `clearedAt` 只增不减，时间早于它的记录不复活。
  - `settings` / `budget` / `categories` 按各自 `updatedAt` LWW，时间相同用 `startDayTieKey` / `budgetTieKey` / `categoriesTieKey`。
- **只读账本**：进入 viewer 账本时 `body.readonly-book` 隐藏 FAB 与可编辑设置区块；`openEntry / commitEntry / deleteEntry / openBudgetEditor / clearExcludedInCycle / doImport / entryExcludeBtn / save()` 都被 `requireEdit()` 拦住并提示「这个账本只有查看权限」。后端同样强制：viewer 调 `PUT` 一律 403。
- **离线**：断网时 `PUT` 失败只记录「同步失败：…」，本地缓存保留 `dirty`；`online` / 回到前台 / 手动「立即同步」时重试。未登录时不加载任何账本数据。
- **退出登录**：`clearLocalSession()` 清掉 token 和本地账本缓存（`jz_books_v1` 重置），服务器上会话失效。

## 后端接口速查（均返回 JSON；除注册/登录外都要 `Authorization: Bearer <token>`）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/register` | `{username, password}` → `{token, user}`，自动建默认账本 |
| POST | `/api/login` | `{username, password}` → `{token, user}` |
| POST | `/api/logout` | 删除当前会话 |
| GET | `/api/me` | `{user}` |
| GET | `/api/books` | `{books:[{id,name,role,ownerName,isDefault,rev,updatedAt,memberCount}]}` |
| POST | `/api/books` | `{name}` → `{book}` |
| GET | `/api/books/<id>` | `{book:{…含 rev}, data}`（非成员 403） |
| PUT | `/api/books/<id>` | `{rev, data}` → `{rev, updatedAt}`；`rev` 过期返回 **409** `{ok:false, conflict:true, rev, data, updatedAt}`；viewer 403；数据 >1MB 413 |
| PATCH | `/api/books/<id>` | `{name}`（仅所有者）→ `{book}` |
| DELETE | `/api/books/<id>` | 删除非默认账本（仅所有者） |
| POST | `/api/books/<id>/leave` | 非所有者退出账本 |
| GET | `/api/books/<id>/members` | `{members:[{userId,username,role}]}` |
| PATCH | `/api/books/<id>/members/<uid>` | `{role}` 仅所有者；不能改所有者 |
| DELETE | `/api/books/<id>/members/<uid>` | 移除成员（仅所有者，不能移所有者） |
| GET | `/api/books/<id>/invites` | 未过期邀请码列表（所有者/可编辑） |
| POST | `/api/books/<id>/invites` | `{role, ttlHours}` → `{invite:{code, role, roleText, expiresAt, uses}}` |
| DELETE | `/api/invites/<code>` | 撤销（创建者/所有者） |
| POST | `/api/invites/<code>/accept` | `{ok, book, joined, invitedRole}` |

错误统一为 `{ok:false, error:"中文提示"}` + 合适的 HTTP 状态码（400/401/403/404/409/413/429/500）。

## 安全设计

- 密码：PBKDF2-HMAC-SHA256，20 万轮，每用户 16 字节随机盐，比对用 `hmac.compare_digest`。
- 会话：随机 token（urlsafe），数据库只存其 SHA-256；90 天过期；退出即删；`/api/logout` 后旧 token 立即失效。
- 越权：非成员访问任何账本操作一律 403（不泄露账本是否存在）；viewer 的写操作在数据层 `_require_editor` 再拦一次。
- 限流：按 IP（信任 Caddy 传的 `X-Forwarded-For`）——注册 30 次/10 分钟、登录 60/10、建账本 60/10、生成邀请 60/10、接受邀请 40/10，超限 429。
- 前端：静态文件白名单（只认 `index.html / manifest.json / sw.js / icon-*.png`），HTML 带 CSP（禁内联脚本之外的第三方资源、`connect-src 'self'` 等）；请求体上限 2MB，账本数据上限 1MB。
- 自动备份：每 6 小时把 SQLite 热备份到 `<data-dir>/backups/jizhang-YYYYmmdd-HHMMSS.db`，保留最近 14 份。

## 部署到自己的服务器（等买好服务器再做）

> 以下步骤面向 Ubuntu 24.04（Debian 12 同理），1 核 1G 的轻量服务器就够。**部署脚本还没在真实 VPS 上跑过**（本机 macOS 没有 systemd / Caddy），第一次部署如果报错，把终端输出发给 AI 看。

1. **买服务器**：阿里云/腾讯云轻量应用服务器，系统选 Ubuntu 24.04；安全组/防火墙放行 `22`（SSH）、`80`、`443`。
2. **域名**：买一个域名（几十元/年），在域名控制台加一条 **A 记录**：主机记录 `jizhang`（或 `@`），记录值填服务器公网 IP。等几分钟生效。
3. **传代码**：`git clone` 仓库到服务器（或把 `jizhang/` 目录 `scp` 上去）。
4. **一键部署**（在仓库根目录）：
   ```bash
   sudo bash server/deploy/install.sh 你的域名
   ```
   脚本会：装 Python3 + Caddy → 建系统账号 `jizhang` → 拷程序到 `/opt/jizhang` → 注册并启动 `jizhang.service`（只监听 `127.0.0.1:8787`）→ 写入 `/etc/caddy/Caddyfile` → Caddy 自动申请 HTTPS 证书。看到「部署完成 ✅」后，浏览器打开 `https://你的域名`，注册账号即可开始用。
5. **装到手机**：iPhone 用 Safari 打开 `https://你的域名` → 分享 → 「添加到主屏幕」。**必须 HTTPS**，否则无法离线（Service Worker 只在 https 下注册）。
6. **检查**：`systemctl status jizhang`、`journalctl -u jizhang -n 50`、`journalctl -u caddy -n 50`。

### 备份、迁移、升级

- 自动备份在 `/var/lib/jizhang/backups/`（每 6 小时一份，保留 14 份）。手动备份：`sudo systemctl stop jizhang && sudo cp /var/lib/jizhang/jizhang.db ~/jizhang-$(date +%F).db && sudo systemctl start jizhang`。
- **迁移到新服务器**：把整个 `/var/lib/jizhang` 目录拷到新机器的同一位置，再按上面步骤跑 `install.sh`。
- **把单机版的旧账搬进来**：打开单机版旧网址 → 设置页「导出备份」得到一个 JSON 文件 → 用多用户版登录 → 在要放进的账本里点「从备份恢复」选择该文件（注意：会覆盖当前账本的数据）。
- **升级代码**：`git pull` 后重新执行 `sudo bash server/deploy/install.sh 你的域名`，数据目录不会被覆盖。
- **换域名**：重新执行 `install.sh 新域名` 即可（Caddy 配置会被重写；首次的原始 Caddyfile 备份在 `/etc/caddy/Caddyfile.jizhang-bak`）。

## 已知限制 / 后续可做

- 没有找回密码、改密码、改用户名、邮箱验证；注册完全开放（按用户要求）。
- 邀请码加入后不能自动过期移除成员；所有者为唯一管理员。
- 没有“只读分享链接”（必须注册登录后才能看）。
- 还没在真机 iPhone 上验证过（与单机版相同，只在 390×844 无头 Chrome 里测过）。
- 仓库根目录原来公开的 `ledger-*.json` 明细（单机版云同步的历史数据）和多用户版无关，以后可以另行清理。
