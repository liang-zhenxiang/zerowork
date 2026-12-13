# PRD · 审阅单导出与端到端

子任务：`.trellis/tasks/12-13-doc-compare-export/`　父任务：`12-13-doc-compare`　Issue：#669

## 目标

把对照结果、AI 解释与出处汇成一份可交付的 `.docx` 审阅单，并用端到端测试把
整条链路钉住。

## 需求

- 导出 `.docx`：标题、两侧来源（文件名 / sha256 / 时间）、统计、
  逐条变更（左右原文）、AI 解释与引用、生成时间
- 确定性：同一输入重复导出一致（除生成时间）；文件名非法字符处理；
  重名 `（审阅单 N）` 不覆盖
- 写审计事件；不写正文
- E2E：两份 docx 夹具 → 打开对照台 → 高亮/统计/导航 → mock 模型生成带引用解释
  → 导出并重新解析校验
- GUI 截图：浅色/深色各一张，含高亮与解释引用
- 文档：`docs/USAGE.md` 新增「文档对照台」；必要时 ADR；CHANGELOG `[Unreleased]`

## 验收

- [ ] 导出的 docx 能被 officeparser 重新读出，关键字段齐全
- [ ] 重名导出不覆盖已有文件
- [ ] 审计有导出事件、无正文
- [ ] E2E 与 GUI 测试真实启动 app 并通过
- [ ] 文档写清与文件历史、修订审阅台的分工
- [ ] `npm run lint:all`、`check:unicode` 通过

## 入手位置

`src/main/daemon/doc-compare-export.js`（复用 `report-compose.js` 的 docx 渲染与命名）、
`src/shared/ipc.js`、`preload`、`tests/e2e/doc-compare.mjs`、`docs/USAGE.md`、
`docs/adr/`、`CHANGELOG.md`。
