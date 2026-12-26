# 设计 · 抽取方案存储、执行器与 IPC

## 存储

- 目录 `<workspace>/.zerowork/extractors/`，每方案一个 `<id>.json`：`{ version:1, name, description,
  instruction, fields }`；id 规则与模板同口径（Unicode 字母/数字/_/-，≤64）；坏文件/坏占位进
  `unloaded`；逐层拒绝符号链接与越界；原子写（tmp + rename）。
- API：`listExtractSchemas({cwd})`、`readExtractSchema({cwd,id})`、`saveExtractSchema(input)`、
  `deleteExtractSchema({cwd,id})`、`sampleExtractSchemas()`。
- 审计：保存/删除写 `category:"file", outcome:"allowed"`，只记文件名，不记 instruction/字段说明。

## 文档解析与作业

- 文件清单：复用对照台的目录遍历口径但扩展名集合为 `.pdf/.docx/.md/.markdown/.txt`；
  作业入参路径相对工作区，`resolveExtractionFiles` 逐段 lstat 拒绝符号链接、realpath 边界、≤20 MiB、
  普通文件、非空。
- 文本提取：`.md/.markdown/.txt` 直接读 UTF-8（去 BOM，截断 24k 字并标注）；`.docx/.pdf` 走
  `extractDocument(absPath, 1, ...)`（已有解析；pdf 扫描件/损坏返回可读错误，记该份 failed）。
- 作业对象 `{ id, workspaceDir, schema, files, status, cancelled, createdAt, abort }`；file：
  `{ index, relPath, name, ext, size, status, cells?, error?, included?: true }`；
  `cells` 在作业创建时就按 schema 字段初始化为 `{ value:"", status:"missing", evidence:"" }`，
  完成后替换为解析结果；public 状态不含 absPath/原文；事件形状同 batch docs（job/file 事件）。
- `getState(jobId, {workspaceDir})` 按工作区过滤（与 layer-style 一致）；最多保留 10 个已完成作业。
- 取消：置 cancelled + abort 当前宿主；已完成的文件保持 done 可编辑/导出；剩余标 cancelled。
- 单份失败原因带文档名；全部结束后 job.status = done/cancelled；事件日志只记 jobId/schemaId/counts/原因。
- 编辑/纳入：`updateCell` 校验 job 非 running、fieldKey 属于 schema、index 合法；`value` 截断 2000；
  写入 `{ value, status:"edited", evidence 保留, message: 原 message 或 "已手动修改" }`；`setIncluded` 设 file.included。

## 导出

- `extractExport({jobId, format, outputDir})`：
  1. 校验 job 存在且 `status !== "running"`；
  2. rows = files.filter(f => f.included !== false).map(f => ({ fileName: f.name, values: cellsToValues(f.cells) }))；
  3. `renderExtractCsv` 或 `renderExtractXlsx`（XLSX 在核心模块用 JSZip 生成最小包）；
  4. 输出目录校验同 template-runner：默认 `抽取结果`，工作区内相对目录，逐层拒绝符号链接/越界；
  5. 文件名 `buildExportFileName`（schema.name、ext、now、已有文件名集合）唯一；
  6. 写盘：CSV 用 `writeFileSync(final, text, {flag:"wx"})`；XLSX 用 `writeFileSync(final, buffer, {flag:"wx"})`；
     失败不留半成品；审计 `抽取导出：<relativePath>，<rows> 行，<bytes> 字节`；
  7. 返回 `{ ok:true, fileName, relPath, bytes, rows }`。

## IPC

- 通道名 `extract:list-files` / `extract:list-schemas` / `extract:save-schema` / `extract:delete-schema` /
  `extract:start` / `extract:state` / `extract:cancel` / `extract:update-cell` / `extract:set-included` /
  `extract:export`；PUSH `extract:event`（`extractEvent`）。
- workspace root 与 batch docs 同口径（currentBucket.cwd、临时任务目录回 no-workspace）。
- handler 用 safeExtractCall 兜底；事件日志只记标识/数量/原因；无模型门与 batch docs 一致。
