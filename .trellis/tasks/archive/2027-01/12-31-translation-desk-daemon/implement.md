# 执行清单 · 翻译 daemon 层

- [ ] 新建 `src/main/daemon/translation-glossaries.js`：store 模板、CRUD、2 个内置示例、坏文件 / 符号链接拒绝、审计
- [ ] 新建 `src/main/daemon/translation-runner.js`：文件解析、段落提取、模型门、一次性无工具执行、逐段编辑 / 重译、
      事务导出（md 双语 / docx 插入译段落）、事件与审计
- [ ] `src/shared/ipc.js`、`src/preload/index.js`、`src/main/daemon/session-files.js`：10 条 invoke + `translation:event`
- [ ] 单测：`translation-glossaries.test.mjs`、`translation-runner.test.mjs`、`translation-ipc.test.mjs`、更新 `ipc.test.mjs`
- [ ] `npx vitest run tests/unit/translation-*.test.mjs tests/unit/ipc.test.mjs`、`npm run check:unicode`、`npm run lint:all`

## 回滚点

daemon 模块与 IPC 独立；revert 后既有功能不受影响。
