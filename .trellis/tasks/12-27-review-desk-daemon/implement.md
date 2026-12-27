# 执行清单 · 审阅规则包存储、执行器与 IPC

## 1. 存储与执行器

- [x] 新增 `src/main/daemon/review-rulesets.js`（目录边界、列表/读取/保存/删除、示例、审计）
- [x] 新增 `src/main/daemon/review-runner.js`（文件清单与校验、一次性审阅作业、取消/超时、采纳切换、报告导出）

## 2. IPC 与 preload

- [x] 修改 `src/main/daemon/session-files.js` 注册 9 个 handler 与 PUSH 事件
- [x] 修改 `src/shared/ipc.js`、`src/preload/index.js`、`tests/unit/ipc.test.mjs`

## 3. 测试与验证

- [x] `tests/unit/review-rulesets.test.mjs`、`tests/unit/review-runner.test.mjs`、`tests/unit/review-ipc.test.mjs`
- [x] `npm run test`、`npm run lint:all`、`npm run check:unicode`

## 回滚点

新增模块与 IPC 通道；revert 后渲染层不会调用（UI 单独提交），既有功能不受影响。
