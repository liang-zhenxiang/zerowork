# 执行清单 · 脱敏工作台端到端、文档与 CHANGELOG

## 1. E2E 扩展

- [x] `tests/e2e/redaction-desk.mjs` 覆盖入口、方案管理、文档筛选、命中类别与上下文、脱敏 / 保留与批量、
      筛选、预览、导出 `.md/.txt/.docx`、重名、越界导出、损坏文档、审计 / 会话 / 原文档不变、浅深截图与窄窗
- [x] `package.json` 接入 `test:gui:redaction-desk` 与 `test:gui`
- [x] 本地 `npm run test:gui:redaction-desk` 通过

## 2. 文档

- [x] `docs/USAGE.md` 新增「脱敏工作台」；命令面板动作表补入口
- [x] 新增 `docs/adr/ADR-0017-redaction-desk.md`
- [x] `CHANGELOG.md` `[Unreleased]` 新增条目；`node scripts/check-changelog-sections.mjs` 通过

## 3. 验证

```bash
npm run test:gui:redaction-desk
npm run build && npm run check:renderer-assets
npm run check:unicode
npm run lint:all
node scripts/check-docs.mjs
node scripts/check-changelog-sections.mjs
```

## 回滚点

测试与文档为增量；revert 后产品代码不受影响。
