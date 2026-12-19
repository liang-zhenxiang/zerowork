# PRD · 速令浮窗壳与全局热键

子任务：`.trellis/tasks/12-19-quick-shell/`　父任务：`12-19-quick-command`　Issue：#706

## 需求

- 全局热键默认 `Shift+Alt+Q`（与 `Shift+Alt+W` 主窗口唤起不冲突）切换浮窗
- 浮窗：无边框、置顶、不占任务栏、约 560×420；失焦或 Esc 隐藏；再次热键切换
- 只在唤起时读剪贴板文本一次并推给浮窗；不做后台监听、不写日志
- 复用现有渲染入口（`?mode=quick`）；沿用 CSP / contextIsolation / 无 nodeIntegration；不加载远程内容
- 热键注册失败不炸启动：状态 failed + 原因 + 主进程事件日志；浮窗/设置可见
- 退出时注销热键并销毁窗口；提供 `quickToggle`、`quickShortcutStatus`、`quickClipboardRead` IPC
- 非 Windows/macOS 标记不可用并说明原因
- 纯决策（窗口显示/隐藏、热键状态）抽模块单测

## 验收

- [ ] 默认热键注册成功/被占用两种状态可区分且不抛未捕获异常
- [ ] 浮窗显示在光标附近或屏幕中央，失焦/Esc 隐藏
- [ ] 剪贴板读取只发生在唤起路径（有单测/日志断言）
- [ ] 主窗口 `Shift+Alt+W` 回归不受影响

## 入手位置

`src/main/index.js`、可能新增 `src/main/quick-window.js`、`src/shared/ipc.js`、`src/preload/index.js`、`tests/unit/quick-window.test.mjs`。
