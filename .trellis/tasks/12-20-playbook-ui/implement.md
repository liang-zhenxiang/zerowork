# 执行清单 · 剧本页、运行表单与入口

## 1. 界面纯逻辑

- [x] 新建 `src/renderer/src/playbook-core.js`（草稿转换/校验/搜索过滤/摘要）与
      `tests/unit/playbook-ui-core.test.mjs`
- [x] `quick-command-core.js` 接受内部动作 `playbook`，补单测

## 2. daemon 速令剧本动作

- [x] `quick-command.js` 支持 `action:"playbook"`（标签/模板/校验）并补单测

## 3. 页面与入口

- [x] 侧栏「剧本」入口 + view 路由 + `PlaybooksView`（画廊/搜索/skipped 提示/示例/空态）
- [x] 编辑表单（inputs 增删、校验、保存/删除确认）
- [x] 运行表单（输入项、预览、运行→chat、错误文案）
- [x] 命令面板动态「运行剧本 · <name>」与「打开剧本」
- [x] 自动化表单剧本绑定（内容来源切换、输入项、任务行显示、三态保存）
- [x] 速令浮窗 quick 剧本入口与执行链路
- [x] `app.css` `.playbook-*` 样式（浅/深、窄窗不溢出）

## 4. 测试与评审

- [x] `tests/e2e/playbook.mjs` 最小 GUI 链路 + 浅/深截图，接入 `test:gui`
- [x] 资深 UI/UX 设计师评审截图并迭代
- [x] `npm run test:gui:playbook`、`npm run test:gui:palette`、`npm run test:gui:tray`、
      `npm run test:gui:quick-command`、`npm run test:gui:session-pin`
- [x] `npm run build && npm run check:renderer-assets`、`npm run check:unicode`、`npm run lint:all`

## 回滚点

新增页面/入口为主；revert 后既有自动化、命令面板、速令与侧栏恢复原状。
