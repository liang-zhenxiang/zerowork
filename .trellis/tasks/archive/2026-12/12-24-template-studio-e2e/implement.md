# 执行清单 · 模板工坊端到端、文档与 CHANGELOG

## 1. E2E 扩展

- [x] `tests/e2e/template-studio.mjs` 覆盖入口、新建/编辑/删除模板、手动生成、CSV 批量、
      不覆盖重名、整批拒绝、历史旧版、docx 模板导入/预览/生成（含运行时未就绪分支）、审计、
      浅/深截图与窄窗
- [x] `package.json` 更新 `test:gui:template-studio` 与 `test:gui`
- [x] 本地 `npm run test:gui:template-studio` 通过

## 2. 文档

- [x] `docs/USAGE.md` 新增「文档模板工坊」；命令面板与剧本章节相邻位置补入口说明
- [x] 新增 `docs/adr/ADR-0014-doc-template-studio.md`
- [x] `CHANGELOG.md` `[Unreleased]` 新增条目；`node scripts/check-changelog-sections.mjs` 通过

## 3. 验证

```bash
npm run test:gui:template-studio
npm run build && npm run check:renderer-assets
npm run check:unicode
npm run lint:all
node scripts/check-changelog-sections.mjs
```

## 回滚点

测试与文档为增量；revert 后产品代码不受影响。
