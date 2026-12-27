# 记账 App — 项目手册

写给接手这个项目的 agent。动手改代码之前请完整读一遍，尤其是「红线」和「周期逻辑」两节。

## 1. 这是什么

一个给**单个用户（iPhone）自己手动记账**的网页 App（PWA）。用 Safari 打开网址后「添加到主屏幕」，图标和使用体验接近原生 app。

**用户是非技术人员。** 任何需要他操作的步骤，都要写成「点哪里 → 看到什么 → 再点哪里」的图文步骤，不要假设他知道什么是服务器、端口、缓存、控制台。所有交流用中文。

### 已明确敲定的需求边界

| 要 | 不要 |
|---|---|
| 手动记一笔（金额/分类/日期/备注） | ❌ 自动连接微信、支付宝、银行卡 |
| 自定义记账周期起始日 | ❌ 导入微信/支付宝账单文件 |
| 支出/收入分类可增删 | ❌ 多账户与余额管理 |
| 分类占比 + 周期趋势统计 | ❌ 多套预算 / 按分类分项预算 |
| 每周期支出预算 + 超支提示（房租不计入，可开关） | ❌ 多人共享、云端账号体系 |
| 导出备份 / 恢复 / 导出 CSV | |

**关于「自动连接账单」**：用户问过两次，已经明确答复**做不到**——微信/支付宝不对第三方开放读取个人账单的接口；读短信的路子 iOS 不允许；代登录抓取违规且危险。后来用户主动说「不需要导入功能」。**如果用户再提，先重述这个结论，不要直接动手去试。**

## 2. 文件结构

```
记账app/
├── index.html      ← 整个 App。HTML + CSS + JS 全在这一个文件里
├── manifest.json   ← PWA 配置（图标、名称、独立窗口模式）
├── sw.js           ← Service Worker，离线缓存
├── inbox.json      ← 代记清单：AI 代记的新记录放这里，App 打开时合并进本机
├── ledger-<设备id>.json ← 云同步（可选）：每台设备各写各的整机快照，App 打开时按 id 合并
├── icon-180.png    ← iOS 主屏幕图标（像素风草地 + 绿皮账本 + 金 ¥ + 红书签；必须不透明、不自带圆角，iOS 自己切）
├── icon-192.png
├── icon-512.png
├── tests/
│   ├── test-cycle.js   ← 周期逻辑单元测试（node 直接跑）
│   ├── test-inbox.mjs  ← 同上（Node + 本机 Chrome headless，零依赖）
│   ├── test-exclude.mjs ← 「备注作主标题 + 排除某笔看其余」端到端测试
│   ├── test-budget.mjs  ← 「每周期预算（房租不计入）」端到端测试
│   ├── test-amount.mjs  ← 「金额输入：页面数字键盘 + 设备键盘」端到端测试
│   ├── test-stats-notes.mjs ← 「统计：每日柱状图 + 分类明细弹层 + 常用备注标签」端到端测试
│   ├── test-cloud.mjs   ← 「云同步（GitHub 直写）」端到端测试（假 GitHub API）
│   └── screenshot.py   ← Playwright 端到端测试 + 截图
├── server/          ← 多用户版（独立目录，不影响根目录单机版；见 5.7 节）
│   ├── app.py       ← 后端：Python 3 标准库 + SQLite，零第三方依赖
│   ├── public/      ← 多用户版前端（index.html 由 build 生成，别手改）
│   ├── build/       ← build_multi.py + piece_a.js + piece_b.js + extra.css
│   ├── deploy/      ← install.sh / jizhang.service / Caddyfile（一键部署）
│   ├── tests/       ← test_api.py（接口）+ test_e2e.mjs（无头 Chrome 端到端）
│   └── README.md    ← 多用户版说明（运行/接口/部署/备份）
└── CLAUDE.md / README.md
```

## 3. 红线（改之前先看这里）

1. **不引入任何框架、构建工具、npm 依赖。** 保持「一个 html 文件双击就能跑」。这是刻意的选择：用户不懂也不想装 Node/构建环境，上阿里云只要传静态文件。要加功能就在 `index.html` 里加。
2. **数据默认只存本地。** 全部存在 `localStorage`，默认没有任何上传。这是对用户的承诺，写在设置页上了。**允许的两个请求**：① `syncInbox()` 读取同源静态文件 `./inbox.json`（「GitHub 免费版代记」）；② 云同步（GitHub）：**没填 token 时**打开/操作也只匿名 GET 公开仓库的 `ledger-*.json`（只读合并，2026-12-20 加，解决「新设备打开只看到 inbox 代记、看不到别的设备记录和收入」）；填了细粒度 token 后才会 PUT 写仓库里自己的 `ledger-<设备id>.json`（用户 2026-12-19 明确同意的 A 方案，明细会写进公开仓库、token 存本机浏览器，已告知）。除此之外不要加埋点、CDN 引用、外部字体、统计脚本、第三方或自建后端请求——引了 CDN 就等于把访问记录送出去了。
3. **不硬编码可配置参数。** 周期起始日、分类、金额上限这类东西如果要改默认值或加限制，先问用户他的真实使用情况。这是用户全局 CLAUDE.md 里的规矩。
4. **`git commit` / `git push` 必须用户明确开口才能做。** 改完文件就停下，把改动讲给他听。这条是铁律，「看起来做完了」不是授权。
5. **改动 `localStorage` 数据结构必须写迁移。** 见第 5 节。用户的账就这一份，弄丢了找不回来。

