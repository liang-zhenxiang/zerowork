# 执行清单 · 文件触发端到端、文档与防自触发

## 1. E2E

- [ ] 新建 `tests/e2e/automation-file-trigger.mjs`（真实 Electron + 真实 fs.watch + mock 模型）
- [ ] 覆盖：匹配触发、不匹配/忽略不触发、冷却、自触发只合并一次、停用/启用
- [ ] `package.json` 增加 `test:gui:automation-file-trigger`（并接入 `test:gui` 链）
- [ ] 浅色截图（卡片 + 运行记录）

## 2. 文档

- [ ] `docs/USAGE.md` 自动化章节新增「文件变化触发」
- [ ] CHANGELOG `[Unreleased]` 补全文件触发条目

## 3. 验证

```bash
npm run build
npm run test:gui:automation-file-trigger
npm run lint:all
npm run check:unicode
```

## 回滚点

仅新增测试与文档；revert 不影响功能。
