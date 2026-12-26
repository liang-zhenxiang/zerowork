# 执行清单 · 资料抽取台页面与入口

## 1. 纯逻辑与测试

- [x] 新建 `src/renderer/src/extraction-core.js` 与 `tests/unit/extraction-ui-core.test.mjs`

## 2. 页面与入口

- [x] 侧栏「资料抽取台」入口 + `view="extraction-desk"` + `ExtractionDeskView` 三步
- [x] 第 1 步：文档清单（搜索/类型/多选/1–30 校验）、方案画廊/示例/编辑器（字段行增删/校验/保存）、
      删除二次确认、底部摘要与下一步
- [x] 第 2 步：回顾与补充说明、开始抽取、无模型/错误可读
- [x] 第 3 步：进度与取消、结果表格（横向滚动、状态标记、纳入勾选）、证据面板与保存修改、
      导出 CSV/XLSX 与结果/错误
- [x] 命令面板「打开资料抽取台」
- [x] `app.css` `.extract-*` 样式（浅/深、窄窗、只用 token）；类名冲突基线
- [x] `tests/e2e/extraction-desk.mjs` 最小链路 + 浅/深截图；`package.json` 接入 `test:gui:extraction-desk`
- [x] 资深 UI/UX 设计师评审并迭代

## 3. 验证

- [x] `npm run test:gui:extraction-desk`、`test:gui:template-studio`、`test:gui:batch-docs`、`test:gui:palette`、`test:gui:playbook`
- [x] `npm run build && npm run check:renderer-assets`、`npm run check:unicode`、`npm run lint:all`

## 回滚点

页面与入口独立；revert 后侧栏、命令面板与既有页面恢复原状。


## 设计师评审迭代（已完成）

- 第 1 步吸底操作条改为全宽底栏；示例区限高可滚动，减少首屏挤压；
- 第 1 步只保留「下一步」为主按钮；「新建方案」降为次按钮；已选用方案按钮降级为禁用态并去掉重复徽章；
- 文件类型徽章改中性色；`--brand` 不再进入正文色；「已修改」改用 `--accent`；
- 第 3 步文档全完成且无错误时折叠状态列表；导出区在首屏可见（非吸底避免遮挡详情面板）；
- 表格冻结「纳入 / 文档」两列、显式滚动条与右缘提示、列数提示；补 `scope="col"`、表头全选（含 indeterminate）、
  单元格 `aria-label` 带值与状态、表格区可聚焦滚动、详情面板 `aria-live` 与 `aria-controls`；
- 详情面板：默认「已手动修改」文案不再重复，未改动时禁用保存，改动时显示原值；
- 去掉第 2 步顶部重复的「上一步」；根目录文件不再重复渲染同名路径。
