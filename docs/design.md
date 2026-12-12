# Orca 微信读书插件历史设计草案（v0.1）

> 以下为开发初期的调研和备选方案，保留当时的原始记录。部分设想已放弃，包括 Skills API、原生书架、笔记和进度百分比。当前版本的功能、系统要求、数据流和限制见 [README](../README.md)，发布前验证见 [发布检查](release.md)。

> 日期：2026-12-11 ｜ 目标 Orca：1.4.291（本机已装）｜ 状态：方案阶段，未写代码

---

## 实现状态（2026-12-11 更新）

用户已拍板：接受“远程画面”方案；**不接官方 Skills API**（不需要 API Key，书架直接用网页版的）；老板键用 Esc + Ctrl+Alt+H、默认假代码；是否上架以后再说。

已完成（M1 + M2 的大部分）：骨架、后台浏览器、推流、输入转发、窄屏自适应、老板键和伪装层、状态栏、闲置自动关闭、进程清理。manifest 去掉了 `secrets:own`，新增了亮度/灰度设置。

本机已验证：面板里显示官方首页、书架、书详情和正文；点击弹出登录二维码；`→` 键翻页；老板键切换；手动关闭、worker 重启后后台浏览器都被完整清理。

尚未验证（需要真人操作）：扫码登录后的体验；**关闭浏览器再打开后登录是否还在**（若网页用的是会话 Cookie，会丢）；面板里真实的鼠标/键盘/中文输入；Ctrl+Alt+H 在焦点位于面板内时是否被 Orca 接到；长时间阅读的流畅度；账号风险。

M3（官方 API 书架/笔记）按用户决定取消。

后续修正：
- 深色：微信读书首页/书架不跟随系统深色，改用浏览器强制深色（`Emulation.setAutoDarkModeOverride`），默认开启，设置里可关。
- **清晰度**：CDP 的 `Page.startScreencast` 不理会模拟的 `deviceScaleFactor`，画面永远是 1 倍像素，在 1.5 倍屏幕上放大显示会发虚。现改为 screencast 只做“画面变了”的信号，真正的画面用 `Page.captureScreenshot` 取（按模拟倍率输出真实像素），画布按物理像素 1:1 显示，倍率不再取整，默认画质 90。实测 389×720 的面板取到 584×1080，约 80~100KB/帧、3~5 帧/秒。
- 登录状态在反复重启后台浏览器后仍保留（已验证），“会话 Cookie 丢失”的担心不成立。

---

## 0. 先说结论

1. **正文不能用"解密接口"的方式拿。** 2026-12-03 起微信读书大规模封号（多数临时封 3 天），原因写的是"通过非官方软件登录或使用微信读书"。12-04 官方声明点名"第三方阅读插件违规爬取内容"。VSCode 上那几个"调接口、解密正文"的插件，正好属于被封的这一类。
2. **Orca 插件面板完全断网**，不能像 VSCode 那样把 weread.qq.com 嵌进网页框里。
3. **推荐方案：在本机用 Edge 后台打开"官方网页版"，把画面实时传到 Orca 面板里显示，键盘和鼠标操作再传回去。**
   - 对微信读书来说，这就是一个普通的 Edge 浏览器在用网页版，而官方明确说"浏览器访问网页版不受影响"。
   - 插件不解密、不抓正文、不碰 Cookie。登录在网页里扫码完成，阅读进度和划线由官方网页自己同步。
   - 风险**不是零**：平台理论上能识别"被程序控制的浏览器"。建议先用不怕封的账号试。
4. **书架、进度、笔记**走腾讯官方的 **WeChatReading Skills API**（用你自己申请的 API Key，官方开放的接口）。这一项是可选的：不配 Key 也能用，书架就直接显示网页版书架页。
5. 技术上已在本机验证过关键环节（见 §3.3）。

---

## 1. 目标与范围

