# 执行清单 · 目录触发器

## 顺序

1. **model**（#687）：schema + 纯策略；先钉死匹配/限流语义
2. **service**（#688）：watcher 生命周期 + 接入调度器
3. **ui**（#689）：表单、预览、运行记录
4. **e2e/docs**（#690）：真实 Electron + 文档 + CHANGELOG

## 每个子任务的验证门

| 子任务 | 最低验证 |
| --- | --- |
| model | `npx vitest run tests/unit/file-trigger-policy.test.mjs tests/unit/automation.test.mjs` |
| service | `npx vitest run tests/unit/file-watcher.test.mjs`；真实临时目录 fs.watch 冒烟 |
| ui | `npm run test:gui:automation-file-trigger` + 浅/深截图 |
| e2e | 真实 Electron 写文件触发一次；冷却/自触发不重复 |

## 集成检查（合并前）

```bash
npm run lint:all
npm run test
npm run test:gui:automation-file-trigger
npm run build && npm run check:renderer-assets
```

- 老任务行为不变（回归自动化既有 GUI）
- 保存非法目录/平台时明确拒绝
- 运行记录含触发文件且不写正文
- CHANGELOG `[Unreleased]` 分类正确

## 回滚点

- 策略/服务独立：revert 后文件任务无法创建，老定时任务不受影响
- UI 独立：revert 后仍可通过 JSON 编辑文件任务（若服务已合入）
- 不删除 `tasks.json` 已有字段；回滚不会丢任务

## 风险观察

- GUI runner 偶发未分配；E2E 时序以「等待事件 + 超时」写，不用固定 sleep
- 文件系统事件在 CI 上可能合并；测试用临时目录与明确写入，断言「至少一次且不风暴」
