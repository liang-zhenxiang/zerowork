# 执行清单 · 审阅单导出与端到端

## 1. 导出模块

- [ ] `src/main/daemon/doc-compare-export.js`：`buildReviewHtml` + `exportCompareReview`
- [ ] 复用 `doc-compare-store.readCompareRecord`、`report-compose` 同款 ensure/convert
- [ ] 固定标题 + 编号不覆盖；审计不记正文
- [ ] 单测 `tests/unit/doc-compare-export.test.mjs`：HTML 转义/确定性/编号/失败清理/坏 id

## 2. IPC 与界面

- [ ] `docCompareExport` 通道（shared/preload/session-files）
- [ ] 对照台 header「导出审阅单」：导出中禁用、成功/失败 toast
- [ ] 有 compareId 才显示；无记录时说明原因

## 3. E2E / 文档

- [ ] `tests/e2e/doc-compare.mjs` 增加导出用例（运行时未就绪则 skip）
- [ ] `docs/USAGE.md` 新增「文档对照台」章节
- [ ] CHANGELOG `[Unreleased]` 记入用户可感知变化

## 4. 验证

```bash
npx vitest run tests/unit/doc-compare-export.test.mjs
npm run build && npm run check:renderer-assets
npm run test:gui:doc-compare
npm run lint:all
npm run check:unicode
```

## 回滚点

导出独立；revert 后对照与 AI 说明仍可用，只是没有导出按钮。
