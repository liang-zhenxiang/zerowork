# 技术设计 · 全局速令浮窗

## 进程与窗口

```
main（index.js）
  ├─ globalShortcut（默认 Shift+Alt+Q）→ toggle 浮窗
  ├─ quickWindow：BrowserWindow（frameless / alwaysOnTop / skipTaskbar / 约 560×420）
  │    └─ 加载同一 renderer 入口，URL 带 ?mode=quick
  ├─ 唤起时 clipboard.readText() → IPC 事件推给浮窗（只在唤起时读一次）
  └─ IPC 转发：quick* 通道由 main 处理或转发 daemon（沿用现有 ipcMain 批量转发）
daemon（session-files.js）
  ├─ quickRun / quickCancel：一次性无工具模型调用（参考 compare.js 的列）
  └─ quickSaveNote：写工作区 速记/…md + 审计
renderer
  └─ app.js 按 ?mode=quick 挂载 QuickCommandView（不渲染侧栏/主界面）
```

## IPC 契约

- `INVOKE.quickToggle`（main）：显示/隐藏浮窗（命令面板 / 托盘 / E2E 用）
- `INVOKE.quickShortcutStatus`（main）：`{ kind:"registered"|"failed"|"unsupported", accelerator, reason? }`
- `INVOKE.quickClipboardRead`（main）：仅在浮窗唤起后主动读取当前剪贴板文本（返回 `{text}`）
- `INVOKE.quickRun`（daemon）：入参 `{ text, action, instruction? }` → 受理返回 `{ runId }`；
  流式事件经 `PUSH.quickEvent`（`{ runId, type:"delta"|"done"|"error", text?, message? }`）
- `INVOKE.quickCancel`（daemon）：`{ runId }`
- `INVOKE.quickSaveNote`（daemon）：`{ text, result, action }` → `{ ok:true, path, bytes }`
  或 `{ ok:false, reason, message }`

## 一次性调用

- 复用 `compare.js` 的「只问答、不挂工具」模式：每轮一个临时 SessionHost，
  不写会话列表、不计入统计；完成后 dispose
- 提示词由纯函数构造：动作模板 + 用户原文；输入上限 20,000 字符、输出展示上限 20,000 字符
- 取消：调用现有 abort 路径并 dispose；超时保护沿用运行超时
- 无可用模型 / 模型不可用：可诊断错误（与 compare 同口径）

## 存入速记

- 目录：`<任务工作目录>/速记/`
- 文件名：`YYYY-MM-DD HHmm <动作>-<首行清洗>`（≤ 40 字，非法字符替换）；重名 `（2）`
- 内容：Markdown，含动作、时间、原文、结果；不写任何系统路径/模型 key
- 写盘前 `validateWorkspacePath(cwd)`；写一条 `file` 类审计（文件名/动作/字数，不记正文）

## 剪贴板与安全

- 只在浮窗唤起时读一次剪贴板；不注册后台监听、不落盘历史
- 浮窗与主窗口共用 preload 与 CSP；`contextIsolation: true`、`nodeIntegration: false`、
  `sandbox` 沿用主窗口设置；不加载远程内容
- 热键注册失败不炸启动：记录状态 + 主进程事件日志，界面显示「热键不可用」
- 浮窗关闭/失焦只隐藏，不销毁（避免反复重建）；退出时注销热键并销毁窗口

## 风险

| 风险 | 处置 |
| --- | --- |
| 热键被占用 | 状态 failed + 原因；不阻塞启动；设置/浮窗可见 |
| 剪贴板含敏感信息 | 只在唤起时读；不写日志；结果落盘仅由用户点「存入速记」触发 |
| 一次性调用泄漏会话 | 不写会话列表/统计；完成后 dispose；取消可中止 |
| 浮窗抢焦点/不消失 | 失焦与 Esc 隐藏；E2E 验证 |
| 双窗口共用渲染包 | 按 `?mode=quick` 分支挂载；主界面不渲染；构建产物契约不变 |
