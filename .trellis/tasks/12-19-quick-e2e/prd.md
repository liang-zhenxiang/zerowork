# PRD · 速令端到端、入口与文档

子任务：`.trellis/tasks/12-19-quick-e2e/`　父任务：`12-19-quick-command`　Issue：#709

## 需求

- 命令面板动作「打开速令浮窗」；设置 → 通用 → 桌面行为显示速令热键状态（已注册 / 不可用 + 原因）
- 真实 Electron E2E（mock SSE 模型）：
  - `quickToggle` 打开浮窗，剪贴板内容预填
  - 动作执行 → 流式结果 → 无工具调用
  - 存入速记 → `速记/*.md` 含原文与结果；重名 `（2）`；审计有记录且不含正文
  - 无模型/失败状态可读
- 文档 `docs/USAGE.md` 新增「速令浮窗」：入口与热键、动作、剪贴板边界、速记格式、在对话里继续、不该用的场景
- CHANGELOG `[Unreleased]`；必要时 ADR（一次性调用与剪贴板边界）
- `lint:all`、`check:unicode`、构建与产物契约全绿

## 验收

- [ ] E2E 至少覆盖「唤起→预填→执行→保存」与重名不覆盖
- [ ] 主窗口热键与既有会话回归通过
- [ ] 文档写清剪贴板只读一次与不后台监听

## 入手位置

命令面板与设置（`src/renderer/src/app.js`）、`tests/e2e/quick-command.mjs`、`docs/USAGE.md`、`docs/adr/`、`CHANGELOG.md`。
