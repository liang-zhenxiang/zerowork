# 执行清单 · 审阅核心纯逻辑

- [x] 新建 `src/main/daemon/review-core.js`：常量与 reason 闭集、`normalizeReviewRuleset`、
      `buildReviewPrompt`、`parseReviewOutput`（发现规整 + 引文核验 + 去重 + 上限）、
      `renderReviewReport`、`buildReviewReportFileName`
- [x] 新建 `tests/unit/review-desk-core.test.mjs`：规则包校验（方案 / 规则 / 重复 / 上限 / 类型）、
      提示词（规则清单、严重级别、输出形状、截断标注、空文本）、解析（围栏 / 前后说明 / 未知规则跳过 /
      非对象跳过 / 引文命中与未命中 / 缺引文 / 截断 / 去重 / 50 条上限 / 非法 JSON）、报告渲染（含忽略项、
      失败文档、空发现、引文核对状态、多行引文）、文件名清理 / 重名 / 长度 / 保留名
- [x] `npx vitest run tests/unit/review-desk-core.test.mjs`、`npm run check:unicode`、`npm run lint:all`

## 回滚点

只新增独立模块与单测，无调用方；revert 不影响现有功能。
