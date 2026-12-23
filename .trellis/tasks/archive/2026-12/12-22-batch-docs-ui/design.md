# 技术设计 · 批量文档工作台页面与入口

## 路由与入口

- 新 view `batch-docs`；侧栏在「剧本」之后加常驻入口「批量文档」；`openBatchDocs` 具备
  `setReturnView(view === "chat" ? "chat" : "home"); setView("batch-docs")`；
  `paletteActionEntries` 增加「打开批量文档」动作。
- 剧本页卡片增加「批量运行」按钮（`PlaybookCard` 加 `onBatchRun` 回调）：
  进入批量文档页并预选该剧本（通过 App 顶层 `batchDocsSeed` state 传入；页面消费后清空）。
- 侧栏高度：新增一行后跑 `tests/e2e/playbook.mjs` 的侧栏断言与 `test:gui:pin`；若 860 高下
  挤压，沿用现有 `.sidebar-nav` 滚动策略，不放宽断言。

## 数据与 IPC 形状（#736 已合并）

- `batchDocsListFiles()` → `{ ok:true, root, files:[{path,name,dir,size,mtime}], truncated, skipped }`
  或 `{ ok:false, reason, message }`
- `batchDocsStart({ paths, mode, instruction?, playbook?:{id,inputs} })` → `{ ok:true, jobId, job }`
- `batchDocsState({ jobId? })` → `{ ok:true, job|null, jobs, activeJobId? }`（daemon 按当前工作区过滤）
- `batchDocsAccept/Reject({ jobId, index?, all? })`；接受结果 `{ok:true,index,acceptedPath?}` /
  `{ok:false,index,reason,message}`；`all:true` 返回 `{ok:true,results}`
- `batchDocsExport({ jobId })` → `{ ok:true, path, fileName, bytes }`
- `onBatchDocsEvent(cb)` 事件：`{type:"file", jobId, index, file}` / `{type:"job", jobId, status, counts}`；
  `file.diff` 为 doc-compare 行结构（`kind: equal|change|insert|delete`，`left/right: [{text,kind}]`）
- 服务端返回的状态字符串：`queued/running/done/failed/cancelled/accepted/rejected/stale`。

## 页面 `BatchDocsView` 三步工作台

状态：`files`（listFiles 结果）、`query`、`typeFilter`、`selected:Set<path>`、
`step`（1 选文档 / 2 选指令 / 3 运行与审阅）、`mode`（rewrite/report）、
`source`（custom/playbook）、`instruction`、`playbooks`、`playbookId`、`playbookInputs`、
`job`、`activeIndex`、`busy`、`error`、`exportResult`。
页面允许回到上一步（未开始时可改选择/指令；运行中锁定选择，只可取消/查看）。

### 第 1 步：选文档

- 顶部说明 + 根路径（中间省略，title 全文）。
- 工具栏：搜索框（名称/路径）、类型筛选（全部 / Markdown / 文本 / Word）、全选可见 / 清空。
- 文件表格/列表：checkbox、名称、类型徽标、大小、更新时间；已选计数 `N / 30`；
  少于 2 份或超过 30 份禁用「下一步」并给出说明；`truncated` 显示「另有文件未列出」提示，
  `skipped` 如实显示跳过数量。
- 空态：无工作区（提示先选工作空间）；无文件（说明支持格式与存放位置）。
- 下一步按钮：选中合法后进入第 2 步。

### 第 2 步：选指令

- 模式分段控件：改写（写回/生成新文件） / 审阅报告（只读 + 导出）。选中后旁注说明各自效果：
  - 改写：`.md/.txt` 接受会覆盖并先存旧版；`.docx` 生成 `<名>（改写）.docx` 不覆盖原版
  - 审阅报告：不改原文件，可导出汇总 Markdown
- 来源分段：自定义指令 / 工作区剧本。
  - 自定义：textarea（placeholder 示例），空时禁用「开始」并提示。
  - 剧本：下拉当前工作区剧本（复用 `window.kami.playbookList()`）；选中后按 `inputs` 渲染
    输入项（default 回填、必填 *、placeholder），空剧本列表给出「到剧本页创建」说明。
