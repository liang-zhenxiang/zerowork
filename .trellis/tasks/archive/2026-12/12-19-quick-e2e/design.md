# 技术设计 · 速令端到端、入口与文档

## 入口

- **命令面板**：`paletteActionEntries` 增加 `action:quick-command`（标题「打开速令浮窗」，
  关键词含速令/浮窗/快捷/quick/clipboard/剪贴板），`run` 直接调用既有
  `window.kami.quickToggle()` —— 不新增 IPC 通道，复用 #706 的切换入口。
- **设置 → 通用 → 桌面行为**：`DesktopSection` 挂载时读一次
  `window.kami.quickShortcutStatus()`，在开关列表下方渲染只读状态行
  `.desktop-shortcut-row`（不是 `<label>` 开关，不参与 `gui-tray` 对
  `.desktop-toggle-row` 的「整行可点 + 必带 input」断言）。已注册显示加速键与用法，
  不可用显示原因与替代入口（命令面板）。

## E2E 扩展（`tests/e2e/quick-command.mjs`）

- 执行断言：mock 请求体不带工具（`tools` 缺失或为空）；执行前后 `listSessions()`
  数量不变（一次性调用不进会话列表）。
- 审计断言：保存两份速记后 `auditList("file")` 有「生成速记」记录，含文件名与字数，
  且不含原文 / 结果正文。
- 无模型断言：删掉当前模型的 API Key 后再执行，界面 `.quick-error` 显示可读文案
  （模型不可用 + 去设置检查的指引），随后恢复 Key。
- 入口断言：命令面板搜「速令」能看到「打开速令浮窗」，触发后浮窗可见；设置 → 通用 →
  桌面行为出现「速令浮窗热键」状态行（已就绪或不可用 + 原因）。
- 既有 12 项检查（挂载、剪贴板预填、chips、执行、复制、保存/重名、截图、继续、停止）
  全部保留；截图在主题过渡结束后拍摄。

## 文档与变更记录

- `docs/USAGE.md`：在「文档对照台」与「会话检索」之间新增「速令浮窗」一节，
  写清入口/热键、剪贴板只读一次、动作、一次性调用边界、存入速记格式与位置、
  在对话里继续，以及边界表；命令面板表格补上「打开速令浮窗」。
- `docs/adr/ADR-0011-quick-command.md`：记录独立窗口、剪贴板边界、无工具一次性调用、
  三个结果出口与快照语义。
- `CHANGELOG.md` `[Unreleased]` 的「新增」写入用户可感知变化。

## 回滚点

文档与入口改动均为增量；revert 后浮窗仍可从主进程热键唤起，E2E 回到 #708 覆盖。
