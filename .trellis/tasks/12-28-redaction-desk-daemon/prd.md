# PRD · 脱敏执行器、方案存储与脱敏导出 IPC

子任务：`.trellis/tasks/12-28-redaction-desk-daemon/`　Issue：#798

## 需求

- 新增 `src/main/daemon/redaction-profiles.js`：
  - 方案存 `<工作区>/.zerowork/redaction-profiles/<id>.json`，内容 `{ version:1, name, description, categories,
    customTerms }`；id 规则与 review-rulesets 同口径（Unicode 字母数字 `_` `-`，≤64），新建重名自动编号；
    写盘同目录临时文件 + rename 原子完成
  - `listRedactionProfiles({ cwd })` / `readRedactionProfile` / `saveRedactionProfile(input, options)` /
    `deleteRedactionProfile({ cwd, id }, options)` / `sampleRedactionProfiles()`：
    - 内置 2 个只读示例：「通用隐私清理」（6 类全开）、「合同外发脱敏」（邮箱 / 手机号 / 身份证号 / 银行卡号）
    - `.zerowork`、`redaction-profiles` 与目标文件逐层 lstat / realpath 检查，符号链接与越界拒绝；坏 JSON /
      非法方案 / 非法文件名进 `unloaded` 带原因，不拖垮列表
    - 保存 / 删除审计只记文件名，不记自定义词或方案正文
- 新增 `src/main/daemon/redaction-runner.js`：
  - `listRedactionFiles(workspaceDir, options)`：列出 `.docx` / `.md` / `.markdown` / `.txt`（复用
    `listComparableFiles` 口径）
  - `resolveRedactionFiles({ workspaceDir, paths })`：1–20 份、≤20 MiB、非空、扩展名白名单、相对路径去重、
    工作区 realpath 与逐层 lstat 拒绝符号链接；任一份失败整体拒绝并指明文件
  - `createRedactionRunner(deps)`：`start` / `cancel` / `getState` / `setHitAction` / `setAllHits` / `exportReport`（或 `export`）：
    - `start({ workspaceDir, paths, profile })`：先规范化方案（用 core）、解析文件、创建 `redact-N` 作业并后台
      顺序扫描；每份产出 `{ relPath, name, ext, size, sha256, status, hits, error?, truncated?, text? }`（公开状态
      不含 `text` / `sha256` / 绝对路径）
    - 文件状态 `queued` / `running` / `done` / `failed` / `cancelled`；单份读取 / 解析失败只失败该份并给原因；
      `cancel` 后不再开始下一份
    - 命中决策：`setHitAction({ jobId, fileIndex, hitIndex, action })`（`"redact"` / `"keep"`；仅非 running 可改；
      索引越界拒绝）、`setAllHits({ jobId, fileIndex?, action })`（按文档或全局批量切换，返回最新公开状态）
    - `.md` / `.markdown` / `.txt`：UTF-8 读取（去 BOM），全文扫描；`.docx`：用 JSZip 读取 `word/document.xml`，
      按段落与 `<w:t>` run 提取完整正文（超过 `REDACTION_MAX_TEXT_CHARS` 明确失败，不静默截断），扫描命中带
      可回写映射；导出时只改写命中所在 `<w:t>` 文本（跨 run 命中把 token 放进首个参与 run、清空其余命中片段），
      其余 zip 条目与 XML 结构 / 格式逐字节保留；无法安全改写该份失败并写原因
    - `export({ jobId, outputDir? })`：默认 `脱敏结果/`，可改工作区内相对目录（逐段拒绝符号链接 / 越界 / 工作区根 /
      `..`）；导出成功扫描的文档：先校验源文件未在扫描后变化（sha256）并准备全部输出字节与文件名（core 的
      `buildRedactionFileName`，重名 `（2）`），再以 `wx` 排他写；任一步失败清理本次已写文件、绝不覆盖、不留半成品；
      `.docx` 输出为完整 zip；返回 `{ ok:true, files:[{ fileName, relPath, bytes }], documents, redacted, kept, bytes }`
    - 作业保留上限（10 个，淘汰最旧非 running）；按工作区隔离（`getState(jobId?, { workspaceDir })`）；公开
      计数 `{ total, queued, running, done, failed, cancelled, hits: { total, redacted, kept, byCategory } }`
    - 事件：`type:"file"`（`jobId,index,file`）/ `type:"job"`（`jobId,status,counts`）
    - 不调模型、不创建会话 / 历史、不执行命令；审计只记相对路径、文档数、脱敏命中数与字节数，**不记真实敏感值、
      自定义词或正文**；公开状态不含绝对路径与原文
- IPC：`src/shared/ipc.js` / `src/preload/index.js` / `src/main/daemon/session-files.js`：
  - INVOKE：`redaction:list-files`、`redaction:list-profiles`、`redaction:save-profile`、`redaction:delete-profile`、
    `redaction:start`、`redaction:state`、`redaction:cancel`、`redaction:set-hit-action`、`redaction:set-all-hits`、
    `redaction:export`（10 条）
  - PUSH：`redaction:event`
  - preload 暴露 `redactionListFiles` / `redactionListProfiles` / `redactionSaveProfile` / `redactionDeleteProfile` /
    `redactionStart` / `redactionState` / `redactionCancel` / `redactionSetHitAction` / `redactionSetAllHits` /
    `redactionExport` / `onRedactionEvent`
  - 事件日志：`redaction_profile_saved` / `redaction_profile_deleted` / `redaction_started` / `redaction_start_failed` /
    `redaction_finished` / `redaction_exported`（只记 id / 名称 / 计数 / 文件名 / 字节数）
- 单测：`tests/unit/redaction-profiles.test.mjs`、`tests/unit/redaction-runner.test.mjs`、`tests/unit/redaction-ipc.test.mjs`、
  更新 `tests/unit/ipc.test.mjs`

## 验收

- [ ] 全部新增 / 更新单测通过；`npm run check:unicode`、`npm run lint:all` 通过
- [ ] 导出绝不覆盖已有文件、失败不留半成品、不改原文档；公开状态与审计不泄露敏感值 / 正文 / 绝对路径
- [ ] 无模型也能完整扫描与导出（不检查模型 / catalog）

## 入手位置

- 新增 `src/main/daemon/redaction-profiles.js`、`redaction-runner.js` 与对应单测
- 修改 `src/main/daemon/session-files.js`、`src/shared/ipc.js`、`src/preload/index.js`、`tests/unit/ipc.test.mjs`
- 参考 `review-rulesets.js` / `review-runner.js` / `extract-runner.js` 的 store、runner、event 模式

## 难度

中偏难
