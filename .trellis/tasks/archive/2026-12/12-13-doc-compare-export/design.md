# 技术设计 · 审阅单导出与端到端

## 导出（`doc-compare-export.js`）

`exportCompareReview(id, options)`：

1. `readCompareRecord(id)`；不存在 → 可诊断错误（提示重新对照）
2. `buildReviewHtml(record, { now })`：纯字符串、全量转义
   - 标题「文档对照审阅单」、生成时间
   - 两侧来源表：文件名、大小、sha256
   - 统计 `+N −M ~K`；截断说明（若有）
   - 差异表：每条 hunk 一行，左/右原文，行首标记 `− / + / ~`
   - AI 变更说明：summary、时间、引用（hunkId · 侧 · quote）
3. `uniqueReviewPath(cwd)`：`文档对照审阅单.docx`、`文档对照审阅单（2）.docx`……
   —— 固定标题保证确定性，编号保证不覆盖
4. `ensure` 内置运行时 → 临时 HTML → `convertHtmlToDocx` → 校验文件存在且非空
5. 成功写审计：`生成文档对照审阅单（cmp-…）：文件名，N 个差异块 / M 条说明`；
   失败写失败审计；**不写正文**
6. 返回 `{ type:"doc_compare_export_result", path, bytes, hunkCount, explanationCount }`

测试注入：`ensure` / `convert` / `dir` / `now` / `onAudit`，单测不依赖真实 Python。

## 确定性

同一记录重复导出：HTML 除「生成时间」外完全一致；文件名按编号递增，内容不覆盖。
不做随机 id 进正文，不把临时路径写进文档。

## IPC / UI

- `INVOKE.docCompareExport`：入参 `{ id }`，handler 用 `currentBucket.cwd`、
  `join(getResourcesDir(),"docx-engine")`、`homedir()`（与 composeReportDraft 同款）
- 对照台 header 增加「导出审阅单」mini 按钮（有 compareId 才显示）；
  导出中禁用；成功 `onToast("已导出：文件名")`；失败 `onToast(message, "warn")`
- 不自动打开文件；与成稿工作台「生成后显示文件名」的口径一致

## E2E

在 `tests/e2e/doc-compare.mjs` 增加：

- Python 运行时未就绪 → `h.skip`（与 report-composer 同款），不算失败
- 生成解释后点导出 → 等待 `文档对照审阅单.docx`
- JSZip 解 `word/document.xml` 拼文本，断言：标题、两侧文件名、统计、
  至少一条差异原文、解释 summary 与引用
- 再点一次 → 出现 `（2）` 文件，第一份仍在

## 文档

`docs/USAGE.md` 新增「文档对照台」：三个入口、支持格式、统计/导航/折叠、
AI 说明的核验规则、审阅单导出、与文件历史/修订审阅台的分工，以及
「不做格式级差异 / 不自动合并 / 不做 PDF/xlsx/pptx」四条边界。