| 项 | v1 要做 | 以后再说 |
|---|---|---|
| 在 Orca 右侧栏读书 | ✅ 官方网页阅读器的实时画面，支持翻页、点击、滚轮、自适应面板尺寸 | 在编辑区开大标签页阅读 |
| 登录 | ✅ 在画面里扫码登录网页版；API Key 存 Orca 加密存储 | — |
| 书架 / 进度 | ✅ 官方 API 原生列表（封面、进度条）；没配 Key 时显示网页版书架 | 分组、排序 |
| 笔记 / 划线 | 简单列表（官方 API） | 导出 Markdown |
| 摸鱼 | ✅ 老板键（面板内按键和全局快捷键）、伪装界面、画面调暗/灰度 | 失去焦点自动隐藏 |
| 状态栏 | ✅ 显示当前书名和进度 | — |
| 自动翻页 / 刷时长 | ❌ **不做**（官方声明点名"刷量"） | — |
| 解密正文、自己排版 | ❌ **不做**（见 §2.3） | — |

---

## 2. 调研结论

### 2.1 Orca 插件平台（读的是官方文档和本机 1.4.291 的类型定义，并用校验器验证过）

| 事实 | 对设计的影响 |
|---|---|
| 面板/编辑器跑在隔离的 frame 里，**完全断网**：除了插件自己的文件、`data:`、`blob:`，什么都加载不了 | 不能嵌入 weread 网页，也不能在面板里请求接口；封面等图片要 worker 下载后转成 data URL |
| `trusted-worker` 的 `main` 是独立的 Node 进程（本机 Node 24.22 / Electron 45），**联网不受限，能启动子进程** | 所有联网和浏览器控制都放在 worker 里 |
| 面板和 worker 之间：`plugin.request` 输入 ≤64KB、回包 ≤1MB、超时最长 120 秒；`panels.post` 每条 ≤256KB，**每 10 秒最多 200 条** | 画面帧走 post，每秒最多 8 帧，留够余量 |
| html 面板设 `"whenHidden": "keep"`（需要 ≥1.4.291）后，切到别的侧栏标签页不会销毁 | 阅读页切走再回来不用重新加载 |
| 有 `commands`、`keybindings`、`statusBarItems`、`settings`、`secrets:own`（系统钥匙串加密） | 老板键、状态栏、设置、API Key 都有现成的位置 |
| worker 闲置时可能被 Orca 停掉，停之前最多等 2 秒执行 `deactivate` | 后台 Edge 的生命周期要自己管，worker 停的时候一定要把 Edge 关掉 |
| 权限列表里**没有"网络"这一项**（worker 是完全权限，安装时用户确认一次） | manifest 只需要 `storage:own`、`secrets:own`、`settings:own` |
| `orca plugin dev watch / open / shot / logs / dev request / test` | 本机开发、截图和调试都有命令可用（见 §7） |

### 2.2 VSCode 上的同类插件（子任务调研，含源码阅读）

| 插件 | 怎么显示正文 | 现状 / 问题 |
|---|---|---|
| lstheart.vscode-wxread（1.7 万安装） | 本地代理去掉 X-Frame-Options，再用 iframe 嵌官方网页 | 2023 年起停更；代理**关闭了 TLS 校验**；Orca 里做不到（面板断网） |
| moyuderen.read-on-bush | 调接口拿密文，本地解密后渲染；伪装成终端的功能最全 | 属于被封的类型 |
| weichuandong/weread-vscode（TouchPlus） | 调接口加本地解密，往 webview 里注入 HTML | 属于被封的类型；扫码登录已被移除 |
| wangjiahao111.weread-moyu | 用 playwright 控制 Edge，拦截密文并 hook `atob` 拿到明文，在状态栏一行一行显示 | 属于抓内容；报告有乱码 |
| WeRead.weread-vscode | 不显示正文，只有笔记 | — |
| king836334258.weread-reader（安全入口） | 直接用系统浏览器打开官方网站 | 零风险，但不在编辑器里 |

