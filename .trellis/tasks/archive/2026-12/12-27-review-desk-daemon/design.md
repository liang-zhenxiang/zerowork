# 设计 · 审阅规则包存储、执行器与 IPC

## 规则包存储（review-rulesets.js）

- 目录 `<工作区>/.zerowork/review-rules/`，文件 `<id>.json`，内容 `{ version:1, name, description,
  instruction, rules }`；id 校验 / 清理 / 重名编号与 `extract-schemas.js` 同口径（但独立模块，避免耦合）。
- API：`listReviewRulesets({ cwd })`、`readReviewRuleset({ cwd, id })`、`saveReviewRuleset(input, options)`、
  `deleteReviewRuleset({ cwd, id }, options)`、`sampleReviewRulesets()`；并导出
  `REVIEW_RULESET_REASONS`、`isValidReviewRulesetId` 等供测试使用。
- 列表 / 读取必须经 `inspectStore` 检查 `.zerowork`、`review-rules` 与目标文件；目标文件为符号链接、
  越界、非普通文件拒绝；坏 JSON / 校验失败进 `unloaded` 并带可读原因。目录不存在时列表返回空、不创建目录；
  保存时才确保目录存在（`mkdirSync` 后再检查符号链接）。
- 保存校验用核心 `normalizeReviewRuleset`；id 合法但不存在则新建；显式 id 存在即更新；新建未传 id 时由
  名称派生（Unicode 字母 / 数字 / `_` / `-`，空回落「审阅规则包」，重名追加 `-2`…）。
- 示例 `sampleReviewRulesets()` 返回深拷贝：
  - `contract`「合同风险审阅」：payment_terms 付款条款 high、liability 违约责任 high、
    termination 解除条件 medium、dispute 争议管辖 medium、missing_clause 必备条款缺失 high；
  - `official`「公文规范审阅」：typo 错别字与标点 medium、date_number 日期与数字格式 low、
    appellation 称谓与抬头 medium、elements 公文要素 high。
- 审计只写 `审阅规则包保存：<id>.json` / `审阅规则包保存：<id>.json（更新）` / `审阅规则包删除：<id>.json`。

## 文件与作业（review-runner.js）

- `listReviewFiles` 复用 `doc-compare-sources.js` 的目录遍历（传 `extensions: [".pdf",".docx",".md",".markdown",".txt"]`）。
- `resolveReviewFiles`：1–20 份、相对路径（拒绝绝对路径 / 盘符 / NUL / `..`）、逐层 lstat 符号链接拒绝、
  普通文件、≤20 MiB、非空、realpath 边界；文本文件拒绝纯空白；错误消息带文件相对路径。
  reason：`invalid-selection` / `too-many` / `duplicate` / `unsupported-ext` / `outside-workspace` /
  `symlink` / `missing` / `too-large` / `empty-file` / `read-failed`。
- `createReviewRunner(deps)` 与 `extract-runner.js` 同构（可选注入 `getModelKey` / `getCatalog` /
  `getThinkingLevel` / `resources` / `createHost` / `extractDocument` / `audit` / `pushEvent` /
  `reportError` / `timeoutMs` / `now` / `maxChars`）：
  - `start` 校验顺序：规则包规范化（含追加 `instruction`，超长 invalid-ruleset）→ activeJob 检查 →
    resolveReviewFiles → 模型门 → 再查 activeJob → 建 job（status running、files queued、findings []）；
  - `runJob`：逐份 loadSource（pdf/docx `extractDocument`，文本读 UTF-8 去 BOM 截断）；空文本 / 提取
    异常记该份 failed；executeFile 建一次性宿主、120s 超时、捕获 `assistant_done` / 流式文本 / `run_error` /
    `run_finished`；调用 `parseReviewOutput`，结果存 `file.findings`（克隆每项 `included: true`）；
    单份失败保留原因；取消后把剩余标 cancelled 并停循环；
  - 公开 `publicFile`: `{ index, relPath, name, ext, size, status, findings, error?, counts? }`，
    finding `{ ruleId, ruleTitle, severity, quote, comment, suggestion, status, message?, included }`；
  - `publicJob`: `{ id, ruleset:{name,description,instruction,rules}, createdAt, status, counts, files }`；
    `counts` 含 `total/queued/running/done/failed/cancelled` 与 `findings:{ total, verified, unverified,
    accepted, ignored }`；
  - `formatReviewCounts(files)` 计算上述计数；`getState` 工作区隔离；`evictOldJobs` 10 个上限；
  - `setFindingIncluded`：job 存在、非 running、fileIndex/findingIndex 合法；更新 `included`，
    发 file/job 事件，返回 `{ ok:true, job }`；
  - `exportReport`：检查 job / 非 running → 解析输出目录（默认 `审阅报告`，非法 / 越界 / 符号链接 /
    非目录拒绝）→ `renderReviewReport`（传当前 findings、now=nowMs()）→ `buildReviewReportFileName`
    （taken 为当前目录已有文件名）→ `writeFileSync(flag:"wx")`（非 EEXIST 失败清理半成品）→ 审计只记
    相对路径 / 文档数 / 采纳发现数 / 字节数 → 返回结果。
- 审计 / 事件 / 公开状态不记 quote / comment / suggestion / 文档原文与绝对路径。

## IPC 与 preload

- `session-files.js` 增加 `reviewWorkspaceRoot` / `reviewNoWorkspace` / `safeReviewCall` 与 9 个 handler：
  - `reviewListFiles` → `{ ok:true, root, ...listReviewFiles(root) }`
  - `reviewListRulesets` → `{ ...listReviewRulesets({cwd:root}), samples: sampleReviewRulesets(), root }`
  - `reviewSaveRuleset` / `reviewDeleteRuleset` → 调存储并记 `review_ruleset_saved/deleted` 事件日志（只 id）
  - `reviewStart` → 支持内联 `ruleset` 或 `rulesetId`（用 `readReviewRuleset` 读取）；失败记
    `review_start_failed` reason；成功记 `review_started` jobId / rulesetName / total
  - `reviewState` → root 为空回 `{ok:true, job:null, jobs:[]}`；否则 `getState(jobId,{workspaceDir:root})`
  - `reviewCancel` / `reviewSetFindingIncluded` → 直接转 runner
  - `reviewExport` → root 为空回 no-workspace；成功记 `review_exported` jobId / fileName / documents / findings / bytes
- 推送 `pushReviewEvent`：`post({kind:"push", channel: PUSH.reviewEvent, payload: event})`，job 终态记
  `review_finished`（jobId / status / counts）。
- `shared/ipc.js` 与 `preload/index.js` 手工副本同步新增 9 条 INVOKE、`PUSH.reviewEvent`、bridge 方法
  `reviewListFiles` / `reviewListRulesets` / `reviewSaveRuleset` / `reviewDeleteRuleset` / `reviewStart` /
  `reviewState` / `reviewCancel` / `reviewSetFindingIncluded` / `reviewExport` 与 `onReviewEvent`。
