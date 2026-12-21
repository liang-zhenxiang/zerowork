# PRD · 剧本页、运行表单与入口

子任务：`.trellis/tasks/12-20-playbook-ui/`　父任务：`12-20-playbook`　Issue：#720

## 需求

- 侧栏新增常驻「剧本」页面（独立 view）；画廊卡片显示名称 / 描述 / 输入项数量 / 是否支持速令；
  支持搜索；空态给出「从示例开始」与「新建剧本」
- 新建 / 编辑表单：名称、描述、输入项（增删、key / label / placeholder / required / default）、
  步骤 Markdown、`quick` 开关；保存 / 删除（二次确认）；校验错误可诊断且不丢草稿
- 运行表单：填写输入项（必填校验、默认值），可预览组装后的提示词；点「运行」创建新任务并
  自动发送，进入对话；当前没有工作区时明确提示先选工作空间
- 命令面板：动态列出当前工作区剧本「运行剧本 · <name>」，选中进入运行表单（无输入项可直接运行）
- 自动化表单：可选「运行剧本」并填写输入项；任务卡片 / 详情显示剧本名；可切回手写提示词
- 速令浮窗：当前工作区存在 `quick: true` 且无必填输入的剧本时显示「剧本」入口，选择后以
  一次性无工具调用运行（输入为剪贴板 / 手输文本）；不满足条件时不出现
- 浅色 / 深色截图 + 真实 Electron GUI 检查；只用既有设计 token，窄/矮窗口不横向溢出；
  资深 UI/UX 设计师评审后迭代

## 验收

- [ ] 界面侧纯逻辑抽到 `src/renderer/src/playbook-core.js` 并有单测
- [ ] 真实 Electron GUI 最小链路（`tests/e2e/playbook.mjs`）通过并产出浅/深截图
- [ ] 设计师评审意见落地或逐条说明取舍

## 入手位置

- `src/renderer/src/app.js`（新页面、表单、导航、命令面板、自动化表单、速令浮窗）
- `src/renderer/src/app.css`（`.playbook-*` 样式段）
- 新增 `src/renderer/src/playbook-core.js`、`tests/unit/playbook-ui-core.test.mjs`
- 新增 `tests/e2e/playbook.mjs`、`package.json` 接线
