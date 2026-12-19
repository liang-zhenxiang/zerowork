# 执行清单 · 全局速令浮窗

## 顺序

1. **shell**（#706）：窗口壳 + 热键 + 剪贴板边界 + 状态
2. **daemon**（#707）：一次性调用 + 取消 + 存入速记 + 审计
3. **ui**（#708）：浮窗视图、动作、流式结果、键盘、双主题
4. **e2e**（#709）：入口、设置状态、真实 Electron E2E、文档

## 每个子任务的验证门

| 子任务 | 最低验证 |
| --- | --- |
| shell | `npx vitest run tests/unit/quick-window.test.mjs`；热键失败降级 |
| daemon | `npx vitest run tests/unit/quick-command.test.mjs`；假 runner 流式/取消/保存 |
| ui | `npm run build`；`npm run test:gui:quick-command`；浅/深截图 |
| e2e | 真实 Electron 全链路；`check:unicode`、`lint:all` |

## 集成检查（合并前）

```bash
npm run lint:all
npm run test
npm run test:gui:quick-command
npm run build && npm run check:renderer-assets
```

- 主窗口热键 `Shift+Alt+W` 回归不受影响
- 浮窗打开不污染侧栏会话/统计
- 存入速记文件内容、重名、审计均符合设计
- CHANGELOG `[Unreleased]` 分类正确

## 回滚点

- 主进程壳独立：revert 后无热键与浮窗，主窗口不变
- daemon 一次性调用独立：revert 后浮窗无执行能力，但不影响既有会话
- 渲染层按 `?mode=quick` 分支，主界面不受影响