## 3.5 视觉主题（星露谷风，2026-12-19 用户指定）

界面是「星露谷 / 像素农场」配色（**v3，2026-12-19 晚用户反馈后的最终版**）：草地像素点阵底、羊皮纸面板（圆角 + 柔和阴影、**没有任何棕色描边/木牌/木纹**）、绿色强调按钮、像素条纹进度条、浅色圆角键帽键盘、金色圆形悬浮加号（`.fab`）。

**用户明确否掉过的，别改回去**：
- 顶栏 / 底栏木牌 → 现在是纯 `--surface` 底、无边框（2026-12-19 说「不要这个」）
- 卡片 / 列表 / 按钮 / 弹层标题栏的棕色描边、木纹、左侧金条 → 全去掉（说「不要边框的棕色线」）；弹层标题栏也是简洁羊皮纸底 + 1px `--sep` 浅分隔线
- 绿色方块木框 FAB → 现在是 54px 金色圆形按钮 + 深棕「+」（说「加号不好看」）

- **纯 CSS 实现**，没有图片、外链字体或任何新请求；不要为了效果引 CDN 字体 / 图标。
- 颜色全部走 `index.html` 顶部的 CSS 变量（`:root` 浅色 / `@media (prefers-color-scheme: dark)` 与 `:root[data-theme="dark"]` 深色，**三处要同步改**）：`--bg`/`--bg-dot` 草地、`--surface`/`--surface-2` 羊皮纸与凹槽、`--sep` 淡分隔线、`--go-bg`/`--go-ink` 主按钮与选中态、`--accent` 文字强调、`--key-bg`/`--key-active` 键盘、`--switch-off` 开关底、`--card-shadow` 卡片柔和投影、`--series-1`/`--series-1-soft` 图表、`--expense`/`--income` 金额、`--hint-bg` 提示块底。
- 风格规则：圆角 10–16px、**不用 `border` 描边**（只在输入区/标题下用 1.5px dashed `--sep` 淡分隔线）、阴影柔和（不要硬偏移黑边）、强调用绿色 `--go-bg`、超支 / 危险用 `--expense`；直接叠在草地上的文字（`.dayhead` / `.sechead` / `.empty`）用奶油白 `#fffbe8` + 柔和文字阴影。
- `manifest.json` 的 `background_color`（草地绿 `#6fa64a`）与 `theme_color`（木色 `#8a5a2b`）跟随主题；主屏幕图标 `icon-*.png` 已是像素风（2026-12-19 晚二版）：48×48 网格的草地 + 绿色硬皮账本（书脊/书页/金色 ¥ 带深棕描边/红色书签带）+ 小白花和草簇，iOS/Android 通用，满幅铺底方便 maskable 裁切；用离线 Python 脚本按目标尺寸整数映射生成（仓库里不放脚本、无构建步骤），换图标直接覆盖同名 PNG，并把 `sw.js` 的 `CACHE` 加一版。
- **界面内图标也是像素格**（2026-12-19 晚）：分类 / 底部导航 / 空状态的 emoji 用 `PX_ICONS`（12×12 字符网格，键为去掉 `\uFE0F` 的 emoji）+ `PX_COLORS` 生成内联 SVG，`pxIcon(e)` 输出（未收录的 emoji 原样回退显示，用户在「添加分类」里自己填的新 emoji 不会坏）。**data 里分类仍存 emoji 不改结构**；新增渲染点用 `pxIcon(emojiOf(...))` / `pxIcon(c.e)`，不要直接拼 `esc(e)`。SVG 带 `shape-rendering="crispEdges"`、不引图片/外部请求；`.sechead::before` 的像素小星用 CSS 内联 data-URI SVG（唯一一处内联背景图）。
- 改 UI 后按第 6 节跑测试并看 `/tmp/jz-build/` 的截图（浅色 + 深色都看）。
- **记账面板的金额是真实 `<input id="amountInput">`**（2026-12-25 加，用户要「页面数字键盘和设备自带键盘都能输入」）：`type=text inputmode=decimal enterkeyhint=done placeholder=0`，样式是 `.amountline .num`（透明无边框、右对齐 44px 粗体）；原来那个只读的 `#amountDisp` + `.caret` 已删掉。**不要改回只读 span**。
  - 状态只有一份 `entry.amountStr`，统一由 `setAmount(s)` 写回输入框；页面键盘走 `keyPress(k)` → `setAmount`，设备键盘走 `input` 事件 → `sanitizeAmount()`（只留数字和第一个小数点、最多两位小数、整数最多 9 位、去前导 0、全角数字/句号也认、单独 `.` 补成 `0.`）→ 写回 `entry.amountStr` 并回写输入框。`commitEntry()` 开头会再按输入框当前值 `sanitizeAmount` 一次以输入框为准。
  - 点 `.amountline` 任意位置都会聚焦输入框（调起设备键盘）；输入框里 Enter 提交、Esc 关闭面板；点面板里其它地方会让输入框失焦。
  - **设备键盘避让**：启动时用 `visualViewport` 算被键盘占掉的高度写入 `--kb`，`.sheet` 用 `bottom:var(--kb,0px)` 与 `max-height:calc(94% - var(--kb,0px))` 把面板抬到键盘上方，并在 `body.kb-open` 时隐藏页面 `#keypad`（iOS Safari 的 fixed 元素不会自己避让键盘；Android Chrome 自己缩视口时 `--kb` 为 0、页面键盘仍显示）。

