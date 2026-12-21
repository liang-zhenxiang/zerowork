# 执行清单 · Playbook 端到端、文档与 CHANGELOG

## 1. E2E 扩展

- [x] `tests/e2e/playbook.mjs` 增加手动运行 `playbook_run` 溯源与首条消息断言
- [x] 增加自动化绑定剧本触发运行（runRecord 带 playbook）与删除剧本后运行失败断言
- [x] 增加无模型错误可读且不创建空会话断言
- [x] 更新测试文件头覆盖说明；本地通过 `npm run test:gui:playbook`

## 2. 文档

- [x] `docs/USAGE.md` 新增「工作区剧本（Playbook）」一节；命令面板表与自动化章节补入口
- [x] 新增 `docs/adr/ADR-0012-playbook.md`
- [x] `CHANGELOG.md` `[Unreleased]` 新增条目；`node scripts/check-changelog-sections.mjs` 通过

## 3. 验证

```bash
npm run test:gui:playbook
npm run build && npm run check:renderer-assets
npm run check:unicode
npm run lint:all
node scripts/check-changelog-sections.mjs
```

## 回滚点

测试与文档为增量；revert 后产品代码不受影响。
