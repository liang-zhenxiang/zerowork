# 执行清单 · 文档对照台

## 顺序与依赖

1. **engine**（#666）：先定数据契约与上限，产出纯函数与单测
2. **ui**（#667）：基于 engine 契约做页面；先假数据跑通布局，再接 IPC
3. **ai**（#668）：store + tools + 解释面板；依赖 engine 的 hunk id
4. **export/docs**（#669）：审阅单、E2E、截图、文档、CHANGELOG

每一步一个提交批次，但同一分支；PR 可以合并为一个（任务与 PR 一对一），
也可以按子任务拆多个 PR —— 以「每个 PR 可独立 CI 通过」为准。

## 每个子任务的验证门

| 子任务 | 最低验证 |
| --- | --- |
| engine | `npx vitest run tests/unit/doc-compare.test.mjs`；覆盖中英文/CRLF/表格/超限/损坏 |
| ui | `npm run test:gui:doc-compare`（真实 Electron）+ 浅色/深色截图 |
| ai | `npx vitest run tests/unit/doc-compare-tools.test.mjs`；引用被改字必须拒绝 |
| export | E2E 导出后重新解析 docx；`npm run lint:all`；`check:unicode` |

## 集成检查（合并前）

```bash
npm run lint:all
npm run test
npm run test:gui:doc-compare
npm run build && npm run check:renderer-assets
```

- 对照台从文件历史与资料库两个入口都能打开
- 深色主题下高亮与引用可读
- 超限/不支持格式/损坏文档有可诊断文案
- 审计里不出现正文
- CHANGELOG `[Unreleased]` 有用户可感知条目

## 回滚点

- UI 单独 revert：保留引擎与 AI，界面回到无入口状态
- 工具单独 revert：对照与导出仍可用，只是没有 AI 解释
- engine 契约一旦被 UI 依赖，变更需同步改两侧测试（同一 PR 内完成）

## 风险观察

- docx 提取是异步外部进程（officeparser / 引擎），测试用夹具而非真实大文件
- GUI 测试在 macOS runner 上可能排队/取消 —— 与既有 GUI 套件同一处置，不新增无限重跑
