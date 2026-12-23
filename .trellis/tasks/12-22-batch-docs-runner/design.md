# 技术设计 · 批量文档执行器、接受写回与 IPC

## 模块 `src/main/daemon/batch-docs-runner.js`

### 依赖注入 `createBatchRunner(deps)`

`{ getModelKey, getCatalog, getThinkingLevel, resources, isTempCwd, createHost?, extractDocument?,
ensureRuntime?, convertDocx?, defaultRuntimeOptions?, engineDir?, homeDir?, recordVersion?, run?,
audit?, pushEvent?, reportError?, timeoutMs?, now? }`

- 缺省走 `SessionHost.create` / `doc-extract.extractDocument` /
  `runtimes.ensurePythonRuntime` + `defaultPythonRuntimeOptions` / `doc-extract.convertHtmlToDocx` /
  `version-store.recordVersion` / `writeAuditRecord`；测试全部可注入。
- 一次性无工具调用：`toolsOverride: []`、`extensions: []`、`inMemorySession: true`，
  并 `host.markCompareRun(modelKey)`；不进侧栏/历史/统计。
- 每份文件一个独立临时宿主（与 quick/compare 同款），顺序执行（确定性、易取消、易测）；
  单文件超时默认 120s；取消时 abort 当前宿主且不再发起下一份。
- 同一时刻只允许一个 `running` 作业：`start` 遇到 running 返回
  `{ ok:false, reason:"busy", message }`；已完成的作业保留在 `jobs` Map（最多 10 个，淘汰最旧），
  供继续 accept/reject/export。

### 作业状态

```
job = {
  id: "batch-<seq>", workspaceDir, mode, instruction,
  createdAt, status: "running"|"done"|"cancelled",
  files: [{
    index, relPath, name, ext, size, mtimeMs, sha256,
    status: "queued"|"running"|"done"|"failed"|"cancelled"|"accepted"|"rejected"|"stale",
    originalText?, truncated?, truncatedReason?, totalPages?,
    resultText?, diff?, error?, staleReason?,
    acceptedPath?, acceptedAt?, rejectedAt?
  }]
}
```

公开状态（`publicJob`）不暴露 `workspaceDir` 绝对路径（只给 `relPath` / `acceptedPath` 相对工作区；
报告导出返回 `fileName` 与 `relPath`；需要时另给 `workspaceRoot` 供界面显示）。

### `start(input)`

1. `normalizeBatchRequest({ workspaceDir, paths, mode, instruction })` 校验（2–30 份/路径/模式/指令）；
2. `resolveBatchFiles({ workspaceDir, paths })`（工作区边界/符号链接/2MiB/非空/SHA-256）；
   任一失败原样返回；
3. 模型门（与 quick/automation 同口径）：无模型 / 不可用 / catalog 错误在创建作业前返回
   `{ ok:false, reason, message }`；
4. 创建作业并立即返回 `{ ok:true, jobId, job: publicJob }`；后台循环逐份：
   - 若已取消 → 剩余标 `cancelled` 并结束；
   - 读取原文：`.md/.markdown/.txt` 读 UTF-8（去 BOM，超过 `MAX_CHARS` 截断并标 `truncated`）；
     `.docx` 调 `extractDocument(absPath)`（失败 → 该文件 `failed` 可读 error，继续下一份）
   - `buildBatchFilePrompt` → 临时宿主一次性调用（流式 delta 不需要落 UI；只保存最终文本）
   - 超时判在 cancelled 之后（同 quick）；`normalizeBatchOutput`；失败记 `failed` + error；
   - 成功：存 `resultText`、`previewDiff({mode, ext, originalText, outputText})`、标 `done`；
   - 每步推事件 `{type:"file", jobId, index, file: publicFile}` 与作业级 `{type:"job", jobId, status, counts}`；
   - 全部结束：作业 `done` 或 `cancelled`，推作业事件。
5. 取消：`cancel(jobId)` → 置 `cancelled`、abort 当前宿主；已完成的文件结果仍可审阅/接受/拒绝。

### `accept` / `reject`

- 入参 `{ jobId, index?, all? }`；目标状态必须是 `done`（`failed`/`cancelled`/`stale` 不可接受，
  已 `accepted`/`rejected` 幂等返回或给出可读拒绝）。
- **report 模式**：accept 只把状态标 `accepted`（不写任何文件），reject 标 `rejected`；
  导出仍基于已完成结果。
