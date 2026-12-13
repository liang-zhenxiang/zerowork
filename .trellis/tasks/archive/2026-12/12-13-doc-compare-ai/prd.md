# PRD · 可核验的 AI 变更解释

子任务：`.trellis/tasks/12-13-doc-compare-ai/`　父任务：`12-13-doc-compare`　Issue：#668

## 目标

让模型解释「这次改动实质是什么」，但每条结论都必须能落到对照结果的原文上；
编造或改字的引用一律拒绝。

## 需求

- 对照记录落盘：`config/doc-compares/<id>.json`，含两侧来源、sha256、hunks；最多 20 条
- 工具 `doc_compare_read(id)`：只读返回差异块，块带稳定 id 与两侧原文
- 工具 `doc_compare_explain(id, summary, citations)`：
  - summary 非空、≤ 2000 字
  - citation `{hunkId, side, quote}`，quote 8–300 字
  - 归一化后必须逐字出现在该 hunk 该侧原文；否则整体拒绝并指出第几条
  - 保存时间、模型（若可得）、引用；最多 20 条解释
- 界面：解释面板、引用点击跳转高亮、空态「还没有解释」
- 工具声明只读；审计只记「生成了对照说明」，不记正文
- 单测：命中、改字拒绝、跨侧错误、超限、坏 JSON、旧记录

## 验收

- [ ] 引用被润色/改动一个字即拒绝，记录不落盘
- [ ] 解释面板能刷新并显示已保存解释
- [ ] 点击引用跳到对应 hunk 并高亮该侧原文
- [ ] 无模型/模型不调工具时显示空态，不伪造
- [ ] `resources/modes/craft.md` 白名单包含两个新工具
- [ ] 大记录读取有上限，损坏当空

## 入手位置

`src/main/daemon/doc-compare-store.js`、`doc-compare-tools.js`、
`report-evidence.js`（复用归一化与核对思路）、`session-files.js`、
`resources/modes/craft.md`、`app.js`、`app.css`、`tests/unit/doc-compare-tools.test.mjs`。
