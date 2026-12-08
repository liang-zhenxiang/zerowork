# PRD：#615 来源包与草稿存储

父任务：`.trellis/tasks/12-07-report-composer`（设计与总体验收以父任务 `design.md` 为准）

## 目标

- `collectReportSources`：1–5 个工作区文件（docx/xlsx/pptx/pdf/md/txt），复用 `extractDocument`；单文件 ≤ 20 MiB、总 ≤ 50 MiB、文本 ≤ 40k 字符；返回稳定 source id、sha256、摘要。
- `report-drafts.js`：草稿 `reports/<id>.json` 的建/存/列/读/改/删；原子写、坏记录忽略、512 KiB 上限、id 校验。
- `normalizeReportDraft`：章节 1–12、每节至少 1 要点、每点至少 1 个真实来源 id，错误指出第几节第几点。

## 验收

- [ ] 路径拒绝面（工作区外/不存在/目录/超限/重复）
- [ ] 文本截断与 excerpt、sha256 稳定
- [ ] 草稿往返、更新、删除、坏 JSON 忽略
- [ ] 来源 id 校验（不存在 / 空数组 / 非本次 sources）
- [ ] 单测 + `lint:all` + `check:unicode`

## 非目标

RAG、网页来源、UI。
