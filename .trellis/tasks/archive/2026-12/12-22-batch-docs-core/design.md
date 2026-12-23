# 技术设计 · 批量文档模型、提示词与差异

## 范围

本轮只做**纯逻辑与文件系统校验**（不 import Electron、不启动模型）；执行器与 IPC 在 #736。

## 模块 `src/main/daemon/batch-docs-core.js`

### 常量 / 原因闭集

- `BATCH_MODES = ["rewrite", "report"]`
- `BATCH_EXTENSIONS = [".docx", ".md", ".markdown", ".txt"]`
- `BATCH_MIN_FILES = 2`、`BATCH_MAX_FILES = 30`
- `BATCH_MAX_FILE_BYTES = 2 * 1024 * 1024`（与 `doc-compare` 的 `maxTextBytes` 一致）
- `BATCH_REASONS`（closed set）：`invalid-mode`、`invalid-selection`、`too-few`、`too-many`、
  `duplicate`、`unsupported-ext`、`outside-workspace`、`symlink`、`missing`、`too-large`、
  `empty-instruction`、`empty-file`、`empty-output`、`invalid-output`、`stale` 等

### 请求与文件校验

- `normalizeBatchRequest({ workspaceDir, paths, mode, instruction })`（纯）：
  - mode 必须是 `rewrite` / `report`；paths 必须是 2–30 个、去重后仍满足、相对路径、
    无 `..` 越界片段、无 NUL、扩展名在白名单；`instruction` 非空（自定义指令）；
  - 返回 `{ ok:true, request:{...} }` 或 `{ ok:false, reason, message }`。
- `resolveBatchFiles({ workspaceDir, paths })`（用 node:fs，仍可在 vitest 临时目录测）：
  - 对每份：`resolve(workspaceDir, rel)` 后在 workspace 真实路径内（realpath 防线）、
    拒绝符号链接（路径上任何一段或目标文件）、必须是普通文件、≤ 2 MiB、非空；
    读取 SHA-256（`sha256File`）供过期判据与去重；
  - 任一份不合规即整体失败（`{ ok:false, reason, message }` 指出哪一份与原因），
    返回 `{ ok:true, files:[{ relPath, absPath, name, ext, size, mtimeMs, sha256 }] }`。

### 提示词与输出

- `buildBatchFilePrompt({ mode, ext, relPath, text, truncated, instruction })`：
  - 指令来自调用方预先组装好的文本（自定义指令；若来源是 Playbook，由上层先用
    `composePlaybookRun` 得到 prompt 再传入）；
  - `rewrite` + `.md/.markdown/.txt`：要求「只输出改写后的完整正文，不要解释与代码围栏」；
  - `rewrite` + `.docx`：要求「只输出完整 HTML 文档（`<html><body>…</body></html>`）」，
    用于经 docx 引擎生成**新文件**；
  - `report`：要求「用 Markdown 输出审阅/提取结果，不要解释与代码围栏」；
  - 附文档路径与原文；`truncated` 时在原文前后明确写明「原文过长，仅提供前 N 字」，
    不静默截断。
- `normalizeBatchOutput(raw, { mode, ext })`：
  - 去掉与整段匹配的外层代码围栏（``` / ```markdown / ```html）、统一换行、trim；
  - 空输出 → `empty-output`；`rewrite` + docx 输出不像 HTML（不含 `<` 与 `>`）→ `invalid-output`
    并说明原因；其余模式不强制 markdown 校验（只 trim）。
  - 返回 `{ ok:true, text } | { ok:false, reason, message }`。
- `diffTexts`（在 `doc-compare.js` 补一个导出，复用现有分段/内联 diff/统计）：
  - 输入 `{ leftText, rightText, leftName?, rightName?, limits? }`，返回与对照台一致的
    `{ identical, truncated, stats, rows, limits }`；没有截断与预算超限时结果稳定。
  - `batch-docs-core.js` 暴露 `previewDiff({ mode, ext, originalText, outputText })`：
    - `report`：左侧原文、右侧输出（按文本）；
    - `rewrite` + docx：左侧原文、右侧把 HTML 粗转为文本（去标签、解码常见实体、折叠空白）
      供差异展示（真实写盘仍是 HTML）；
    - `rewrite` + md/txt：左原文、右输出。
- `isStale({ snapshotSha256, currentSha256 })` → boolean（大 crypto 比较；空快照视为 stale）。
- `uniqueRewriteDocxPath(absDocxPath)` → 同目录 `<名>（改写）.docx`，重名 `（2）`、`（3）`…
- `uniqueReportPath(workspaceDir, now)` → `批量审阅-YYYYMMDD-HHmm.md`，重名 `（2）`…
- `renderBatchReportMarkdown({ cwd?, mode:"report", instruction?, files, now? })`：
  - 标题、生成时间、指令摘要（不含用户输入正文？指令本身可展示，不含文档正文）、逐文件分节
    （文件名、状态、错误或结果正文、截断说明）、汇总统计；无结果文件时也如实写出。
- `formatBatchCounts(files)` 小工具（done/failed/accepted/rejected/stale）。

## 差异复用（改 doc-compare.js 的最小改动）

把 `buildResult(leftSource, rightSource, limits)` 的输入可接受纯文本来源（`text`、`name`、`size`、
`sha256`、`truncated`）；新增导出 `diffTexts`，`compareDocuments` 行为不变。
单测在 `tests/unit/batch-docs-core.test.mjs` 里覆盖 `diffTexts` 相同/增删改/超限降级。

## 测试

- `tests/unit/batch-docs-core.test.mjs`：请求校验（数量/重复/扩展名/越界/空指令）、
  `resolveBatchFiles`（工作区边界/符号链接/过大/空文件/中文路径/哈希）、提示词三形态与截断说明、
  输出规范化（围栏/空/html 判定）、`previewDiff`（md 改写、docx HTML 去标签、report）、
  `isStale`、`uniqueRewriteDocxPath` / `uniqueReportPath` 重名、报告 Markdown。
- 不启动 Electron、不调用真实模型；`resolveBatchFiles` 用临时目录夹具。

## 回滚点

新增模块 + `doc-compare.js` 增一个导出；revert 后对照台行为不变。