- 底部：「上一步」与「开始运行（N 份）」；开始调 `batchDocsStart`；失败就地显示可读 message
  （如无模型 / no-workspace / busy / 校验失败）。
- 若由剧本页「批量运行」进入：预选 `source="playbook"` 与 `playbookId`，并自动进入第 2 步
  （若已有文档选择则保留）。

### 第 3 步：运行与审阅

- 顶部进度条：`已完成 X / N`，按 `counts` 显示 接受/拒绝/失败/过期；运行中显示「取消」按钮
  （调 `batchDocsCancel`，确认后发请求并保持状态）；作业终态显示完成/已取消。
- 左列文件列表：每份显示名称 + 状态徽标（排队/生成中/完成/失败/已接受/已拒绝/过期/已取消），
  点击切换详情。
- 右列详情：
  - 头部：文件名、状态、截断说明（若有）、操作按钮：
    - `done` 且 rewrite：接受（`.docx` 文案「生成新文件」）、拒绝
    - `done` 且 report：接受 / 拒绝（只影响审阅状态）
    - `stale`：显示「已过期」原因，无接受按钮
    - `accepted`：显示「已接受」+ `acceptedPath`（docx 新文件路径）
    - `failed`/`cancelled`：显示错误原因
  - 视图切换：结果 / 差异（默认结果；有 diff 时显示差异）。结果用 `<pre class="batch-result-text">`
    纯文本展示（HTML 也按文本展示，不 dangerouslySetInnerHTML）；差异渲染行：
    `insert` 绿底 `+`、`delete` 红底 `−`、`change` 左右内联片段（del/ins 标记）、`equal` 淡显；
    显示 `stats` 与截断提示。
- 底部全局操作：全部接受 / 全部拒绝（有可接受/可拒绝项时显示，二次确认后调 all）；
  report 模式且有结果时「导出汇总」→ 调 `batchDocsExport`，成功显示文件名/相对路径与本轮
  `toast`，失败显示原因；改写模式可显示「已接受 N 份」。
- 事件订阅：`onBatchDocsEvent` 只处理当前 jobId；`file` 更新 `job.files[index]`，
  `job` 更新 `job.status`/`counts`；页面挂载时 `batchDocsState()` 恢复当前工作区最近作业
  （有作业则直接展示第 3 步，方便继续审阅）；切换工作区时重新加载文件与状态。
- 若开始新任务时 `busy`（daemon 返回 busy），显示 message 并允许从 state 恢复 active job。

## 界面纯逻辑 `src/renderer/src/batch-docs-core.js`

- `BATCH_STATUS_LABELS` / `batchStatusLabel(status)`、`batchStatusTone(status)`
- `filterBatchFiles(files, { query, typeFilter })`
- `formatBatchFileSize(bytes)`、`formatBatchCountsText(counts)`、`batchProgress(counts)`
- `canStartBatch({ selectedCount, mode, source, instruction, playbook, playbookInputs })`
  → `{ ok, reason?, message? }`（与 daemon 口径一致的前置校验）
- `mergeBatchFile(job, index, file)` / `applyBatchEvent(job, event)`：只改 match jobId 与 index，
  不修改原对象（便于 React 更新）；未知事件返回原引用
- `batchDiffSummary(diff)`、`diffRowClass(kind)`
- 单测 `tests/unit/batch-docs-ui-core.test.mjs` 覆盖过滤、校验、状态文案、事件归并（jobId 过滤、
  index 越界、终态）、大小/进度格式化。

## 样式

- `app.css` 新增 `.batch-*` 段，只用既有 token；三步头部用紧凑 stepper；列表/详情栅格在窄窗
  （≤900px）折成上下布局；浅/深色都成立；结果与差异区独立滚动不撑破页面。
- 空态沿用 `.state-empty`；注意既有 `:has(> .state-empty:only-child)` 规则（避免横向错排）。

## 测试

- 单测 `batch-docs-ui-core.test.mjs`
- `tests/e2e/batch-docs.mjs` 最小真实 Electron 链路：打开页面、选两份文档、自定义指令报告模式运行、
  结果与差异出现、导出、浅/深截图；脚本接入 `package.json` `test:gui:batch-docs` 与 `test:gui`
- 回归：`playbook`、`palette`、`pin`、`quick-command`
- 设计师评审截图后迭代
