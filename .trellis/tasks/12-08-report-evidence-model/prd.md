# PRD：#628 成稿证据模型与引用校验

父任务：`.trellis/tasks/12-08-report-evidence`（算法与边界以父 design.md 为准）

## 目标

- 草稿 schema v2：每点 `evidence: [{sourceId, quote}]`，1–3 条，引文规范化后 8–300 字符。
- `report-evidence.js`：规范化（CRLF/零宽/NFKC/空白折叠）与按指定来源做子串匹配。
- 旧草稿（无 schemaVersion/evidence）读回为 v1 + 空证据，可继续读/生成。
- 证据结构校验与来源 id 必须在 `sourceIds` 内。

## 验收

- [ ] 规范化与命中/不命中/跨来源/长度边界单测
- [ ] 旧草稿兼容与 v2 往返
- [ ] 反向验证：去掉子串匹配 → 用例变红
- [ ] lint / unicode / daemon-graph

## 非目标

工具/UI/生成附录（后续 Issue）。