可以借鉴的摸鱼设计：伪装成终端或日志（read-on-bush）、一键隐藏、画面透明度（lstheart）、键盘翻页。

### 2.3 为什么不做"解密正文"

- 正好是 12 月被封的那一类，而且要绕过平台的签名和加密，**等于绕过版权保护措施**，法律和协议上都站不住。
- 签名和解密算法随时会变（几个插件已经出现乱码、缺字），维护成本高。
- 所以本方案只做"显示官方网页的画面"：内容始终由官方网页自己渲染，插件不提取文字。

---

## 3. 推荐方案：官方网页版 + 远程画面

### 3.1 架构

```
┌──────────── Orca 右侧栏面板（html，断网）────────────┐
│  书架/笔记（原生列表）   阅读页 <canvas> 显示画面     │
│  老板键伪装层            键盘/鼠标/滚轮/尺寸 → 发回   │
└───────┬──────────────────────────────▲────────────────┘
        │ plugin.request（输入、操作）   │ panels.post（画面帧、状态）
┌───────▼──────────────────────────────┴────────────────┐
│  worker（Node 24，本机）                               │
│  ① 官方 Skills API 客户端（API Key） → 书架/进度/笔记  │
│  ② 浏览器管家：找 Edge → 后台启动 → CDP 控制           │
│     画面推流（限帧、丢旧帧）· 输入转发 · 尺寸同步      │
│  ③ 状态栏、老板键命令、闲置自动关浏览器                │
└───────┬───────────────────────────────┬───────────────┘
        │ HTTPS                         │ CDP（管道，不开端口）
  i.weread.qq.com/api/agent/gateway   msedge --headless=new（独立配置目录）
                                         └─ https://weread.qq.com/web/...
```

### 3.2 关键流程

**首次使用**
1. 打开面板，worker 启动后台 Edge（独立配置目录，不影响你平时用的 Edge），打开 `weread.qq.com/web/shelf`。
2. 画面里出现网页版的"登录"，点它，二维码显示在面板里，用手机微信扫码。
3. 登录状态保存在插件专用的 Edge 配置目录里，过期续期由网页自己处理，和平时用浏览器一样。
4. （可选）在设置页粘贴官方 API Key，书架改成原生列表。

**阅读**
1. 点书架里的书，worker 让 Edge 打开这本书的 `readerLink`（官方 API 给的阅读链接）。
2. Edge 每画一帧就推一张 JPEG，worker 限帧后 post 给面板，面板画到 canvas 上。
3. 面板把按键（←/→ 翻页）、点击、滚轮发回 worker，再用 CDP 原样输入给网页。
4. 面板尺寸变化时（ResizeObserver）同步浏览器视口和像素比，高分屏也清楚。
5. 进度和划线由网页版自己保存，手机上能直接接着读。

**老板键**
- 面板里按 `Esc`，或在 Orca 任意位置按 `Ctrl+Alt+H`：立刻盖上伪装层（假代码、假日志或空白），同时**暂停推流**。
- 再按一次恢复。伪装期间状态栏也显示中性文字。

**收尾**
- 闲置 N 分钟（默认 10）、执行"关闭后台浏览器"命令、worker 停止时，都会关掉 Edge 的**整棵进程树**。

### 3.3 已在本机验证的事（2026-12-11）

| 验证项 | 结果 |
|---|---|
| Orca 自带 Node 版本，有没有 WebSocket 和 fetch | Node 24.22.3 / Electron 45.4.1，都有，**不用装任何依赖** |
| 用 CDP 控制后台 Edge 打开官方阅读页（匿名、公开试读页） | 成功。420px 窄屏和 960px 宽屏排版都正常，窄屏是单栏，带"下一页"按钮 |
| 一帧画面多大 | JPEG 质量 80：窄屏约 26KB，宽屏约 35KB，离 256KB 的上限很远 |
| manifest 草稿（§5）能不能过官方校验 | `orca plugin validate` 通过 |
| 进程清理 | **踩坑**：只杀 Edge 主进程，会留下 8 个子进程。必须按进程树杀（Windows 用 `taskkill /T /F`），启动时也要按配置目录清理上次的残留 |

