# <img src="assets/marketplace/icon.png" width="38" height="38" alt="" align="absmiddle" /> Orca 微信读书 WeRead

**Agent 在写代码，你在读一本书。** 在 Orca 右侧栏打开微信读书，扫码登录，从自己的书架继续读。

**[v0.2.1](https://github.com/innerfind/Orca-Weread/releases/tag/v0.2.1)** · Orca 桌面版 ≥ 1.4.290 · Edge / Chrome · [MIT](LICENSE)

![Orca 整窗示意。左侧 Agent 正在修改搜索框代码并补充测试，右侧微信读书插件打开《雨里的慢车》。](assets/readme/orca-overview.png)

[查看高清整窗图](assets/readme/orca-overview.png) · [安装](#安装) · [界面截图](#界面截图) · [快捷键](#快捷键) · [常见问题](#常见问题)

## 侧栏操作演示

用底栏按钮翻页，点太阳图标调节亮度。按 `Alt+F` 收起工具栏，按 `Esc` 隐藏或恢复阅读。

![微信读书侧栏操作演示。依次翻页、调低亮度、进入专注模式、按 Esc 伪装并恢复阅读。](assets/readme/reader-demo.gif)

> 图中使用真实插件面板、模拟的 Orca 通信和原创示例文字。整窗图中的项目与 Agent 输出为虚构场景。所有演示均未使用个人书架、登录二维码或真实书籍正文。

这是社区开发的非官方插件，可在 [Orca 社区目录](https://orca.dev/plugins/innerfind/Orca-Weread) 查看收录状态。使用前请了解微信读书的平台规则。访问官方网页版仍可能受平台限制，本项目不保证账号安全或长期兼容性。

## 安装

准备好 **Orca 1.4.290 或更高版本**和本机 **Edge 或 Chrome**。目前在 Windows 上验证，macOS 和 Linux 的浏览器探测尚待实测。使用插件无需 npm、API Key 或手动复制 Cookie。

在 **Settings → Plugins** 中搜索 `WeRead`，选择发布者为 `innerfind` 的 **微信读书 WeRead**，核对来源与权限后安装。已启用开发目录的用户请先停用开发版，避免两个实例同时使用一份浏览器配置。

也可以在终端运行以下命令，从 GitHub 安装指定版本。

```sh
orca plugin install innerfind/Orca-Weread@v0.2.1
```

使用终端安装时，核对发布者 `innerfind`、来源仓库和权限，确认信任后执行 Orca 返回的带 `--approve` 的命令。

安装后，在 **Settings → Plugins** 中启用插件，打开右侧栏的 **微信读书** 面板。点工具栏的 **首页**，再点网页内的 **登录**，用微信扫码。登录后点 **书架** 选书。

> **权限说明**　`trusted-worker` 会以当前系统用户的权限在本机运行代码、启动浏览器。清单另申请插件自己的存储和设置权限。开发目录会热重载，请只加载可信代码。

<details>
<summary>手动加载本地目录（适合开发和调试）</summary>

下载并解压 [v0.2.1 源码](https://github.com/innerfind/Orca-Weread/archive/refs/tags/v0.2.1.zip)，在 **Settings → Plugins → Development folders** 中添加包含 `orca-plugin.json` 的根目录。也可在该目录执行

```sh
orca plugin validate .
orca plugin dev load .
```

首次加载会显示权限清单和当前文件的批准指纹。核对后执行 Orca 返回的带 `--approve` 的命令，再打开面板。

```sh
orca plugin open local.weread-reader
```

</details>

## 在侧栏里读书

| 操作 | 位置和效果 |
| --- | --- |
| 浏览 | 左上角的后退和前进切换浏览历史。首页、书架会高亮当前位置，窄栏下只显示图标。 |
| 翻页 | 底栏和网页里可识别的翻页按钮都发送方向键。在正文区域，轻微抖动按单击处理，拖动至少 8 个 CSS 像素才开始选字。 |
| 调整外观 | 点太阳图标切换深色和网页原色，拖动亮度滑块或开启灰度，改动会保存到插件设置。 |
| 专注阅读 | 点四角图标收起上下栏，点右上角退出。专注期间仍可切换伪装。 |
| 临时隐藏 | 点代码图标切换至假代码、假日志或空白页。隐藏期间清空画布、暂停传输并收起状态栏标题。 |
| 更多操作 | 点右上角 `…` 刷新网页、在系统浏览器中打开当前地址，或关闭后台浏览器。 |

### 界面截图

<table>
  <tr><th width="33%">阅读外观</th><th width="34%">专注阅读</th><th width="33%">伪装页</th></tr>
  <tr>
    <td><img src="assets/readme/appearance.png" alt="深色和网页原色选择、亮度滑块、灰度开关和重置按钮" /></td>
    <td><img src="assets/readme/focus.png" alt="专注模式收起上下工具栏，阅读画面亮度调至 70%" /></td>
    <td><img src="assets/readme/code-mode.png" alt="带行号和语法配色的模拟代码，遮住整个阅读面板" /></td>
  </tr>
</table>

[翻页反馈](assets/readme/page-feedback.png) · [商城封面](assets/marketplace/cover.jpg)

### 快捷键

| 按键 | 作用范围 | 操作 |
| --- | --- | --- |
| `←` / `→` | 点击正文后或聚焦底栏按钮时 | 向网页发送翻页按键 |
| `Alt+F` | 面板内 | 进入或退出专注模式 |
| `Esc` | 面板内 | 隐藏或恢复阅读，包括已打开外观菜单时 |
| `Ctrl+Alt+H` | Orca 内 | 隐藏或恢复阅读 |
| `Shift+Tab` | 阅读画面获得焦点时 | 回到本地控件 |

命令面板提供 **微信读书：老板键（隐藏/恢复）** 和 **微信读书：关闭后台浏览器**。点击 Orca 状态栏的页面标题也能切换伪装。插件仅切换自身显示，不会改动文件或切换工作区。后台浏览器可能仍在运行。

## 设置

在 Orca 插件设置中调整。工具栏里的“重置”只恢复主题、亮度和灰度。

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| 页面主题 | 深色 | 浏览器强制深色。“网页原色”取消强制覆盖，网页仍可使用自身的深色主题。 |
| 亮度 / 灰度 | 100% / 关闭 | 亮度范围 20%–100%，只处理网页画面。 |
| 画面质量 | 90 | JPEG 质量 40–95。超出单帧传输上限时先降低画质，必要时缩小图像。 |
| 最高帧率 | 8 | 范围 2–15。页面变化时按需取帧，实际速度受硬件和面板尺寸影响。 |
| 伪装样式 | 假代码 | 另有假日志、空白，下次进入伪装时生效。 |
| 闲置自动关闭 | 10 分钟 | 范围 1–120 分钟。停在同一页没有操作也会计时。 |
| 浏览器路径 | 自动查找 | 可填写 Edge 或 Chrome 可执行文件的完整路径，重启后台浏览器后生效。 |

## 数据与工作方式

Orca 面板显示浏览器传来的画面，将点击、滚轮、按键和中文输入转给本机后台浏览器。网页负责登录、显示内容、处理会员权限及同步进度。插件只显示页面标题，不计算阅读百分比。

在阅读页单击时，插件通过浏览器调试接口核对指针是否点中网页翻页控件或其子元素，不查找书中文字。若网站更改按钮结构，识别失败时会回退到普通单击，仍可使用插件底栏翻页。连续相同的画面会减少重复传输和重绘，操作后恢复正常取帧。

- **登录和缓存**由独立浏览器配置目录保存，与日常浏览器隔离。登录可能过期。在系统浏览器打开网页时可能需要另外登录。
- **最近一次页面地址**由 Orca 插件私有存储保存，可能包含书籍标识。设置保存在 Orca 中。
- **本机连接**使用回环地址上的浏览器调试接口。为兼容网页排版，浏览器 User-Agent 中的 `HeadlessChrome` 会替换为 `Chrome`。
- 插件不读取或导出 Cookie，不提取或解密正文，不注入脚本修改网页，不自动翻页，不含遥测或自建云服务。

<details>
<summary>配置目录与清理方法</summary>

先在 `…` 菜单中关闭后台浏览器，再在 Orca 中禁用插件、移除开发目录。如需清除登录与缓存，可删除对应的专用目录。请勿分享这些文件、登录二维码或带个人信息的截图。

| 系统 | 专用目录 |
| --- | --- |
| Windows | `%LOCALAPPDATA%\OrcaWeread\browser-profile` |
| macOS | `~/Library/Application Support/OrcaWeread/browser-profile` |
| Linux | `$XDG_DATA_HOME/OrcaWeread/browser-profile`，默认 `~/.local/share/OrcaWeread/browser-profile` |

</details>

## 常见问题

**二维码或 Logo 看不清？** 点击太阳图标切回“网页原色”，将亮度调回 100%，关闭灰度。窄栏下找不到登录入口时，先回首页并适当拉宽侧栏。

**显示已发送，为什么没翻页？** 这条提示只确认按键已发送。先处理登录、购买或章节边界提示，再点击正文，避免焦点还在输入框。

**画面模糊或滚动慢？** 高分屏和大侧栏会增加传输量。可缩小侧栏，或降低帧率。网页采用截图传输，文字和滚动体验会受压缩与延迟影响。

**显示阅读已暂停或连接失败？** 闲置关闭后点“重新打开”。连接失败时先检查网络、浏览器路径，再点“重试”。若上次页面无法加载，可以返回首页。开发文件变更可能触发 Orca 重启插件。

## 开发与验证

Orca 直接加载 TypeScript。运行测试和重新录制演示推荐 Node.js 24，安装开发依赖后执行

```sh
npm ci
npm run check
npm run demo
```

`npm run check` 执行清单校验、类型检查和回归测试。界面测试使用临时浏览器配置和模拟通信，不访问个人账号。找不到浏览器时面板测试会跳过，可用 `TEST_BROWSER` 指定可执行文件。`npm run demo` 必须能启动浏览器，会重新生成 `assets/readme/` 内的演示素材和 `assets/marketplace/` 中的三张横版截图，保留图标与封面。

[发布检查](docs/release.md) · [早期设计草案](docs/design.md) · [许可文件](LICENSE)