## 4. 核心逻辑：记账周期（最容易出错的地方）

这是这个 App 的灵魂功能，也是唯一有单元测试的部分。

**概念**：用户可以设定「每月几号开启新周期」。默认 1 号（= 自然月）。如果设成 10 号，那么 **12月10日 ~ 次年1月9日** 算一个周期，用来匹配发薪日或信用卡账单日。

**三个关键函数**（都在 `index.html` 的 `日期 / 周期` 段落）：

| 函数 | 作用 |
|---|---|
| `clampDay(y, m, day)` | 处理短月。起始日设 31 号时，2 月自动用 28/29 号 |
| `makeCycle(y, m, startDay)` | 由「起始年月」造出一个周期对象，含 `startStr`/`endStr`/`title` |
| `cycleIndexOf(date, startDay)` | 反查某个日期属于哪个周期，返回规范化的 `{y, m}` |

**三条必须守住的不变量**（测试里都覆盖了）：

- 区间是**左闭右开** `[startStr, endStr)`。`endStr` 是下个周期的第一天，不属于本周期。筛选记录一律用 `r.date >= startStr && r.date < endStr`。
- 相邻周期**首尾相接**：上一周期的 `endStr` 必须严格等于下一周期的 `startStr`。既不能有缝（某天不属于任何周期），也不能重叠（某天被算两次）。
- `cycleIndexOf` 返回的 `m` 必须规范化在 0–11。跨年时内部会算出 `m = -1`，**必须**走 `y += Math.floor(m/12); m = ((m%12)+12)%12;` 修正。（这里踩过坑：不规范化时数值上碰巧还对，但返回 `{y:2027, m:-1}` 这种值，谁拿去当数组下标就炸。）

**改动周期逻辑后，务必跑测试：**

```bash
node tests/test-cycle.js
```

覆盖了 5 种起始日 × 730 天逐日归属、短月回退、闰年、跨年、边界日。全绿才算过。

## 5. 数据结构与迁移

`localStorage` 的键是 **`jz_data_v1`**，值是这样一个 JSON：

```js
{
  version: 1,
  settings: { startDay: 1, updatedAt: 0 },   // 周期起始日 1-31；updatedAt 云同步用：谁改得更晚取谁，旧数据缺省按 0
  budget: {                           // 每周期支出预算（可选字段，旧数据/旧备份缺省时按未设置处理）
    amount: 3000,                     // 0 或缺失 = 未设置；正数，两位小数
    excludeRent: true,                // true = 房租不计入预算（默认）；false = 房租也计入
    updatedAt: 0                      // 云同步用，旧数据缺省按 0
  },
  categories: {
    expense: [{ n: '餐饮', e: '🍚' }],  // n=名字, e=emoji 图标
    income:  [{ n: '工资', e: '💰' }],
    updatedAt: 0                      // 云同步用
  },
  records: [{
    id: 'lx8k2m3a9f',      // uid() 生成
    type: 'expense',        // 'expense' | 'income'
    amount: 38.5,           // 正数，两位小数
    category: '餐饮',        // 存的是分类名字符串，不是 id
    date: '2026-12-18',     // YYYY-MM-DD，本地时区
    note: '公司楼下牛肉面',
    createdAt: 1766000000000,
    updatedAt: 1766000000000, // 可选：云同步冲突判断用（缺省按 0；recTime() 取 max(updatedAt, createdAt)）
    exclude: true           // 可选：true = 用户手动「排除统计」，不计入支出/收入合计/占比/趋势（但账本顶部「结余」仍按全部记录算）；没有该字段即正常计入
  }],
  deleted: { 'lx8k2m3a9f': 1766000000000 },  // 可选：删除墓碑 {记录id: 删除时间ms}，云同步用
  clearedAt: 0                               // 可选：「清空全部数据」时间戳，云同步合并时早于它的记录不再回来
}
```

几个设计上的取舍，别无意中改掉：

