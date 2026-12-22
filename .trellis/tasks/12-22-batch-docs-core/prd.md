# PRD · 批量文档模型、提示词与差异

子任务：`.trellis/tasks/12-22-batch-docs-core/`　父任务：`12-22-batch-docs`　Issue：#735

## 需求

- 纯逻辑 `batch-docs-core.js`（不 import Electron）：
  - 工作区文档选择校验：`docx` / `md` / `markdown` / `txt`，2–30 份；路径在工作区内、拒绝
    符号链接、单文件大小上限（与 `doc-compare` 的口径一致，可复用其常量/校验）；去重
  - 每份提示词组装：自定义指令或工作区 Playbook（复用 `playbook-core` / `playbook-run`），
    附文档原文（`extractDocument` 提取并显式标出截断/页数说明），并约束输出格式
  - 两种模式：`rewrite`（输出改写后的完整文档）与 `report`（输出审阅/提取结果的 Markdown）
  - 结果规范化：去掉模型外层代码围栏、统一换行、空结果拒绝
  - 逐份差异：复用 `doc-compare` 的分段 diff 口径（可抽纯函数或在 core 调 compare 的纯逻辑），
    输出 `{stats, rows}` 或等价结构供界面展示；限制大 diff 预算
  - 过期判据：原始文件 SHA-256 与运行前快照比较（`stale`）
  - docx 改写产物命名：`<原文件名>（改写）.docx` 落在同目录，重名追加 `（2）`；汇总报告文件名
    `批量审阅-YYYYMMDD-HHmm.md`
  - 汇总报告 Markdown 生成（按文件分节、统计、截断说明）
- 单测覆盖校验、提示词、规范化、差异、过期、命名、报告与边界（中文路径、空文件、超长截断）

## 验收

- [ ] 纯逻辑可单测，不启动 Electron、不调真实模型
- [ ] 错误用 `{ ok:false, reason, message }` 或既有同风格表达，中文可诊断
- [ ] `npm run check:unicode` 与 `lint:all` 通过

## 入手位置

- 新增 `src/main/daemon/batch-docs-core.js`（必要时 `batch-docs-store.js`）
- 参考 `src/main/daemon/doc-compare.js`、`doc-compare-sources.js`、`doc-extract.js`、
  `playbook-core.js`、`playbook-run.js`、`version-store.js`
- 新增 `tests/unit/batch-docs-core.test.mjs`
