# 执行清单 · 批量文档模型、提示词与差异

## 1. 差异复用

- [x] `doc-compare.js` 新增导出 `diffTexts`（复用分段/内联 diff/统计，行为不变）

## 2. 批量文档纯逻辑

- [x] 新建 `src/main/daemon/batch-docs-core.js`：常量/原因、`normalizeBatchRequest`、
      `resolveBatchFiles`、`buildBatchFilePrompt`、`normalizeBatchOutput`、`previewDiff`、
      `isStale`、`uniqueRewriteDocxPath`、`uniqueReportPath`、`renderBatchReportMarkdown`、
      `formatBatchCounts`
- [x] `tests/unit/batch-docs-core.test.mjs` 覆盖设计稿列出的全部分支

## 3. 验证

```bash
npx vitest run tests/unit/batch-docs-core.test.mjs
npm run check:daemon-graph
npm run check:unicode
npm run lint:all
```

## 回滚点

新增模块与一个 doc-compare 导出；revert 后既有对照功能不变。
