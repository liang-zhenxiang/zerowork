# 执行清单 · 可核验的 AI 变更解释

## 1. 存储

- [ ] 新建 `src/main/daemon/doc-compare-store.js`：保存/读取对照、追加解释、上限与原子写
- [ ] 单测 `tests/unit/doc-compare-store.test.mjs`：坏 JSON、上限、id 穿越、超大不保存

## 2. 工具与核验

- [ ] 新建 `src/main/daemon/doc-compare-tools.js`：`doc_compare_read` / `doc_compare_explain`
- [ ] 引用核验复用 `report-evidence` 的 normalizeQuote / 长度校验
- [ ] `session-files.js` 注册工具 + `declareReadOnlyTools`
- [ ] `resources/modes/craft.md` 工具白名单加入两个名字
- [ ] 单测 `tests/unit/doc-compare-tools.test.mjs`：命中、改字拒绝、跨侧/不存在 hunk、超限、坏记录

## 3. IPC 与界面

- [ ] `docCompare` 响应带 `compareId`；新增 `docCompareExplanations`
- [ ] `doc-compare-core.js` 增加 `buildExplainPrompt` / `highlightSegments` / `hunkIndex`
- [ ] 对照台「AI 变更说明」折叠区：按钮、轮询、空态、超时、引用点击高亮
- [ ] E2E：mock 模型 → 生成解释 → 引用可点；错误引用不落盘（可用单测覆盖）

## 4. 验证

```bash
npx vitest run tests/unit/doc-compare-store.test.mjs tests/unit/doc-compare-tools.test.mjs tests/unit/doc-compare-core.test.mjs
npm run build
npm run test:gui:doc-compare
npm run lint:all
npm run check:unicode
```

## 回滚点

工具与存储独立；revert 后对照台回到「只有差异、没有 AI 说明」，引擎与界面不受影响。