- **`category` 存名字而非 id**，所以用户删掉某个分类后，历史记录仍显示原分类名（`emojiOf()` 找不到时回落到 📦）。这是刻意的——删分类不该改写历史账目。
- **`date` 是本地时区字符串**，比较用字符串比较。**不要改成 `Date` 对象或 ISO 时间戳**，会引入时区 bug（用户在 +8 区，UTC 解析会把日期整体偏一天）。
- **`load()` 里有大量字段兜底**。旧备份文件恢复进来时靠它不崩。加字段时同步补兜底。
- **`exclude` 是可选布尔标记**（2026-12-19 加）：纯附加字段，旧数据/旧备份没有它照样能读（视为未排除），所以没有升 KEY、不需要迁移。所有做金额合计 / 分类占比 / 趋势统计的地方都要先 `if(r.exclude) continue` 或 `.filter(r => !r.exclude && …)`；**唯一例外是账本顶部「结余」**（用户 2026-12-20 明确：结余要算上所有，包括已排除的；所以 `renderLedger()` 里 `sumExpense`/`sumIncome` 仍跳过 exclude，但 `sumBalance` 用全部记录的 `allInc - allExp`）。列表里仍要显示该记录（变淡划掉 + 标注「已排除」）。用户在记录编辑面板里点按钮切换，`renderExcludeBars()` 负责账本页/统计页顶部的提示条与「恢复全部」。
- **列表主标题**：有 `note` 用 `note` 当主标题、`category` 退到第二行；没有 `note` 直接用 `category` 当主标题（`renderLedger`）。
- **预算**（2026-12-19 加）：`budget` 是纯附加可选字段，`normBudget()` 在 `load()` 和 `doImport()` 里统一兜底（旧数据没有它也能读，视为未设置），所以没升 KEY、不需要迁移。预算按**周期**计算、每个周期通用；只统计 `type==='expense'` 且未 `exclude` 的记录。房租判定在 `isRentRecord()`：分类是「居住」**或**备注含「房租」「租金」——这是和用户确认过的口径，别悄悄放宽/收紧。**折算口径（用户 2026-12-19 明确指定）**：`(不含房租的实际支出 ÷ 已过天数) × 本周期总天数`，四舍五入到分，得到「折算整月」金额后再与预算比较；已过天数含今天、封顶为周期总天数（看历史周期时等于实际支出）。`budgetOf(cycle)` 算出实际/折算/剩余/百分比/超支，`renderBudget()` 画账本顶部（未过完周期显示「折算整月」「预计超支」，过完显示「已用」「已超支」，底部显示「实际已花 · 已过 x/y 天」），超支时进度条变红封顶。`openBudgetEditor()` 是设置弹层（金额 + 房租开关 + 清除预算）。设置页的开关/入口在 `renderSettings()` 里同步。

**要改结构时**：把 `KEY` 升到 `jz_data_v2`，并在 `load()` 里写「读到 v1 就转换成 v2」的迁移逻辑，不要直接改 v1 的含义。用户手里还有导出的旧备份文件，`doImport()` 也得能吃下旧格式。

## 5.5 代记清单（inbox.json）

用户会直接跟 AI 说「今天午饭 38 牛肉面」，AI 把记录写进仓库根的 `inbox.json`，用户手机打开 App 时自动合并进本机。**单向投递，不做双向同步**（手机上的记录永不上传）。

```json
{
  "version": 1,
  "updatedAt": "2026-12-19T00:30:00+08:00",
  "records": [{
    "id": "ai-20261219-001",     // 必须以 ai- 开头，全局唯一，不可复用/改写
    "type": "expense",            // 'expense' | 'income'
    "amount": 38.5,               // 数字，正数，最多两位小数
    "category": "餐饮",           // 必须是用户现有分类名，写错不会报错但图标会变 📦
    "date": "2026-12-19",         // YYYY-MM-DD，用户本地日期
    "note": "牛肉面",
    "createdAt": 1766097000000
  }]
}
```

- **只增不改**：往 `records` 里追加新记录，不要修改或删除已有的。手机端按 `id` 去重（已存在就跳过），所以重复推送同一份清单是安全的。想撤回记错的一笔：把它的 id 从 `inbox.json` 删掉没用（手机已经合并了），只能让用户在 App 里手动删。
- 手机端校验：`id`(1-64 字符)、`type`、`amount`(有限正数)、`category`(1-20 字符)、`date`(严格的 `YYYY-MM-DD`) 任一不合格整条丢弃；`note` 截断到 200 字；`createdAt` 缺失用当前时间。
- 写完后记得 `git push`（Pages 更新后手机打开 App 才拿得到）。`inbox.json` 在公开仓库里，用户已知情同意。
- 改合并逻辑后跑 `python3 tests/test-inbox.mjs`（实际用 `node tests/test-inbox.mjs`）。

## 5.6 云同步（GitHub 直写，可选 — 用户 2026-12-19 选定的 A 方案）

用户要「手机/电脑上自己记的账和改的设置也能同步、各端互见」。方案：**每台设备只写自己的清单文件** `ledger-<设备id>.json`（放在仓库根），打开或改完时把所有 `ledger-*.json` 合并进来。`inbox.json` 仍只由 AI 写；各设备写的清单自己独占，不会互相覆盖。

