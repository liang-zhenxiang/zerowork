# 执行清单：成稿 v2（v0.37.0）

> 四个 Issue、四个分支、四个 PR，按依赖顺序。每个 Issue 开工前确认没有他人分支/PR。

## #628 证据模型与引用校验

- [ ] 新增 `src/main/daemon/report-evidence.js`：`normalizeQuote` / `verifyEvidence`（纯函数，接收 texts）
- [ ] `report-drafts.js`：schemaVersion、evidence 结构校验、旧草稿补空证据、引文长度
- [ ] 单测：规范化、命中/不命中、跨来源、长度、旧草稿
- [ ] 反向验证：去掉子串校验 → 用例变红

## #629 工具 v2 与打磨

- [ ] `report_draft-tool.js`：evidence 入参 → 重新读来源 → 哈希/证据校验
- [ ] 新增 `report-revise-tool.js` + `reviseReportDraft`（版本快照、最多 5 个）
- [ ] 用户会话 / 子代理注册
- [ ] 单测：错误证据、哈希变化、版本递增/上限、旧草稿修订
- [ ] `check:daemon-graph`

## #630 工作台证据、打磨与版本

- [ ] `report-composer-core.js`：证据文案、证据缺失汇总、版本选择、打磨可用性
- [ ] `ReportComposerView`：证据块、打磨输入与轮询、版本下拉/预览/恢复
- [ ] CSS：证据块、版本、打磨条
- [ ] 单测 + e2e（证据、打磨、版本）
- [ ] UI/UX subagent 评审并迭代，亮/暗截图

## #631 证据附录、端到端与文档

- [ ] `report-compose.js`：证据摘录附录（转义、截断、按章节）
- [ ] e2e：打磨一次 → 版本 +1 → 生成 docx 含证据 → 恢复旧版本再生成
- [ ] USAGE / ADR-0008 / CHANGELOG `[Unreleased]`
- [ ] 全量：`npm test`、`lint:all`、`check:unicode`、`build`、`test:gui:report-composer`

## 合并顺序与回滚

1. #628 合并后 #629 rebase；#630 依赖 #629；#631 最后。
2. 合并前序 PR 时**不要删 base 分支**，避免依赖 PR 被 GitHub 自动关闭（#620 的真实事故）。
3. 每步独立可回滚：证据校验不改变旧草稿读取；版本模型只在打磨时写入；附录只在有证据时出现。
