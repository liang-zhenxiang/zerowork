# 执行清单 · 翻译核心纯逻辑

- [ ] 新建 `src/main/daemon/translation-core.js`：常量 / 语言表 / reason 闭集、`normalizeTranslationLanguage`、
      `translationLanguageLabel`、`normalizeTranslationGlossary`、`splitTextParagraphs`、`buildTranslationPrompt`、
      `parseTranslationOutput`、`renderBilingualMarkdown`、`buildTranslationFileName`
- [ ] 新建 `tests/unit/translation-desk-core.test.mjs`：语言校验、术语表校验 / 重复 / 上下限、段落拆分（md / txt）、
      提示词（术语映射 / 补充要求 / 截断 / 空段落）、解析（围栏 / 未知 id / 非对象 / 缺段 / 重复 id / 非法 JSON）、
      双语渲染、文件名清理 / 落回 .md / 重名 / 长度 / 保留名
- [ ] `npx vitest run tests/unit/translation-desk-core.test.mjs`、`npm run check:unicode`、`npm run lint:all`

## 回滚点

只新增独立模块与单测，无调用方；revert 不影响现有功能。
