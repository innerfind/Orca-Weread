# 发布前检查

适用于本地开发目录。下列命令不会推送 Git、创建远程仓库或向 Orca 提交版本。

## 自动检查

使用 Orca CLI、Node.js 24 和本机 Edge 或 Chrome。先确认 `orca --version` 与清单要求相符。

```sh
npm ci
npm run check
```

- `orca plugin validate .` 检查插件清单，`orca plugin check .` 补充检查可静态验证的内容。当前面板使用 HTML，界面交互由浏览器测试覆盖。
- `npm run typecheck` 重新生成本机 Orca 的类型定义，并检查源码和 TypeScript 测试。
- `orca plugin test .` 使用模拟连接检查 worker，并在独立浏览器中检查面板。确认浏览器测试没有跳过。用环境变量 `TEST_BROWSER` 可指定浏览器。
- 界面变更后执行 `npm run demo`，核对 GIF 的翻页、亮度、专注、伪装和恢复画面，并检查相对路径。演示只使用测试数据。

## 桌面端检查

```sh
orca plugin dev load .
orca plugin open local.weread-reader
orca plugin dev request . reader.status
orca plugin shot local.weread-reader
orca plugin logs local.weread-reader
```

首次加载需核对 CLI 显示的权限和来源，再运行其返回的批准命令。截图保存在 `.orca/shots/`，状态与日志可能包含个人信息。

- [ ] 首次打开能看到首页。缩到窄栏、拉宽或改变显示缩放后，等待画面更新，再验证点击位置。
- [ ] 使用自有测试账号验证扫码、书架、中文搜索、正文翻页、重开登录状态及进度同步。不要录制扫码过程。
- [ ] 切换深浅主题，调整亮度、灰度和外观重置，检查与 Orca 设置同步。
- [ ] 实测 `Alt+F`、`Esc`、`Ctrl+Alt+H`、状态栏及命令面板。伪装时检查工具栏、书名和底栏，恢复后检查输入和画面。
- [ ] 手动关闭和闲置关闭后能重开。测试网络不可用时的报错、恢复和重试。
- [ ] 在目标平台分别检查浏览器探测、退出和残留进程。未经验证的平台在 README 标明。

## 交付检查

核对 `orca-plugin.json` 版本、最低 Orca 版本、MIT 许可和 README。确认待提交文件不含私人截图、登录信息、临时目录、调试端口或账号数据，核对 Git 作者邮箱是否适合公开。

```sh
git status --short
git diff --check
git ls-files
git log -1 --format=fuller
orca plugin release-entry . --json
```

最后一条命令只读取已提交的 HEAD。工作区应干净，返回值中的 `commit` 应与 `git rev-parse HEAD` 一致。任何改动提交后都要重新生成条目，勿把旧的内容哈希用于新提交。正式发布前再核对目标插件目录的收录要求。
