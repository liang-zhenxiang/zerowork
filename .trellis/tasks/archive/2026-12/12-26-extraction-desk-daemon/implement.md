# 执行清单 · 抽取存储、执行器与 IPC

## 1. 存储与纯逻辑接缝

- [x] 新增 `src/main/daemon/extract-schemas.js`（目录边界、列表/读取/保存/删除、示例）
- [x] 新增 `src/main/daemon/extract-runner.js`（文件解析、一次性无工具作业、取消/超时、编辑/纳入、导出）

## 2. IPC 与 preload

- [x] 修改 `src/main/daemon/session-files.js` 注册 10 个 handler 与 PUSH
- [x] 修改 `src/shared/ipc.js`、`src/preload/index.js`、`tests/unit/ipc.test.mjs`

## 3. 测试与验证

- [x] `tests/unit/extract-schemas.test.mjs`、`tests/unit/extract-runner.test.mjs`、`tests/unit/extract-ipc.test.mjs`
- [x] `npm run test`、`npm run lint:all`、`npm run check:unicode`

## 回滚点

新增模块与 IPC 通道；revert 后渲染层不会调用（UI 单独提交），既有功能不受影响。