- **token**：用户自己去 GitHub 生成 Fine-grained PAT（只选 `xxPenguincute/jizhang`、`Contents: Read and write`、设到期），在设置页「云同步（GitHub）」里粘贴。**token 只存在该浏览器的 `localStorage` 键 `jz_sync_v1`**，不写进 `jz_data_v1`、不回显、不进仓库。保存前先 `GET /repos/xxPenguincute/jizhang` 校验 `permissions.push`。
- **`jz_sync_v1`**：`{token, deviceId（6位小写hex，随机生成，校验 /^[a-z0-9]{4,12}$/）, deviceName（UA 判断：手机/电脑）, lastSyncAt, ownSha（自己清单的最新 blob sha，用来省一次 GET、也用来发现 409 冲突）, seen:{文件名: sha}（已拉取过的别人清单 sha，避免重复下载）, mergeVer（合并规则版本，见下）}`。
- **清单格式**：`{version:1, deviceId, deviceName, updatedAt, data:{ version, settings, budget, categories, records, deleted, clearedAt }}`。`buildCloudSnapshot()` 生成。
- **写入**：`cloudPush()` 用 GitHub Contents API：无 `ownSha` 先 GET 拿 sha（404 表示第一次）；PUT `{message, content(base64, UTF-8 安全: b64enc/b64dec), branch:'main', sha?}`；遇到 409/404/422 清掉 `ownSha` 重试，最多 3 次。**只有 `sync.token` 非空时才调 `cloudPush()`**；`ghRequest` 只在有 token 时才带 `Authorization` 头（没 token 时是匿名请求，不能带空的 `Bearer `）。
- **读取**：`cloudPull()` GET `contents/?ref=main` 列目录 → 过滤 `/^ledger-[a-z0-9]+\.json$/` 且不是自己的、sha 未变则跳过 → GET 文件 → `b64dec` → JSON.parse → `mergeCloudSnapshot()`。任何单文件损坏只跳过那一个。
- **合并规则（`mergeCloudSnapshot`，都在本机 data 上原地合并）**：
  - 记录按 `id`：本地没有→加入；两边都有→`recTime()`（`max(updatedAt, createdAt)`）更大的一方胜出，整条替换（所以 exclude 也会跟着被替换/清除）。**时间相同**（旧数据没写 `updatedAt`，两边都是 0）时用 `recTieKey()` 确定性比较（先看 `exclude`，再看字段拼出的字符串）：谁大取谁。这样旧版 App 改过的排除状态能单向合并过来，且各端收敛到同一个值（不会 A 拿 B 的、B 拿 A 的）。
  - 删除：`deleted[id]` 墓碑取最大时间；`clearedAt` 取最大。「清空全部」会给每条现有记录写墓碑并抬高 `clearedAt`。`recTime <= max(墓碑, clearedAt)` 的记录视为已删（本地已有的会被移掉，远端来的不再加入）；**晚于**墓碑/清空线的记录（之后新记或又改过的）才生效。
  - `settings` / `budget` / `categories`：按各自的 `updatedAt` 取更大的一方；**时间相同**时分别用 `startDayTieKey()` / `budgetTieKey()` / `categoriesTieKey()` 确定性比较（预算优先非 0 且金额大者，分类优先数量多者）。字段校验在 `normBudget` / `normCategories`。记录须通过 `normRecord`（字段/长度/日期/金额校验，非法丢弃）。
  - **`SYNC_MERGE_VER`（当前 2）存在 `jz_sync_v1.mergeVer`**：改动合并规则时把它 +1；`loadSync()` 发现版本不同会清空 `seen` 并重写，这样各端升级后会**重新拉取一次**之前因 sha 未变而跳过的其他设备清单（否则旧端修正规则后永远不合并）。
  - 合并有变化时 `save(true)`（silent，不触发上传）并 `renderAll(); renderSettings();`；随后 `doCloudSync` 会接着 `cloudPush()`，把合并结果（含墓碑）写回自己的清单，让别的设备也能收敛。