### 3.4 还要在 M0 验证的事

| 待验证 | 不行的话怎么办 |
|---|---|
| Windows 上 CDP 管道模式（`--remote-debugging-pipe`，不开端口更安全） | 改用 `--remote-debugging-port=0`，再读配置目录里的 `DevToolsActivePort` 文件，只监听 127.0.0.1 |
| 焦点在面板 frame 里时，Orca 的 `Ctrl+Alt+H` 能不能触发 | 面板里自己监听按键，两路都做 |
| 每秒 8 帧走 post 的实际流畅度 | 改成面板主动拉帧（request 回包上限 1MB） |
| 登录后翻页和点击的手感、输入法（搜索框打中文） | 面板放一个隐藏输入框，用 `Input.insertText` 发文字 |
| 后台 Edge 有没有被网页识别、降级或限制 | 用默认 UA 测一次；必要时改成普通窗口模式（放在屏幕外） |

### 3.5 风险

| 风险 | 程度 | 对策 |
|---|---|---|
| 账号被判定为"非官方软件使用" | 中 | 只用官方网页、真人节奏、不抓内容、不自动翻页、不往页面注入脚本；**先用不怕封的账号测试**；面板上一直保留"用系统浏览器打开"的入口 |
| 官方网页改版 | 低 | 只依赖画面，不依赖页面结构，改版基本不影响 |
| Skills API 变更（版本号 `skill_version`） | 低 | 版本号写成常量；回包里有 `upgrade_info` 时提示更新 |
| 后台 Edge 占内存 | 中 | 按需启动，闲置自动关；老板键期间暂停推流 |
| 本机没有 Edge/Chrome | 低 | Win11 自带 Edge；设置里可以手动填浏览器路径 |

---

## 4. 备选方案（不推荐，留作对比）

| 方案 | 优点 | 缺点 |
|---|---|---|
| A. 调接口加本地解密，自己排版（VSCode 主流做法） | 文字可选中，排版最自由，最适合摸鱼 | 正是被封的类型，还要绕过保护措施；**不做** |
| C. 只用官方 API 加"用浏览器打开" | 零风险，最简单 | 正文不在 Orca 里，不算阅读器；作为 v1 的兜底按钮保留 |
| D. 本地代理加 iframe（lstheart） | — | Orca 面板断网，**做不到** |

---

## 5. manifest 草稿（已通过 `orca plugin validate`）

```json
{
  "manifestVersion": 2,
  "id": "weread-reader",
  "name": "微信读书",
  "version": "0.1.0",
  "engines": { "orca": ">=1.4.291" },
  "execution": "trusted-worker",
  "pluginApi": 1,
  "main": "src/worker/index.ts",
  "contributes": {
    "panels": [{ "id": "reader", "title": "微信读书", "icon": "book",
                 "entry": "src/panel/index.html", "ui": "html", "whenHidden": "keep" }],
    "commands": [
      { "id": "weread.boss", "title": "微信读书：老板键（隐藏/恢复）" },
      { "id": "weread.stopBrowser", "title": "微信读书：关闭后台浏览器" }
    ],
    "keybindings": [{ "command": "weread.boss", "key": "ctrl+alt+h" }],
    "statusBarItems": [{ "id": "progress", "text": "—", "icon": "book",
                         "tooltip": "微信读书：当前书和进度", "command": "weread.boss" }],
    "settings": [
      { "key": "browserPath", "title": "浏览器路径", "type": "string", "default": "" },
      { "key": "frameQuality", "title": "画面质量", "type": "integer", "default": 80, "minimum": 40, "maximum": 95 },
      { "key": "maxFps", "title": "最高帧率", "type": "integer", "default": 8, "minimum": 2, "maximum": 15 },
      { "key": "bossStyle", "title": "老板键伪装样式", "type": "string", "default": "code",
        "enum": ["code", "log", "blank"], "enumLabels": ["假代码", "假日志", "空白"] },
      { "key": "idleStopMinutes", "title": "闲置多久关闭后台浏览器（分钟）", "type": "integer", "default": 10 }
    ]
  },
  "capabilities": [{ "kind": "storage:own" }, { "kind": "secrets:own" }, { "kind": "settings:own" }]
}
```

