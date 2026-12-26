# PRD · 资料抽取台页面与入口

子任务：`.trellis/tasks/12-26-extraction-desk-ui/`

## 需求

- 侧栏常驻「资料抽取台」入口；命令面板「打开资料抽取台」
- 三步工作台（与模板工坊/批量文档同一套视觉语言与 token）：
  1. **选文档与方案**：两列布局（窄窗折单列）：
     - 左：工作区文档清单（`.pdf/.docx/.md/.txt`，搜索、类型筛选、多选 1–30、大小/类型徽标）
     - 右：抽取方案——已保存方案卡片（名称/描述/字段芯片/使用/编辑/删除二次确认）、内置 2 个示例
       「套用示例」；新建/编辑方案表单（名称、描述、补充说明、字段表格：key/label/类型下拉/说明/
       必填/删除 + 添加字段，保存方案），字段校验错误就地提示
     - 底部已选摘要（已选 N 份文档 · 方案名 · M 个字段）与「下一步：确认并运行」
  2. **确认并运行**：所选文档与字段表格回顾、补充说明；「开始抽取（N 份）」按钮、无模型/无效方案
     错误可读；开始后进入第 3 步
  3. **审阅与导出**：
     - 顶部进度条/状态（运行中可取消并二次确认；完成/取消后计数），行列表显示每份状态与失败原因
     - 结果表格（横向滚动在容器内）：纳入复选框、文档列、每个字段列；单元格显示值或状态占位，
       状态用文字+样式标记（已核对/待核对/类型不符/缺失/已修改）；作业运行时不可编辑
     - 选中单元格打开证据面板：字段、文档、值编辑框、「保存修改」按钮（调用 `extractUpdateCell`）、
       状态说明与原文引文（`evidence`），缺失/未核对说明原因
     - 导出区：输出目录（默认 `抽取结果`）、「导出 CSV」「导出 XLSX」按钮、导出结果路径/行数/字节与 toast；
       错误框可读；导出后仍可修改再导出（重名自动编号）
- 界面纯逻辑 `src/renderer/src/extraction-core.js` 与单测（状态文案、字段方案草稿校验、文件筛选、
  表格行/单元格格式化、导出结果摘要等）
- `tests/e2e/extraction-desk.mjs` 最小链路 + 浅/深截图，接入 `test:gui:extraction-desk` 与 `test:gui`
- 样式只用既有设计 token，浅/深色成立、窄窗不横向溢出；资深 UI/UX 设计师评审并迭代

## 验收

- [ ] `tests/unit/extraction-ui-core.test.mjs` 通过
- [ ] `npm run test:gui:extraction-desk` 真实 Electron 通过并产出浅/深截图
- [ ] 关联 GUI 回归（batch-docs / template-studio / palette / playbook）通过
- [ ] `build && check:renderer-assets`、`check:unicode`、`lint:all` 通过

## 入手位置

- 新增 `src/renderer/src/extraction-core.js`、`tests/unit/extraction-ui-core.test.mjs`、`tests/e2e/extraction-desk.mjs`
- 修改 `src/renderer/src/app.js`、`src/renderer/src/app.css`、`package.json`、
  `scripts/class-collisions-baseline.json`（如需）

## 难度

中偏难