- **触发**：`save()` 末尾 `scheduleCloudPush()`（防抖 1.2s → `requestCloudSync(false)`，**没 token 直接 return，不上传**，同步中的再次请求置 `cloudAgain` 排下一轮）；启动时先 `syncInbox()` 再 `requestCloudSync(false)`（**没 token 也会匿名只读拉一次**）；`visibilitychange` 回到可见时也会拉一次，但没 token 时距上次同步不足 60s 跳过（GitHub 匿名 API 限额 60 次/小时/IP：每次拉取 = 1 次列目录 + 变动文件各 1 次）；设置页「立即同步 / 读取云端」= `requestCloudSync(true)`（带 toast，无 token 时提示「已读取云端记录（只读）」）。**没 token 时只有匿名 GET，永远不 PUT/不创建自己的 ledger 文件**（测试【1】【13】覆盖）。
- **各修改点都必须更新对应 `updatedAt`**：`commitEntry`（新建与修改）、删除看 `deleteEntry`、排除/恢复（`entryExcludeBtn`、`clearExcludedInCycle`）、周期起始日、预算保存/清除/房租开关、分类增删。`doImport` 恢复备份会把 settings/budget/categories/所有 record 的 `updatedAt` 抬到当前时间（视为最新，避免被旧远端覆盖）。
- **状态提示**：`renderCloudSync()` 画设置页 `#cloudBox`（状态、token 输入、保存并同步/立即同步[无 token 时按钮叫「读取云端」]/断开）；`cloudStateText()` 没 token 时：读取云端中… → 只读读取失败：原因 → 只读同步 hh:mm（未填 token）或 只读同步（未填 token）；有 token 时：同步中 → 同步失败：原因 → 上次同步 hh:mm。`onCloudSaveToken()` 里校验用 `ghRequest(..., raw)` 传候选 token（**不能**用 `sync.token`，此时还是空）；`onCloudDisconnect()` 只清本机 `jz_sync_v1`，不删仓库文件。
- **`sw.js`**：只缓存同源 GET 请求（`origin !== self.location.origin` 直接 return），CACHE 名 `jizhang-v4`（2026-12-19 换像素主题 v2→v3、再换账本图标 v3→v4）；GitHub API 请求不进 Service Worker 缓存。
- 测试：`node tests/test-cloud.mjs`（自带 8794 端口、假 GitHub Contents API + fetch 改写 + 同一浏览器换 localStorage 模拟两台设备）。

## 5.65 统计页每日柱状图 / 分类明细 / 常用备注（2026-12-27 加，用户提出）

**统计 tab（`#view-stats`）从上到下三张卡**：
1. **每日柱状图**（`renderDailyStats(c)`，卡 `#dailyChart` + 当天明细 `#dailyDetail`）：按**当前正在看的周期**（`currentCycle()`，不是固定自然月；startDay=1 时就是本月）逐天画柱，`cycleDays(c)` 从 `c.start` 到 `c.end` 前一天。只统计 `!r.exclude && r.type === statType` 的记录（和分类占比口径一致，被排除的房租不算）。柱高 = 当天合计 / 本周期单日最大合计；零值天是 `zero` 小灰条（2px）。日号标签：周期 ≤14 天全标，否则只标 1 号、5 的倍数（31 天时 7 个，不挤）。默认选中花得最多的那天（`dailySel`，key = `cycleStartStr|statType`，切换类型/周期自动重置），点柱子切到那天；下方明细头部显示 `M月D日 周X · 支出 -¥x`，列出当天每一笔（排除的不出现），点某一笔 `openEntry(id)` 打开编辑面板；没记录时显示「这天没有支出记录」；整周期没数据时隐藏柱状图只显示「这个周期还没有支出/收入记录」。
2. **分类占比**（`#catBars`）：每行 `.barrow[data-cat]` 带 `›`，点击调 `openCatDetail(statType, name)` 打开 `openUtil` 弹层：汇总三格（合计 / 笔数 / 占本周期支出或收入 %，不含已排除记录）+ 按日期从新到旧（同日按 createdAt 倒序）列出每一笔（备注当主标题，副标题 `dayLabel(date) · 分类`）。点弹层里某一笔 → `closeUtil(); openEntry(id)`。收入 tab 走同一套（弹层标题「X · 收入明细」）。测试断言过排序和百分比，改口径要同步改 `tests/test-stats-notes.mjs`。
3. 原来的「近 6 个周期」趋势（`#trendChart`）保持不动。

**常用备注（`jz_notes_v1`，localStorage，本机设备级）**：`[{t, c, at}]`，最多 30 条；`rememberNote()` 在 `commitEntry()` 里（保存有效金额/分类之后）把非空备注计数 +1，次数相同按最近使用时间排序；`noteCandidates()` 把本机历史和**当前账本 records 里已有的备注**合并后取前 6 个（所以老账本一打开就有可选项）；`renderNoteChips()` 画在记账面板备注框下面 `#noteChips`（`syncEntryUI()` 末尾调用），点标签填进 `#noteInput`（`entry.note` 同步），再点已选中的标签 = 清空；没历史时整行隐藏。**不进账本 data、不参与云同步/多用户合并**（纯附加本地偏好，所以没升 `jz_data_v1`）。多用户版 `piece_b.js` 的 `clearLocalSession()` 和 `submitAuth()` 会 `removeItem('jz_notes_v1')`，换账号/退出后不残留上一个人的备注。
- 多用户只读账本：`canEditBook()`（单机恒 true；多用户 `isViewer()` 为 true 时 false）让统计明细/分类明细**只读展示、不绑定 openEntry**，分类弹层提示「只读账本：只能查看」。
- 新增测试：`node tests/test-stats-notes.mjs`（8796 端口，截图 `stats-daily.png`、`stats-daily-dark.png`、`stats-cat-detail.png`、`entry-note-chips.png`）；`server/tests/test_e2e.mjs`【8】也检查了只读账本的统计明细。
- 注意：`.barrow` 新增了 `data-cat` 和 `.chev`，`test-exclude.mjs` 直接读 `#catBars` 文本仍通过；统计页的明细行也是 `.row[data-id]`，但账本页在 DOM 里排在统计页前面，所以 `document.querySelector('.row[data-id=…]')` 仍先命中账本行。