说明：插件 id 不能以 `orca-` 开头（官方保留），所以用 `weread-reader`，本机加载后叫 `local.weread-reader`。

---

## 6. 代码结构和通信约定

### 6.1 目录（全部 TypeScript，Orca 直接转译，不用构建、不用 npm 依赖）

```
Orca-Weread/
├─ orca-plugin.json
├─ README.md
├─ assets/icon.png
├─ docs/design.md                 ← 本文件
├─ src/
│  ├─ protocol.ts                 面板 ⇄ worker 的请求和事件类型（两边共用）
│  ├─ worker/
│  │  ├─ index.ts                 activate：注册请求、命令、状态栏；deactivate：关浏览器
│  │  ├─ browser.ts               找 Edge/Chrome，启动、按进程树关闭，清理残留
│  │  ├─ cdp.ts                   极简 CDP 客户端（管道或 WebSocket）
│  │  ├─ screencast.ts            推流：限帧、丢旧帧、确认帧；输入转发；视口同步
│  │  ├─ weread-api.ts            官方 Skills API（/shelf/sync、/book/getprogress、/book/bookmarklist…）
│  │  └─ covers.ts                封面下载 → data URL（内存加磁盘缓存）
│  └─ panel/
│     ├─ index.html
│     ├─ main.ts                  页面切换：书架 / 阅读 / 笔记 / 设置
│     ├─ reader-view.ts           canvas 显示画面；键鼠和滚轮转发；ResizeObserver
│     ├─ shelf-view.ts            原生书架（有 Key 时）
│     ├─ boss.ts                  伪装层
│     └─ styles.css               用 Orca 的 --orca-* 颜色变量，自动跟随明暗主题
└─ tests/                         orca plugin test：worker 逻辑和推流限帧（CDP 用假的）
```

### 6.2 通信约定（`src/protocol.ts` 草稿）

| 方向 | 名称 | 内容 |
|---|---|---|
| 面板→worker | `auth.status` | → `{ hasApiKey, browser: 'stopped'｜'running', loggedIn?: boolean }` |
| 面板→worker | `auth.setApiKey` | `{ key }` → 校验后存 secrets |
| 面板→worker | `shelf.list` | `{ refresh? }` → 书列表（标题、作者、封面 data URL、进度、`readerLink`） |
| 面板→worker | `notes.list` | `{ bookId }` → 划线和想法 |
| 面板→worker | `reader.open` | `{ url? , bookId?, viewport:{w,h,dpr} }` → 启动或复用浏览器并打开 |
| 面板→worker | `reader.input` | `{ kind:'key'｜'mouse'｜'wheel'｜'text', ... }` |
| 面板→worker | `reader.resize` | `{ w, h, dpr }`（防抖） |
| 面板→worker | `reader.pause` / `reader.resume` / `reader.close` | — |
| worker→面板 | `reader.frame` | `{ seq, jpegBase64, w, h }` |
| worker→面板 | `reader.state` | `{ status:'starting'｜'ready'｜'paused'｜'stopped'｜'error', title?, message? }` |
| worker→面板 | `boss.toggle` | `{ hidden }`（来自全局快捷键命令） |

### 6.3 几个实现要点

