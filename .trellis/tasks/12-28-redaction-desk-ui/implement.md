# 执行清单 · 脱敏工作台界面

- [x] 新建 `src/renderer/src/redaction-core.js` 与 `tests/unit/redaction-ui-core.test.mjs`
- [x] 侧栏「脱敏工作台」入口 + `view="redaction"` + `RedactionDeskView` 三步
- [x] 第 1 步：文档清单（搜索 / 类型 / 多选 1–20）、方案画廊 / 示例 / 编辑器（类别 / 自定义词 / 校验 / 保存）、
      删除二次确认、底部摘要与下一步
- [x] 第 2 步：回顾与开始扫描
- [x] 第 3 步：进度与取消、文档状态与折叠、筛选、命中卡片（上下文高亮 / 类别 / token / 脱敏保留 / 批量）、
      脱敏预览、导出区与结果 / 错误
- [x] 命令面板「打开脱敏工作台」
- [x] `app.css` `.redaction-*` 样式（浅 / 深、窄窗、只用 token）；类名冲突基线
- [x] `tests/e2e/redaction-desk.mjs` 最小链路 + 浅 / 深截图；`package.json` 接入 `test:gui:redaction-desk`
- [x] 资深 UI/UX 设计师评审并迭代
- [x] 关联 GUI 回归（extraction-desk / rules-review / template-studio / palette / playbook）

## 验证

```bash
npx vitest run tests/unit/redaction-ui-core.test.mjs
npm run build && npm run check:renderer-assets
npm run test:gui:redaction-desk
npm run check:unicode
npm run lint:all
```

## 回滚点

页面与入口独立；revert 后侧栏、命令面板与既有页面恢复原状。
