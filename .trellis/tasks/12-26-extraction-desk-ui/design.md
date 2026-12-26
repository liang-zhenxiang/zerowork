# 设计 · 资料抽取台界面

## 信息架构

- 复用 `.settings-head` / `.settings-body` 骨架：`data-extract-page` / `data-extract-step`；
  步骤条样式与模板工坊一致（`.extract-steps` 等独立类名，避免跨组件复合类冲突）。
- 第 1 步：`.extract-step1-grid` 两列（minmax(0,1fr) 各一）；左列文档卡：
  搜索框 + 类型筛选 seg-toggle（全部/PDF/Word/文本）+ 文档列表（复选行，max-height 滚动，底部
  「已选 N 份（上限 30）」）；右列方案卡：已保存方案卡（点击「使用」选中）+ 示例行「套用示例」+
  「新建方案」/编辑器（字段表格 `.extract-field-row`，每行 key/label/type 下拉/说明/必填/删除）。
  底部 `.extract-footer-bar` 摘要 + 下一步按钮。
- 第 2 步：方案与文档回顾卡片（字段表格只读表格）；补充说明（可选输入）；错误框；开始按钮与上一步。
- 第 3 步：
  - 顶部 `.extract-job-head`：状态、进度条（`role=progressbar`）、计数（已接受? 用完成/失败/已取消）、
    取消运行 / 新建任务按钮；
  - `.extract-table-wrap` 横向滚动（`overflow-x:auto`），`.extract-table` sticky header，行高紧凑；
    单元格按钮 `.extract-cell` 显示值（截断一行省略）或状态占位，状态用 `.extract-status-*` 文字类；
    单元格 `aria-label` 含文档与字段名；
  - 右侧/下方证据面板 `.extract-inspector`（宽屏右栏 320px，窄窗堆叠）：字段名、文档名、textarea 编辑、
    「保存修改」按钮、状态说明、引文 `<blockquote>` 或「无引文」提示；
  - 导出条 `.extract-export-bar`：输出目录输入、导出 CSV 主按钮、导出 XLSX 次按钮、结果/错误展示。
- 状态文案：「已核对 / 待核对 / 类型不符 / 缺失 / 已修改」；行状态：排队/抽取中/完成/失败/已取消。
- 表格空态/加载态/失败态复用 EmptyState / LoadingState / ErrorState；所有 IPC 失败展示可读 message。

## 纯逻辑（`extraction-core.js`）

- 状态标签与档位、文件类型标签/筛选
- 方案草稿校验（name/fields/key/type/label 长度；与 daemon 同口径的本地即时校验）
- `initialSchemaDraft` / `schemaToDraft` / `sampleToDraft`
- 表格列构造、单元格展示文本/占位、行状态汇总、导出结果摘要
- 单测覆盖，E2E 不重复纯逻辑断言。

## 可访问性与布局

- 表格单元格为 button（可键盘聚焦）；编辑 input 有 label；状态 `role=status`/错误 `role=alert`；
- 浅/深色 token 自动成立；≤900px 两列折单列；表格横向滚动限制在 `.extract-table-wrap` 内，不撑破页面。
