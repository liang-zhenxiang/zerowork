# 技术设计 · 速令浮窗壳与全局热键

## 常量与 IPC

`src/shared/ipc.js`：

- `DEFAULT_QUICK_SHORTCUT = "Shift+Alt+Q"`（与 `DEFAULT_GLOBAL_SHORTCUT = "Shift+Alt+W"` 不冲突）
- `INVOKE.quickToggle`（main）：显示/隐藏浮窗
- `INVOKE.quickShortcutStatus`（main）：`{ kind:"registered"|"failed"|"unsupported", accelerator, reason? }`
- `INVOKE.quickClipboardRead`（main）：`{ text }` —— 只在浮窗调用时读当前剪贴板
- `PUSH.quickClipboard`：唤起时 main 推给浮窗 `{ text }`（只读一次）

preload 增加：`quickToggle()`、`quickShortcutStatus()`、`quickClipboardRead()`、`onQuickClipboard(cb)`。

## 纯决策模块 `src/main/quick-window.js`

```js
QUICK_WINDOW_SIZE = { width: 560, height: 420 }
computeQuickBounds({ cursor, display, size }) -> { x, y, width, height }
  // 光标右下偏移 12px，夹在 display.workArea 内；无 cursor 时居中
decideQuickToggle({ visible, focused }) -> "hide" | "show"
quickShortcutStatus({ platform, accelerator, register }) -> { kind, accelerator, reason? }
```

- 平台仅 win32/darwin；其余 `unsupported`
- register 返回 false 或抛错 → `failed`，不抛到调用方
- 单测直接 import（不碰 Electron）

## 主进程接线（`src/main/index.js`）

- 懒创建 `quickWindow`：`frame:false, alwaysOnTop:true, skipTaskbar:true, resizable:false, show:false`，
  尺寸 `QUICK_WINDOW_SIZE`，webPreferences 与主窗口一致（同一 preload、contextIsolation、
  sandbox、无 nodeIntegration）；加载同一渲染入口并附 `?mode=quick`
- 全局热键 `Shift+Alt+Q` 注册 → `toggleQuickWindow()`：
  - `decideQuickToggle`：可见且聚焦 → `hide()`；否则定位到光标附近 → `show()` + `focus()`
  - 每次「显示」时 `clipboard.readText()` 读一次并 `webContents.send(PUSH.quickClipboard, {text})`
  - 不做任何后台读取/轮询/落盘
- `quickWindow.on("blur", () => quickWindow.hide())`
- 注册失败：状态记为 failed，`appendMainEventLog({kind:"global_shortcut", event:"quick_register_failed", accelerator})`；
  应用照常启动
- `quickToggle` IPC（MAIN_HANDLED）：供命令面板/托盘/E2E 调用；未创建时创建再切换
- 退出（will-quit / dispose）：注销热键并销毁窗口
- `quickClipboardRead` IPC：仅读 `clipboard.readText()`，不写日志

## 渲染层占位

#706 不实现浮窗界面（#708 负责）：窗口加载 `?mode=quick`，在 #708 落地前会显示主界面；
子任务边界如此，合并顺序保证 #708 紧随其后。

## 测试

- `tests/unit/quick-window.test.mjs`：bounds 夹取（四边/多屏/无光标居中）、toggle 决策、
  shortcut 状态（成功/占用/异常/平台不支持）、默认热键不与主窗口冲突
- 构建与既有主窗口热键逻辑回归（`npm run build`、已有 GUI 冒烟）
