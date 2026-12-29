# 执行清单 · 脱敏核心纯逻辑

- [x] 新建 `src/main/daemon/redaction-core.js`：常量 / 类别表 / reason 闭集、`normalizeRedactionProfile`、
      `findRedactionHits`（6 类内置 + 自定义词、边界与校验、重叠合并、500 条上限）、`applyRedaction`、
      `buildHitContext`、`buildRedactionFileName`
- [x] 新建 `tests/unit/redaction-desk-core.test.mjs`：每类命中的正反例与边界（更长数字串 / 非法校验码 / 非法 IP 等）、
      重叠合并、自定义词大小写与去重、方案校验（空、超长、非法类别、类别 + 自定义词至少一项）、
      替换与保留、上下文裁剪、文件名清理 / 保留名 / 重名 / 长度
- [x] `npx vitest run tests/unit/redaction-desk-core.test.mjs`、`npm run check:unicode`、`npm run lint:all`

## 回滚点

只新增独立模块与单测，无调用方；revert 不影响现有功能。