## 5.7 多用户版（`server/`，2026-12-25 起）

用户提出「不只我一个人用，可以有不同的账户」。已敲定：**买服务器自建**、**用户名 + 密码**、**每人独立账本 + 共享同一本账（两种都要）**、**完全开放注册**、**共享成员权限可切换（可编辑 / 只读）**。用户明确要求：**先单独做代码，放到服务器之前根目录单机版还要正常用**——所以多用户版全部放在 `server/`，根目录 `index.html / sw.js / manifest.json` 不动，GitHub Pages 单机版照旧。

**结构（别破坏的约定）**
- 后端 `server/app.py`：Python 3 标准库 + SQLite（`users/sessions/books/book_members/invites` 五张表），无第三方依赖。默认 `127.0.0.1:8787`（由 Caddy 反代）；`--host --port --data-dir --public --no-rate-limit --quiet --no-trust-proxy --backup-hours`。数据目录默认 `server/data/`（已进 `.gitignore`）。
- 前端 `server/public/index.html` **是生成文件，不要手改**：由 `python3 server/build/build_multi.py` 从根 `index.html` 复制后注入 `build/piece_a.js`（数据层/账号/缓存/save）＋ `build/piece_b.js`（合并/API/同步/账本设置/邀请/成员）＋ `build/extra.css`，并删掉 GitHub 云同步与 inbox 段落。改根 `index.html` 的结构后重跑脚本；脚本里的 `rep()` 找不到原文会直接断言失败（说明根文件结构变了要同步改脚本），末尾会打印残留检查（`renderCloudSync` 等不应再出现）。
- 同步/合并规则与单机版云同步同一套（`mergeRemoteData`、LWW + tie-break、墓碑/水位线、`normRecord/normBudget/normCategories`），不要另写一套。本地键：`jz_auth_v1`（token）、`jz_books_v1`（`{books,current,cache:{id:{data,rev,dirty}}}`）；`save()` 写缓存并 900ms 防抖 → `doSyncBook` GET→合并→有 dirty 再 PUT（带 `rev`，409 自动重拉合并重试最多 3 轮）。
- 权限：`owner` / `editor` / `viewer`。默认账本 `is_default=1` 不能删、不能退出；所有者不能被改权限/移除。邀请码 `role∈{editor,viewer}`、1–720 小时、可撤销、可多次使用。后端非成员一律 403（不泄露账本是否存在），viewer 写操作在 `_require_editor` 再拦；前端 `requireEdit()` 守 `openEntry/commitEntry/deleteEntry/openBudgetEditor/clearExcludedInCycle/doImport/entryExcludeBtn/save()`，`body.readonly-book` 隐藏 FAB 与可编辑设置（`#settingsEditable/#settingsEditable2`）。
- 接口响应形状：`GET /api/books/<id>` → `{ok, book:{…含 rev}, data}`（**rev 在 `book` 里**）；`PUT` body `{rev,data}` → `{rev,updatedAt}`；冲突 409 `{ok:false, conflict:true, rev, data, updatedAt}`；`POST /api/invites/<code>/accept` → `{book, joined, invitedRole}`。改接口要同步改 `server/tests/test_api.py`、`server/tests/test_e2e.mjs` 与 `server/README.md` 的接口表。
- 安全：PBKDF2-HMAC-SHA256 20 万轮 + 16B 盐；会话 token 只存 SHA-256、90 天 TTL；按 IP 限流（信任 Caddy 的 `X-Forwarded-For`）；静态文件白名单 + CSP；请求体 ≤2MB、账本数据 ≤1MB；每 6 小时自动备份到 `<data-dir>/backups/` 保留 14 份。
- 部署：`server/deploy/install.sh 域名`（Ubuntu 24.04；装 Caddy 自动 HTTPS → `/opt/jizhang` + systemd `jizhang.service` → 数据在 `/var/lib/jizhang`）。**尚未在真实 VPS 上实跑过**，第一次部署报错要如实排查。多用户版**需要 HTTPS 才能离线**（同单机版）。
- 多用户版测试：

```bash
python3 server/tests/test_api.py     # 后端接口（自带临时库/随机端口）
node server/tests/test_e2e.mjs       # 真后端 8797 + 无头 Chrome（约 55 项）
```

- 注意：`test_e2e.mjs` 里**每次 `logout()` 后旧 token 失效**，后续用 `auth()` 取当前 token；`GET /api/books/<id>` 的 rev 在 `body.book.rev`。用户没让打字「推送」前不要 commit/push。

## 6. 怎么测试

