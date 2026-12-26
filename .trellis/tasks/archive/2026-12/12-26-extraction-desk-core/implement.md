# 执行清单 · 抽取核心纯逻辑

- [x] 新建 `src/main/daemon/extract-core.js`：常量、EXTRACT_REASONS、normalizeExtractSchema、
      buildExtractPrompt、parseExtractOutput（类型 + 引文核验）、renderExtractCsv、
      renderExtractXlsx、buildExportFileName
- [x] 新建 `tests/unit/extract-core.test.mjs`：schema 校验、提示词（截断/类型要求/instruction）、
      输出解析（围栏/前后说明/缺失/invalid/unverified/ok/非法 JSON）、CSV 转义与 BOM、XLSX 解包
      结构与单元格内容、导出命名清理与重名
- [x] `npx vitest run tests/unit/extract-core.test.mjs`、`npm run check:unicode`、`npm run lint:all`

## 回滚点

只新增独立模块与单测，无调用方；revert 不影响现有功能。
