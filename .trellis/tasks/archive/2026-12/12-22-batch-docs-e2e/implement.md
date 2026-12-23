# 执行清单 · 批量文档端到端、文档与 CHANGELOG

## 1. E2E 扩展

- [x] `tests/e2e/batch-docs.mjs` 补 rewrite 接受（写回 + 版本历史）/拒绝、过期拒写、report 导出与重名
- [x] 补工作区剧本来源、命令面板与剧本页批量入口、无模型 / 取消（不再发请求）断言
- [x] 更新文件头覆盖说明；本地通过 `npm run test:gui:batch-docs`

## 2. 文档

- [x] `docs/USAGE.md` 新增「批量文档工作台」；命令面板表与剧本章节补入口
- [x] 新增 `docs/adr/ADR-0013-batch-docs.md`
- [x] `CHANGELOG.md` `[Unreleased]` 新增条目；`node scripts/check-changelog-sections.mjs` 通过

## 3. 验证

```bash
npm run test:gui:batch-docs
npm run build && npm run check:renderer-assets
npm run check:unicode
npm run lint:all
node scripts/check-changelog-sections.mjs
```

## 回滚点

测试与文档为增量；revert 后产品代码不受影响。