- **rewrite 模式 accept**：
  1. 用 `resolveBatchFiles` 对单路径复核（仍在工作区、无符号链接、普通文件）并重算 SHA-256；
     文件缺失 → `stale`；哈希 ≠ 作业快照 → 标 `stale` + `staleReason`，返回
     `{ ok:false, reason:"stale", message }`，**不写盘**；
  2. `.md/.markdown/.txt`：
     - 先 `recordVersion({ path: absPath, content: currentText, at: now, sessionId? })`；
       若 `recorded !== true`（跳过/失败）→ 拒绝写回并说明（「没有回滚兜底的改动不该发生」）；
     - 同目录临时文件（`wx`）+ `renameSync` 原子写回；失败清理临时文件；
     - 成功：`audit(file, allowed, "批量改写：<relPath>，<bytes> 字节")`，标 `accepted`，
       `acceptedPath = relPath`；**不写正文进审计**；
  3. `.docx`：
     - 先 `ensureRuntime(...)`；未就绪返回可读错误（引导到设置 → 内置运行时），不改任何文件；
     - 输出路径 `uniqueRewriteDocxPath(absPath)`（接受时现算，避开并发新增文件）；
     - 把 `resultText`（HTML）写进工作区临时 `.batch-<rand>.html`，调 `convertDocx`
       （参数同 doc-compare-export：`{ python, engineDir, inputPath, outputPath, options:{pageSize:"A4"} }`）；
     - 失败/超时/产物缺失或为空 → 清理临时 HTML 与空/半成品，返回可读错误；原 `.docx` 不动；
     - 成功：`audit(file, allowed, "批量改写：<relPath> → <新文件名>，<bytes> 字节")`，标 `accepted`，
       `acceptedPath = relative(workspaceDir, outputPath)`。
- `all: true`：逐份执行并返回 `{ ok:true, results:[{index, ok, reason?, message?, acceptedPath?}] }`；
  单份失败不影响其它份（过期/失败逐份报告，不整体回滚其它已接受文件）。
- `reject`：只改状态为 `rejected`（不碰磁盘；已接受不可撤回——文件历史里有旧版）。

### `exportReport({ jobId })`

- 仅 `report` 模式；作业需有至少一份 `resultText`（否则 `{ok:false, reason:"empty-report", message}`）；
- `renderBatchReportMarkdown({ files, instruction, now })` → `uniqueReportPath(workspaceDir, now)` → 临时文件+rename 原子写；
- `audit(file, allowed, "导出批量审阅报告：<fileName>，<bytes> 字节")`；
- 返回 `{ ok:true, path: relPath, fileName, bytes }`；重名追加 `（2）`。

### 公开状态与事件

- `getState(jobId?)` → `{ ok:true, job: publicJob | null, jobs: [{id, status, createdAt, mode, total}], activeJobId? }`
- 事件 `PUSH.batchDocsEvent`：
  - `{ type:"file", jobId, index, file: publicFile }`
  - `{ type:"job", jobId, status, counts: formatBatchCounts(files) }`
- publicFile：`{ index, relPath, name, ext, size, status, truncated?, truncatedReason?, error?,
  staleReason?, resultText?, diff?, acceptedPath?, acceptedAt?, rejectedAt? }`（不含 absPath/originalText）

## IPC（`shared/ipc.js` / `preload/index.js` / `session-files.js`）

- 工作区根：`currentBucket.cwd` 非空且非临时任务目录；否则 `no-workspace` 失败（与 playbook 同口径）。
- `batchDocsListFiles` → `listComparableFiles(root)`（`.docx/.md/.txt`，非符号链接，深度/数量上限原样透出）
- `batchDocsStart` → 入参 `{ paths, mode, instruction?, playbook?: { id, inputs } }`：
  若给 `playbook`，先用 `composePlaybookRun({ cwd: root, id, inputs })` 得到 prompt 作为
  `instruction`；再调 runner.start；返回 `{ ok:true, jobId, job }`
- `batchDocsState` → `{ ok:true, job, jobs, activeJobId? }`（入参 `{ jobId? }`）
- `batchDocsCancel` → `{ ok:true }` / `{ ok:false, reason:"not-found", message }`
- `batchDocsAccept` / `batchDocsReject` → 入参 `{ jobId, index?, all? }`；透传 runner 结果
- `batchDocsExport` → 入参 `{ jobId }`；透传 runner 结果
- 所有 handler 用 `safeXxx` 兜底，失败 `{ ok:false, reason, message }` 不抛到渲染层；
  `preload` 暴露同名方法；`PUSH.batchDocsEvent` 加 `onBatchDocsEvent(cb)` 返回取消订阅。

## 测试

`tests/unit/batch-docs-runner.test.mjs`（假 `createHost` / 假 extract / 假 convert / 假 runtime / 临时目录）：
- 无模型 / 不可用 / busy 拒绝；start 后台执行逐份状态与事件；一份提取/模型失败不影响其它；
- 取消（不再发起下一份、当前 abort）；单文件超时；
- accept md：先 recordVersion 再原子写、审计不含正文；recordVersion 未记录则拒绝写；
- 哈希变化 → stale 且不写；reject 不碰盘；重复 accept/reject 行为；
- accept docx：生成带重名编号的新文件、原文件不动、runtime 未就绪失败无残留、转换失败清理；
- report 模式 accept 不写文件；exportReport 写 Markdown 到工作区、重名编号、审计；
- `listBatchFiles` 薄封装（若抽到模块）用临时目录覆盖。
