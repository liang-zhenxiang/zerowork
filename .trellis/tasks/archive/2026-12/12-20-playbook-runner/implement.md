# 执行清单 · Playbook IPC、运行与自动化绑定

## 1. 编排模块与单测

- [x] 新建 `src/main/daemon/playbook-run.js`：`composePlaybookRun`、`composeAutomationPlaybookPrompt`
- [x] 新建 `tests/unit/playbook-run.test.mjs` 覆盖成功/缺剧本/缺必填/补充说明/坏输入

## 2. IPC 与手动运行

- [x] `shared/ipc.js` 新增 `playbookList/Save/Delete/Samples/Compose/Run` 通道常量
- [x] `preload/index.js` 暴露同名 bridge 方法
- [x] `session-files.js` 注册 handlers：list/samples/save/delete/compose/run；事件日志不写正文
- [x] `session-host.js` 新增 `markPlaybookRun({id,name})` 写 `playbook_run` custom 条目
- [x] 手动运行先校验模型可用，再 `newTask(root)` + 标记 + 发送 prompt

## 3. 自动化绑定

- [x] `automation.js` `parseTask` 校验 `playbook` 形状
- [x] `session-files.js` `saveAutomation` 三态处理与完整校验、prompt 可空规则
- [x] `createAutomationRunExecutor` 用剧本组装 prompt，失败不创建宿主；`outcome.playbook` 进 runRecord
- [x] 调度器 runRecord 写入 `playbook` 字段

## 4. 验证

```bash
npx vitest run tests/unit/playbook-run.test.mjs tests/unit/ipc.test.mjs tests/unit/automation*.test.mjs
npm run check:daemon-graph
npm run check:unicode
npm run lint:all
```

## 回滚点

新增模块/通道与自动化可选字段；revert 后剧本页不可用、既有自动化行为不变。
