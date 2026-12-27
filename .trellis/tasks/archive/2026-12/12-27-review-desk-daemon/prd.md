# PRD · 审阅规则包存储、审阅执行器与报告导出 IPC

子任务：`.trellis/tasks/12-27-review-desk-daemon/`　Issue：#783

## 需求

- **规则包存储** `src/main/daemon/review-rulesets.js`：`<工作区>/.zerowork/review-rules/<id>.json`；
  列表 / 读取 / 保存（原子写、重名新建自动编号、编辑保留 id）/ 删除；id 规则 Unicode 字母 / 数字 /
  `_` / `-`（≤64）；`.zerowork`、`review-rules` 与目标文件逐层 lstat / realpath 拒绝符号链接与越界；
  坏文件 / 非法方案进 `unloaded`；内置 2 个示例（合同风险审阅 / 公文规范审阅）只读返回、不自动写盘；
  保存 / 删除写审计（`category:"file"`）只记文件名，不记 instruction / 规则标题说明
- **审阅执行器** `src/main/daemon/review-runner.js`：
  - 文件清单 `listReviewFiles(workspaceDir)` 列出 `.pdf/.docx/.md/.markdown/.txt`（复用目录遍历口径，
    跳过噪声目录、符号链接、上限 200 条）；`resolveReviewFiles` 校验 1–20 份、相对路径、逐层拒绝
    符号链接、工作区 realpath、普通文件、≤20 MiB、非空；文本额外拒绝纯空白
  - `createReviewRunner(deps)`：`start({ workspaceDir, paths, ruleset, instruction? })` 先校验规则包
    （`normalizeReviewRuleset`，可选 instruction 追加合并）→ 单 running 互斥 → 文件解析 → 模型门
    （no-model / model-unavailable / catalog-error）→ 建作业并后台执行；顺序逐份：`.md/.markdown/.txt`
    直读 UTF-8（去 BOM、24k 截断），`.pdf/.docx` 走 `extractDocument`；一次性无工具内存宿主
    （`toolsOverride: []`、`extensions: []`、`inMemorySession: true`、`markCompareRun`）；单份 120s 超时、
    可取消（取消后不再发起下一份）、单份失败不拖垮其它份；输出用核心 `parseReviewOutput` 规整（引文核验）；
  - 文件对象 `{index, relPath, name, ext, size, status, findings, error?}`；finding 保留 `included`
    （默认 true）；公开状态不含 absPath / 原文 / workspaceDir；事件 `PUSH.reviewEvent`（file / job 事件）；
  - `getState(jobId, { workspaceDir })` 按工作区隔离；最多保留 10 个作业；
  - `setFindingIncluded({ jobId, fileIndex, findingIndex, included })`：作业非 running 时允许，校验索引，
    返回 `{ ok:true, job }`，发 file/job 事件；
  - `exportReport({ jobId, outputDir? })`：作业非 running；默认输出目录 `审阅报告`（工作区内相对目录，
    逐层拒绝符号链接 / 越界）；用 `renderReviewReport` 渲染 Markdown，文件名用核心
    `buildReviewReportFileName`（重名追加编号不覆盖）；`wx` 排他写、失败清理半成品；审计
    `审阅报告导出：<relativePath>，<documents> 份文档，<findings> 条已采纳发现，<bytes> 字节`；
    返回 `{ ok:true, fileName, relPath, bytes, documents, findings }`
- **IPC 与 preload**：9 条通道 `review:list-files`、`review:list-rulesets`、`review:save-ruleset`、
  `review:delete-ruleset`、`review:start`、`review:state`、`review:cancel`、
  `review:set-finding-included`、`review:export`，以及 `PUSH.reviewEvent`；工作区根与无工作区 /
  临时任务目录口径与既有页面一致；`safeReviewCall` 兜底；事件日志只记标识 / 数量 / 原因
- 测试：`tests/unit/review-rulesets.test.mjs`、`review-runner.test.mjs`、`review-ipc.test.mjs`；
  `tests/unit/ipc.test.mjs` 补通道断言

## 验收

- [ ] 覆盖规则包 CRUD / 符号链接 / 坏文件 / 审计不记正文；文件校验、模型门、宿主参数、顺序 / 取消 /
  超时 / 单份失败 / 引文核验、采纳状态切换、报告导出内容 / 不覆盖 / 目录边界 / 审计不记引文与正文、
  10 作业上限与工作区隔离、IPC 无工作区与未知 jobId 可读失败
- [ ] `npm run test`、`lint:all`、`check:unicode` 通过

## 入手位置

- 新增 `src/main/daemon/review-rulesets.js`、`review-runner.js`、`tests/unit/review-*.test.mjs`
- 修改 `src/main/daemon/session-files.js`、`src/shared/ipc.js`、`src/preload/index.js`、`tests/unit/ipc.test.mjs`
- 参考 `extract-schemas.js`、`extract-runner.js`、`extract-*` 测试

## 难度

中偏难
