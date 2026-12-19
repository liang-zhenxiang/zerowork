# 执行清单 · 速令一次性调用与存入速记

## 1. 纯逻辑与保存

- [ ] 新建 `src/main/daemon/quick-command.js`：动作常量、`buildQuickPrompt`、`deriveQuickNoteName`、`renderQuickNote`、`saveQuickNote`
- [ ] 保存：`<cwd>/速记/`、临时文件 + rename、重名 `（2）`、审计不含正文
- [ ] 单测覆盖提示词/超长/文件名/保存/审计

## 2. 一次性调用

- [ ] `createQuickRunner`：无工具宿主、流式 delta、done/error/cancelled、取消、超时、dispose
- [ ] 单测用假 `createHost` 覆盖全部分支

## 3. IPC 与接线

- [ ] `shared/ipc.js`：`quickRun` / `quickCancel` / `quickSaveNote` / `PUSH.quickEvent`
- [ ] `preload/index.js`：四个方法（`onQuickEvent` 返回取消订阅）
- [ ] `session-files.js`：构造 runner、注册 handlers（`quickSaveNote` 先 `validateWorkspacePath`）

## 4. 验证

```bash
npx vitest run tests/unit/quick-command.test.mjs tests/unit/ipc.test.mjs
npm run check:daemon-graph
npm run check:unicode
npm run lint:all
```

## 回滚点

新增模块与通道；revert 后浮窗无执行/保存能力，既有会话与模型对比不受影响。
