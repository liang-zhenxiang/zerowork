# PRD · 批量文档执行器、接受写回与 IPC

子任务：`.trellis/tasks/12-22-batch-docs-runner/`　父任务：`12-22-batch-docs`　Issue：#736

## 需求

- 执行器 `batch-docs-runner.js`：校验模型可用与输入 → 逐份（或有限并发）调用一次性无工具
  内存会话（`inMemorySession: true` / `toolsOverride: []` / `extensions: []`，不进侧栏 / 历史 /
  统计），推 `PUSH.batchDocsEvent` 进度；同时只允许一个活动批量任务；支持取消、单文件超时与
  失败（失败不拖垮其它文件，记录可读 error）
- `rewrite` 模式：
  - `.md` / `.txt` 接受：先 `recordVersion` 存旧版、哈希守卫确认未被改动、临时文件 + rename
    原子写回；运行后被改过 → `stale` 拒绝接受并说明原因
  - `.docx` 接受：**不改原文件**，经 `docx-convert` 生成 `<名>（改写）.docx`（重名追加编号）；
    内置 Python 运行时未就绪时明确失败且不留半成品
- `report` 模式：结果只读；可导出汇总 Markdown 到工作区（`批量审阅-YYYYMMDD-HHmm.md`），
  重名追加编号，不写回原文档
- 逐份 `accept` / `reject` 与全部接受 / 全部拒绝；写盘前复核路径边界与哈希；重复操作幂等或
  给出可读拒绝
- IPC：`batchDocsListFiles`、`batchDocsStart`、`batchDocsCancel`、`batchDocsState`、
  `batchDocsAccept`、`batchDocsReject`、`batchDocsExport`；`shared/ipc.js` / `preload/index.js`
  同步接线；失败统一 `{ ok:false, reason, message }`
- 审计 / 事件日志：接受写回记 `file/allowed`（只记文件名与字节数，不记正文）；启动 / 失败 /
  导出记事件日志不写正文
- 不绕过权限 / 沙箱 / 值守边界；单测覆盖状态机、取消/超时、accept/reject/stale、docx 新文件、
  导出与失败清理（假模型 / 假转换器）

## 验收

- [x] 状态机与写回顺序（校验 → 存版本 → 原子写；docx 先转换成功再落盘）单测钉住
- [x] 取消后不再发起新的模型请求；已完成的文件仍可审阅
- [x] `npm run check:daemon-graph`、`lint:all`、`check:unicode` 通过

## 入手位置

- 新增 `src/main/daemon/batch-docs-runner.js`
- `src/main/daemon/session-files.js`、`src/shared/ipc.js`、`src/preload/index.js`
- 参考 `quick-command.js`、`doc-compare-tools.js`、`docx-replace.js`、`version-store.js`、
  `doc-edits.js`（`resolveInsideWorkspace`）
- 新增 `tests/unit/batch-docs-runner.test.mjs`
