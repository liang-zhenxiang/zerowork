# 执行清单 · 审阅规则台页面与入口

## 1. 纯逻辑与测试

- [x] 新建 `src/renderer/src/rules-review-core.js` 与 `tests/unit/rules-review-ui-core.test.mjs`

## 2. 页面与入口

- [x] 侧栏「审阅规则台」入口 + `view="rules-review"` + `RulesReviewView` 三步
- [x] 第 1 步：文档清单（搜索 / 类型 / 多选 1–20）、规则包画廊 / 示例 / 编辑器（规则行增删 / 校验 / 保存）、
      删除二次确认、底部摘要与下一步
- [x] 第 2 步：回顾与补充说明、开始审阅、无模型 / 错误可读
- [x] 第 3 步：进度与取消、文档状态（失败原因 / 折叠）、发现卡片（严重级别 / 引文核对 / 引用块 /
      问题 / 建议 / 采纳与忽略）、筛选与计数、导出区与结果 / 错误
- [x] 命令面板「打开审阅规则台」
- [x] `app.css` `.rules-review-*` 样式（浅 / 深、窄窗、只用 token）；类名冲突基线
- [x] `tests/e2e/rules-review.mjs` 最小链路 + 浅 / 深截图；`package.json` 接入 `test:gui:rules-review`
- [x] 资深 UI/UX 设计师评审并迭代
- [x] 关联 GUI 回归（extraction-desk / template-studio / batch-docs / palette / playbook）

## 3. 验证

- [x] `npm run test:gui:rules-review`、`npm run build && npm run check:renderer-assets`、
      `npm run check:unicode`、`npm run lint:all`

## 回滚点

页面与入口独立；revert 后侧栏、命令面板与既有页面恢复原状。
