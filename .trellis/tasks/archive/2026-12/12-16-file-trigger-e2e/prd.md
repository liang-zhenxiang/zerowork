# PRD · 文件触发端到端、文档与防自触发

子任务：`.trellis/tasks/12-16-file-trigger-e2e/`　父任务：`12-16-file-trigger`　Issue：#690

## 需求

- E2E：隔离工作区 → 界面创建文件触发任务 → 写匹配文件 → mock 模型收到文件上下文并运行成功 → 记录含触发文件
- 不匹配文件、忽略目录、临时文件不触发；冷却期不重复
- 自触发：运行中/结束后写同目录只合并一次，不风暴
- 停用后不触发，重新启用恢复
- 文档 `docs/USAGE.md` 自动化章节新增「文件变化触发」：配置、边界、与定时/值守规矩关系、不该用的场景
- CHANGELOG `[Unreleased]` 分类正确；必要时 ADR（生命周期与防自触发）
- lint/unicode/build/产物契约全绿

## 验收

- [ ] E2E 至少一条真实触发链路，watch 超时有明确失败而不是挂住
- [ ] 冷却与自触发有断言
- [ ] 文档写清「只监视任务目录内」「不读文件内容」「平台限制」
- [ ] 老自动化 GUI 回归通过

## 入手位置

`tests/e2e/automation-file-trigger.mjs`、`docs/USAGE.md`、`docs/adr/`、`CHANGELOG.md`。
