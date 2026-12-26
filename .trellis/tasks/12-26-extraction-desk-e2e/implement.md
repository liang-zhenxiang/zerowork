# 执行清单 · 抽取台端到端、文档与 CHANGELOG

## 1. E2E 扩展

- [x] `tests/e2e/extraction-desk.mjs` 覆盖入口、方案保存/示例/删除、抽取运行与请求体断言、状态
      （ok/unverified/invalid/missing）、单元格编辑、行纳入、CSV/XLSX 导出与重名、无模型、取消、
      原文档不变、无新会话、审计不含值、浅/深截图与窄窗
- [x] `package.json` 接入 `test:gui:extraction-desk` 与 `test:gui`
- [x] 本地 `npm run test:gui:extraction-desk` 通过

## 2. 文档

- [x] `docs/USAGE.md` 新增「资料抽取台」；命令面板动作表补入口
- [x] 新增 `docs/adr/ADR-0015-extraction-desk.md`
- [x] `CHANGELOG.md` `[Unreleased]` 新增条目；`node scripts/check-changelog-sections.mjs` 通过

## 3. 验证

```bash
npm run test:gui:extraction-desk
npm run build && npm run check:renderer-assets
npm run check:unicode
npm run lint:all
node scripts/check-changelog-sections.mjs
```

## 回滚点

测试与文档为增量；revert 后产品代码不受影响。