- **浏览器配置目录**：`%LOCALAPPDATA%\OrcaWeread\browser-profile`，和你日常用的 Edge 分开，登录状态只保存在这里。卸载说明里写清楚这个目录可以删。
- **推流**：`Page.startScreencast`（jpeg，质量取设置值，最大尺寸等于面板像素尺寸）。收到每帧立刻确认，只保留最新一帧，按 `maxFps` 节流后发出；超过 200KB 自动降质量。
- **输入**：面板坐标按 1:1 映射到视口（视口就设成面板大小），键盘用 `Input.dispatchKeyEvent`，鼠标和滚轮用 `Input.dispatchMouseEvent`，中文输入用 `Input.insertText`。
- **安全**：API Key 只存在 `secrets`（系统钥匙串）；插件代码不读 Cookie；除了 weread.qq.com 和官方 API，不连任何地址（不用第三方二维码服务）。
- **不做的事**（写进 README）：不提取正文、不调用网页版私有接口、不注入页面脚本、不自动翻页。

---

## 7. 本机开发和测试流程

| 步骤 | 命令 | 作用 |
|---|---|---|
| 1 | `orca plugin dev watch .` | 加载开发版。第一次会列出权限并问是否批准，回答 y。保存文件自动重载，实时打印日志 |
| 2 | `orca plugin open local.weread-reader` | 在 Orca 右侧栏打开面板 |
| 3 | `orca plugin shot local.weread-reader` | 截图面板，确认显示效果 |
| 4 | `orca plugin dev request . reader.open --data '{...}'` | 不打开面板，单独测试 worker |
| 5 | `orca plugin logs local.weread-reader` | 查看日志 |
| 6 | `orca plugin dev inspect local.weread-reader` | 打开面板的 DevTools |
| 7 | `orca plugin test .` / `orca plugin validate .` | 跑单元测试 / 校验 manifest |

---

## 8. 里程碑和验收

| 阶段 | 内容 | 验收（都在本机 Orca 里看） |
|---|---|---|
| M0 技术验证 | §3.4 里的 5 项 | 有结论；不通过的项换成备用做法 |
| M1 能读 | 插件骨架；后台 Edge；推流和输入；扫码登录；尺寸自适应；关闭时清理进程 | 在侧栏扫码登录，打开一本书，用 ←/→ 翻 20 页不卡；关掉 Orca 后没有残留的 Edge 进程 |
| M2 摸鱼 | 老板键（两路）、伪装层、暂停推流、画面调暗/灰度、状态栏、闲置自动关 | 按 Esc 或 Ctrl+Alt+H 后 0.1 秒内完全看不出在读书 |
| M3 官方数据 | 配置 API Key；原生书架（封面、进度）；笔记列表 | 书架和进度跟手机一致；没配 Key 时退回网页版书架 |
| M4 打磨 | 设置项、错误提示、README、测试 | `validate` 和 `test` 都通过；从头装一遍能走通 |

---

## 9. 需要你拍板的问题

1. **风险**：接受"远程画面"方案（风险中等，不为零）吗？还是 v1 只做零风险的方案 C（官方 API 加"用浏览器打开"）？
2. **官方 API**：书架和笔记要不要接 Skills API？要的话需要你在 https://weread.qq.com/r/weread-skills 申请一个 API Key。
3. **老板键**：默认 `Esc`（面板内）和 `Ctrl+Alt+H`（全局）可以吗？伪装样式默认用"假代码"？
4. **发布**：只自己用，还是以后要上 Orca 插件目录？这会影响命名、README 和截图准备，也要遵守官方的 listing policy。

---

## 附：资料来源

- Orca 官方：`docs/reference/plugin-authoring.md`（stablyai/orca）；本机 `orca plugin` CLI 1.4.291；`Orca-TPS-Plugin/.orca/types/*`
- 腾讯官方 Skills：github.com/Tencent/WeChatReading（`skills/SKILL.md`、`book.md`、`shelf.md`、`notes.md`，v1.0.6）
- 封号新闻：TechWeb/新浪 2026-12-04；21 经济网 2026-12-07
- VSCode 插件：LstHeart/vscode-wxread、moyuderen/read-on-bush、Weichuandong/weread-vscode、wangjiahao111/weread-moyu、wangjianghu/VSCode-WeRead、king836334258.weread-reader