```bash
# 1. 周期逻辑单元测试（秒级，改周期相关代码后必跑）
node tests/test-cycle.js

# 2. 起本地服务（在项目根目录执行）
python3 -m http.server 8777

# 3. 端到端测试 + 生成 iPhone 尺寸截图（Playwright 已装好）
python3 tests/screenshot.py
# 截图输出在 /tmp/jz-build/，会打印 JS 报错；"JS 错误: 无" 才算过

# 4. 代记清单合并测试（自带 8791 端口静态服务，零依赖：Node + 本机 Chrome headless）
node tests/test-inbox.mjs

# 5. 备注主标题 + 排除统计测试（自带 8792 端口；会往 /tmp/jz-build/ 写截图）
node tests/test-exclude.mjs

# 6. 预算测试（自带 8793 端口；会往 /tmp/jz-build/ 写截图）
node tests/test-budget.mjs

# 7. 云同步测试（自带 8794 端口 + 假 GitHub API；会写 /tmp/jz-build/cloud-settings.png）
node tests/test-cloud.mjs

# 8. 金额双键盘输入测试（自带 8795 端口；会写 /tmp/jz-build/amount-entry.png）
node tests/test-amount.mjs

# 8b. 统计页每日柱状图 + 分类明细 + 常用备注测试（自带 8796 端口；截图 stats-daily.png / stats-daily-dark.png / stats-cat-detail.png / entry-note-chips.png）
node tests/test-stats-notes.mjs

# 9. 多用户版后端接口测试（server/）
python3 server/tests/test_api.py

# 10. 多用户版端到端测试（自带 8797 端口 + 无头 Chrome；会写 /tmp/jz-build/multi-*.png）
node server/tests/test_e2e.mjs
```

改了多用户版前端素材（`server/build/*`）或根 `index.html` 后，先 `python3 server/build/build_multi.py` 重新生成再跑 9、10，并顺带跑一遍根目录单机版测试确认没有回归（根版和生成版共用同一份记账代码）。

`screenshot.py` 会往 localStorage 灌一批假数据，然后走完「看账本 → 看统计 → 改周期 → 记一笔 → 保存」的流程，顺便出浅色/深色两套截图。**改了 UI 就跑一遍看截图**，布局问题（元素重叠、溢出、空格子）只有看图才能发现，验证器和单元测试抓不到。

WSL 的 Chromium 默认没有 emoji 字体，截图里分类图标会变成方框——不是 bug。已经把 Windows 的 `seguiemj.ttf` 复制到 `~/.local/share/fonts/` 解决了；换机器时需要重做这一步。

## 7. 部署

**现状**：单机版仍只在本地跑过；多用户版已写好代码与一键部署脚本，等用户买服务器 + 域名后执行 `server/deploy/install.sh`（见 5.7 与 `server/README.md`）。用户已明确计划**后续部署到阿里云**。

单机版（根目录）是个纯静态站点，没有后端。阿里云上任选其一：

- **OSS + 自定义域名 + HTTPS 证书**（最省钱，几块钱一个月，适合这种纯静态）
- **轻量应用服务器 + Nginx**（如果以后想加后端同步功能，留了余地）

**HTTPS 是硬要求**，不是可选项：
- Service Worker（离线可用）只在 https 下注册，代码里写死了 `location.protocol === 'https:'` 的判断
- 没有 https，iOS 添加到主屏幕后每次打开都要联网，离线打不开

**部署 = 把这几个静态文件原样传上去**，不需要编译打包。注意 `sw.js` 是**网络优先**策略，所以发新版后用户刷新就能拿到，不会被旧缓存卡住。

## 8. 未来可能要做：云备份（用户已提出，尚未开工）

用户担心「换手机或清了 Safari 数据，账就没了」，问能否把数据存到阿里云。**结论是能，但先别急着做**——建议等 App 实际用起来、记账习惯稳定后再加，先用手动导出备份顶着。

真要做的时候，**选「自动备份」而不是「完整云同步」**：

- **本地仍是唯一的主存储**，`localStorage` 照旧，离线照常记账。只是在每次写入后把**整份 JSON** 异步 PUT 到服务器（防抖几秒，失败静默重试，绝不能阻塞记账操作）。
- **换手机时从服务器拉回整份数据**覆盖本地，走现有的 `doImport()` 那套逻辑。
- **不要做多设备实时同步和冲突合并。** 用户是一个人、一台 iPhone，那是过度设计，而且冲突合并是这类 App 最大的 bug 来源。

后端只需要两个接口（存整份 / 取整份），鉴权用一串长随机密钥 + HTTPS 即可，**不要搞注册登录账号体系**——单人用，那是负担。

动工前必须跟用户确认两件事：① 这会改变「数据绝不出本机」的承诺，设置页上那句话要同步改掉；② 服务器要花钱、要续费，忘续费会停。

## 9. 当前状态

- 功能完整可用，周期测试全绿，浅色/深色模式都验证过，无 JS 报错
- 尚未部署，尚未在真机 iPhone 上验证过（只在 390×844 的模拟视口测过）
- 真机上要重点确认三件事：① 添加到主屏幕后图标和启动画面是否正常；② 自制数字键盘在小屏（iPhone SE）上会不会挤；③ 导出备份时 iOS 的「存储到文件」是否弹得出来
