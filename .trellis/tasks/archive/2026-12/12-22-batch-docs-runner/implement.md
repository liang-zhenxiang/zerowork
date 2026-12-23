# 执行清单 · 批量文档执行器、接受写回与 IPC

## 1. 执行器

- [x] 新建 `src/main/daemon/batch-docs-runner.js`：`createBatchRunner(deps)` 与
      `start/cancel/getState/accept/reject/exportReport`（按 design.md 状态机与写回顺序）
- [x] 单测 `tests/unit/batch-docs-runner.test.mjs` 覆盖状态机、取消/超时、接受/拒绝/过期、
      docx 新文件、报告导出与失败清理

## 2. IPC 接线

- [x] `shared/ipc.js` 新增 7 个 `batchDocs*` 通道与 `PUSH.batchDocsEvent`
- [x] `preload/index.js` 暴露同名 bridge 与 `onBatchDocsEvent`
- [x] `session-files.js` 注册 handlers、构造 runner（注入真实依赖与 engineDir）、
      推事件、playbook 指令组装、工作区根校验、兜底返回

## 3. 验证

```bash
npx vitest run tests/unit/batch-docs-runner.test.mjs tests/unit/ipc.test.mjs tests/unit/playbook*.test.mjs
npm run check:daemon-graph
npm run check:unicode
npm run lint:all
```

## 回滚点

新增模块、通道与可选 runner；revert 后既有功能不受影响。
