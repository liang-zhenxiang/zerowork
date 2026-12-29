# 执行清单 · 脱敏 daemon 层

- [x] 新建 `src/main/daemon/redaction-profiles.js`：store 路径校验、list/read/save/delete/samples、原子写、审计
- [x] 新建 `src/main/daemon/redaction-runner.js`：文件解析、文本 / docx 扫描、作业与事件、逐条与批量决策、
      事务导出（源哈希校验、wx、失败清理）、公开状态脱敏
- [x] `src/shared/ipc.js`：登记 10 条 INVOKE + `PUSH.redactionEvent`
- [x] `src/preload/index.js`：桥接 10 个方法与 `onRedactionEvent`
- [x] `src/main/daemon/session-files.js`：创建 runner、注册 handler、事件日志、公开事件推送
- [x] 新增 / 更新单测：`redaction-profiles.test.mjs`、`redaction-runner.test.mjs`、`redaction-ipc.test.mjs`、
      `ipc.test.mjs`
- [x] 运行 `npx vitest run tests/unit/redaction-*.test.mjs tests/unit/ipc.test.mjs`、`npm run check:unicode`、
      `npm run lint:all`

## 回滚点

daemon 模块与 IPC 独立于既有功能；revert 后既有通道与页面不变。
