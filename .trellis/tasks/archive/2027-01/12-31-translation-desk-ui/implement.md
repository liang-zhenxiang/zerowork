# 执行清单 · 双语对照翻译台界面

- [ ] 新建 `src/renderer/src/translation-core.js` 与 `tests/unit/translation-ui-core.test.mjs`
- [ ] 侧栏「双语翻译台」入口 + `view="translation"` + `TranslationDeskView` 三步 + 命令面板动作
- [ ] 第 1 步文档筛选 / 多选、语言选择、术语表卡片 / 示例 / 编辑 / 删除确认 / 底部摘要
- [ ] 第 2 步回顾、补充要求、开始翻译
- [ ] 第 3 步进度 / 取消 / 新建确认、文档状态、状态筛选、双语段落卡片、编辑译文保存、重译本段、导出与错误
- [ ] `.translation-*` 样式与浅 / 深 / 窄窗验证；类名冲突基线
- [ ] `tests/e2e/translation-desk.mjs` 最小链路 + 浅 / 深截图；`package.json` 接入 `test:gui:translation-desk`
- [ ] 资深 UI/UX 设计师评审并迭代；关联 GUI 回归

## 验证

```bash
npx vitest run tests/unit/translation-ui-core.test.mjs
npm run build && npm run check:renderer-assets
npm run test:gui:translation-desk
npm run check:unicode
npm run lint:all
```

## 回滚点

页面与入口独立；revert 后既有页面不变。
