# 执行清单 · 模板工坊页面与入口

## 1. 纯逻辑与测试

- [x] 新建 `src/renderer/src/template-studio-core.js` 与 `tests/unit/template-studio-ui-core.test.mjs`

## 2. 页面与入口

- [x] 侧栏「模板工坊」入口 + `view="template-studio"` + `TemplateStudioView` 三步
- [x] 第 1 步画廊：卡片、搜索、新建文本模板编辑器、从工作区导入、删除二次确认、示例创建、
      未加载/警告展示
- [x] 第 2 步数据：手动表单、CSV 选择/粘贴解析预览、输出目录与文件名模式
- [x] 第 3 步预览与生成：文本预览、文件名预览、"生成 N 份"、结果列表与错误框
- [x] 命令面板「打开模板工坊」
- [x] `app.css` `.template-*` 样式（浅/深色、窄窗不溢出、只用既有 token）
- [x] `tests/e2e/template-studio.mjs` 最小链路 + 浅/深截图；`package.json` 接入 `test:gui:template-studio`
- [x] 类名冲突基线（如复用 `.seg-toggle` 等）

## 3. 评审与验证

- [x] 资深 UI/UX 设计师评审截图并迭代
- [x] `npm run test:gui:template-studio`、`test:gui:playbook`、`test:gui:palette`、
      `test:gui:pin`、`test:gui:batch-docs`
- [x] `npm run build && npm run check:renderer-assets`、`npm run check:unicode`、`npm run lint:all`

## 回滚点

页面与入口独立；revert 后既有侧栏、命令面板与批量文档恢复原状。
