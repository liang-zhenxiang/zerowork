# PRD · 批量文档工作台页面与入口

子任务：`.trellis/tasks/12-22-batch-docs-ui/`　父任务：`12-22-batch-docs`　Issue：#737

## 需求

- 侧栏常驻「批量文档」页面（独立 view）；三步工作台：
  1. **选文档**：当前工作区可处理文档（名称/类型/大小/更新时间；搜索/类型筛选；多选；
     已选 2–30 份校验；无工作区 / 无文件空态）
  2. **选指令**：模式「改写 / 审阅报告」；来源「自定义指令 / 工作区剧本」（选剧本并填输入项）；
     展示将处理多少份
  3. **运行与审阅**：进度（完成数/总数、每份状态 排队/生成中/完成/失败/已接受/已拒绝/过期）、
     取消；逐份查看原文/结果与统一差异（增删高亮）；逐份「接受 / 拒绝」与「全部接受 / 全部拒绝」
     「导出汇总」；失败/过期原因可读；docx 改写标注「生成新文件，不覆盖原版」
- 命令面板「打开批量文档」动作；剧本页卡片「批量运行」入口（进入页面并预选该剧本）
- 界面侧纯逻辑抽到 `src/renderer/src/batch-docs-core.js`（筛选/状态文案/差异摘要等）并单测
- `app.css` `.batch-*` 样式只用既有 token；浅/深截图 + 真实 Electron GUI 最小链路
  `tests/e2e/batch-docs.mjs` 接入 `test:gui`；窄/矮窗口不横向溢出；设计师评审后迭代

## 验收

- [ ] 真实 Electron GUI 最小链路通过并产出浅/深截图
- [ ] 设计师评审意见落地或逐条说明取舍
- [ ] `build && check:renderer-assets`、`check:unicode`、`lint:all` 通过

## 入手位置

- `src/renderer/src/app.js`、`src/renderer/src/app.css`
- 新增 `src/renderer/src/batch-docs-core.js`、`tests/unit/batch-docs-ui-core.test.mjs`
- `tests/e2e/batch-docs.mjs`、`package.json`
