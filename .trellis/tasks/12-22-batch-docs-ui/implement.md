# 执行清单 · 批量文档工作台页面与入口

## 1. 界面纯逻辑

- [x] 新建 `src/renderer/src/batch-docs-core.js`（状态文案/过滤/前置校验/事件归并/差异摘要）
      与 `tests/unit/batch-docs-ui-core.test.mjs`

## 2. 页面与入口

- [x] 侧栏「批量文档」入口 + `batch-docs` view + `BatchDocsView` 三步工作台
- [x] 第 1 步选文档（搜索/类型筛选/多选/2–30 校验/空态/skipped/truncated）
- [x] 第 2 步指令（模式/自定义指令/工作区剧本+输入项/开始）
- [x] 第 3 步运行与审阅（进度/取消/逐份状态/结果与差异/接受拒绝/全部/导出/过期与错误）
- [x] 命令面板「打开批量文档」；剧本页卡片「批量运行」预选入口
- [x] `app.css` `.batch-*` 样式（浅/深色、窄窗不溢出）
- [x] `tests/e2e/batch-docs.mjs` 最小链路 + 浅/深截图，接入 `package.json`

## 3. 评审与验证

- [x] 资深 UI/UX 设计师评审截图并迭代
- [x] `npm run test:gui:batch-docs`、`npm run test:gui:playbook`、`npm run test:gui:palette`、
      `npm run test:gui:pin`、`npm run test:gui:quick-command`
- [x] `npm run build && npm run check:renderer-assets`、`npm run check:unicode`、`npm run lint:all`

## 回滚点

新增页面/入口与样式；revert 后既有剧本、命令面板与侧栏恢复原状。
