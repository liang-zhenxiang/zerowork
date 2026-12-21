# 执行清单 · Playbook 模型、存储与示例

## 1. 纯逻辑

- [x] 新建 `src/main/daemon/playbook-core.js`：常量、`parsePlaybook`、`serializePlaybook`、
      `derivePlaybookId`、`interpolatePlaybook`、`validatePlaybookInputs`、`composePlaybookPrompt`
- [x] `tests/unit/playbook-core.test.mjs` 覆盖解析 / 往返 / 插值 / 校验 / compose / id / quick

## 2. 存储与示例

- [x] 新建 `src/main/daemon/playbooks.js`：`playbooksDir`、`listPlaybooks`、`readPlaybook`、
      `savePlaybook`、`deletePlaybook`、`samplePlaybooks`
- [x] 路径边界、符号链接防线、原子写与失败清理
- [x] `tests/unit/playbooks.test.mjs` 覆盖临时目录读写删、skipped、越界、符号链接、示例

## 3. 验证

```bash
npx vitest run tests/unit/playbook-core.test.mjs tests/unit/playbooks.test.mjs
npm run check:daemon-graph
npm run check:unicode
npm run lint:all
```

## 回滚点

新增模块与测试；revert 后无既有行为变化。
