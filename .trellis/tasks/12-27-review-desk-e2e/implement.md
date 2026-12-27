# 执行清单 · 审阅规则台端到端、文档与 CHANGELOG

## 1. E2E 扩展

- [x] `tests/e2e/rules-review.mjs` 覆盖入口、规则包保存 / 编辑 / 示例 / 删除、审阅运行与请求体断言、
      引文已核对 / 待核对与严重级别、损坏文档单份失败、采纳 / 忽略与筛选、报告导出内容与重名、
      无模型、取消、审计不含引文与正文、不创建会话、原文档不变、浅 / 深截图与窄窗
- [x] `package.json` 接入 `test:gui:rules-review` 与 `test:gui`
- [x] 本地 `npm run test:gui:rules-review` 通过

## 2. 文档

- [x] `docs/USAGE.md` 新增「审阅规则台」；命令面板动作表补入口
- [x] 新增 `docs/adr/ADR-0016-review-desk.md`
- [x] `CHANGELOG.md` `[Unreleased]` 新增条目；`node scripts/check-changelog-sections.mjs` 通过

## 3. 验证

```bash
npm run test:gui:rules-review
npm run build && npm run check:renderer-assets
npm run check:unicode
npm run lint:all
node scripts/check-docs.mjs
node scripts/check-changelog-sections.mjs
```

## 回滚点

测试与文档为增量；revert 后产品代码不受影响。
