# PRD · 双语对照翻译台页面、入口、样式与最小 E2E

子任务：`.trellis/tasks/12-31-translation-desk-ui/`　Issue：#818

## 需求

- 新增 `src/renderer/src/translation-core.js` 与 `tests/unit/translation-ui-core.test.mjs`：
  - 步骤、语言列表 / 标签、文件 / 术语表上限、状态元数据（文件、段落）、筛选
  - `filterTranslationFiles(files,{query,typeFilter})`（全部 / Word / Markdown / 文本）
  - 术语表草稿 `newGlossaryDraft` / `glossaryToDraft` / `sampleToDraft` / `validateGlossaryDraft`（与 daemon 同口径）
  - `canProceedStep1({selectedCount,targetLanguage,glossary})` / `selectionSummary`、段落计数 / `filterParagraphs`、
    `jobProgressPercent` / `jobSummaryText`、`applyTranslationEvent`（终态不回退）、`exportSummary`
- 新增 `TranslationDeskView` 并接入侧栏「双语翻译台」与命令面板「打开双语翻译台」（路由 `translation`，
  `data-translation-page` / `data-translation-step`）：
  - 第 1 步：左列文档搜索 / 类型筛选 / 多选 1–10；右列翻译设置（目标语言下拉 7 项、源语言下拉 auto + 7 项；术语表
    卡片 / 示例 / 新建编辑删除 / 术语行 source→target 增删与校验；不选术语表也可翻译）；吸底摘要与下一步
  - 第 2 步：文档 / 语言 / 术语表回顾；补充要求 textarea（可选 ≤1000 字）；吸底上一步 / 开始翻译（N 份）；错误可读
  - 第 3 步：作业头（状态、语言、术语表、进度、计数、取消二次确认、新建确认、顶部导出）；文档状态列表（折叠）；
    状态筛选全部 / 已翻译 / 未翻译；按文档分组的双语句子对照卡片（段落编号、原文 / 译文并排或上下、状态徽章）；
    译文「编辑译文」保存与「重译本段」按钮（running 时禁用）；导出区默认 `双语结果`、结果摘要、错误与 toast
- `.translation-*` 样式只用既有 token、浅 / 深 / ≤900px 单列；类名冲突基线无新增
- `tests/e2e/translation-desk.mjs` 最小真实 Electron 链路（mock SSE 模型）接入 `test:gui:translation-desk` 与 `test:gui`；
  浅 / 深截图、窄窗
- 资深 UI/UX 设计师评审并迭代；关联 GUI 回归通过

## 验收

- [ ] `npx vitest run tests/unit/translation-ui-core.test.mjs`、`npm run test:gui:translation-desk`、构建 / 产物契约 /
      unicode / lint:all 通过；关联 GUI 回归通过

## 入手位置

- 新增 `src/renderer/src/translation-core.js`、`tests/unit/translation-ui-core.test.mjs`、`tests/e2e/translation-desk.mjs`
- 修改 `src/renderer/src/app.js`、`src/renderer/src/app.css`、`package.json`

## 难度

中偏难
