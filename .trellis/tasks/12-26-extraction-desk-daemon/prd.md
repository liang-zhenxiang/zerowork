# PRD · 抽取方案存储、一次性抽取执行器、表格编辑与导出 IPC

子任务：`.trellis/tasks/12-26-extraction-desk-daemon/`

## 需求

- **工作区文件清单**：`extractListFiles` 列出 `.pdf/.docx/.md/.markdown/.txt`（与对照台同口径的
  深度/跳过目录/200 上限，但包含 pdf）；`extractStart` 校验 1–30 份、工作区内相对路径、逐层拒绝
  符号链接、普通文件、≤20 MiB、非空；任一份不合规整体拒绝并指明文件
- **抽取方案存储**：`<工作区>/.zerowork/extractors/<id>.json`；列表/读取/保存（新建或编辑原子写、
  重名新建自动编号，id 规则与模板/剧本同口径）/删除；坏文件进 `unloaded`；内置 2 个示例
  （合同关键信息 / 会议行动项）只读返回、不自动写盘；保存/删除写审计（不记字段说明正文? 只记 id/名）
- **抽取作业**：
  - `extractStart({ paths, schema?: {...}, schemaId?, instruction? })`：先校验文件与方案 → 模型门
    （无模型/不可用给出可读错误，不创建作业）→ 同一时刻只允许一个 running 作业 → 后台顺序逐份执行
  - 每份文档：用 `doc-extract` 提取文本（pdf 无文本层 / 损坏 / 旧格式 → 该份 failed 并给可读原因）；
    用一次性无工具内存 SessionHost（`toolsOverride: []`、`extensions: []`、`inMemorySession: true`、
    `markCompareRun`），单份超时 120s；按核心 `parseExtractOutput` 规整；失败单份不拖垮其它份；
    取消后不再发起下一份请求，已完成的行仍可审阅/导出
  - 事件走 `PUSH.extractEvent`（job/file 事件）；状态可经 `extractState({jobId?})` 读取并按当前
    工作区隔离（`workspaceDir` 相同才返回）；作业保留最多 10 个；公开状态不含 absPath/原文
- **表格编辑与纳入**：`extractUpdateCell({ jobId, rowIndex, fieldKey, value })` 仅在作业非 running 时
  允许；值 trim/截断 2000 字；状态置 `edited` 并保留引文；`extractSetIncluded({ jobId, rowIndex, included })`
  控制是否纳入导出；返回更新后的公开状态
- **导出**：`extractExport({ jobId, format:"csv"|"xlsx", outputDir? })`：作业不可为 running；只导出
  `included !== false` 的行；默认输出目录 `抽取结果/`（工作区内相对路径，逐层拒绝符号链接/越界）；
  文件名用核心 `buildExportFileName`（重名追加编号，绝不覆盖）；CSV 写 BOM 文本、XLSX 写二进制，
  原子/排他写；审计只记相对路径、行数与字节数，不记字段值
- **IPC 与 preload**：`extractListFiles`、`extractListSchemas`、`extractSaveSchema`、`extractDeleteSchema`、
  `extractStart`、`extractState`、`extractCancel`、`extractUpdateCell`、`extractSetIncluded`、`extractExport`
  与 `PUSH.extractEvent`；`ipc.test.mjs` 同步；事件日志只记模式/数量/原因，不记正文与值

## 验收

- [ ] `tests/unit/extract-schemas.test.mjs`、`extract-runner.test.mjs`、`extract-ipc.test.mjs` 覆盖上述
      边界、取消/超时/单份失败、证据核验、编辑/纳入/导出不覆盖、审计不写值
- [ ] `npm run test`、`npm run lint:all`、`check:unicode`、`ipc.test.mjs` 通过

## 入手位置

- 新增 `src/main/daemon/extract-schemas.js`、`extract-runner.js`（文档解析与导出可拆辅助模块）
- 修改 `src/main/daemon/session-files.js`、`src/shared/ipc.js`、`src/preload/index.js`、`tests/unit/ipc.test.mjs`
- 参考 `batch-docs-runner.js`（一次性无工具宿主/取消/超时/作业上限/工作区隔离）、`playbooks.js`、
  `template-runner.js`（输出目录/唯一命名/排他提交/审计）
