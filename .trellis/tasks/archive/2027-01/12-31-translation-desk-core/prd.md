# PRD · 翻译核心：语言/术语表校验、提示词、译文解析与双语渲染纯逻辑

子任务：`.trellis/tasks/12-31-translation-desk-core/`　Issue：#816

## 需求

- 新增 `src/main/daemon/translation-core.js`（不 import Electron / fs / 模型）：
  - 常量：`TRANSLATION_TARGET_LANGUAGES`（zh-CN 简体中文 / en English / ja 日本語 / ko 한국어 / fr Français /
    de Deutsch / es Español）；`TRANSLATION_SOURCE_LANGUAGES`（auto 自动识别 + 以上 7 个）；
    `TRANSLATION_MIN_FILES=1`、`TRANSLATION_MAX_FILES=10`、`TRANSLATION_MAX_FILE_BYTES=20*1024*1024`、
    `TRANSLATION_MAX_TEXT_CHARS=24000`、`TRANSLATION_MAX_PARAGRAPHS=300`、`TRANSLATION_MAX_GLOSSARY_ENTRIES=100`、
    `TRANSLATION_MAX_TERM_SOURCE_LENGTH=60`、`TRANSLATION_MAX_TERM_TARGET_LENGTH=60`、
    `TRANSLATION_MAX_GLOSSARY_NAME=60`、`TRANSLATION_MAX_GLOSSARY_DESCRIPTION=200`、
    `TRANSLATION_MAX_INSTRUCTION=1000`、`TRANSLATION_MAX_FILE_NAME_CHARS=100`、`TRANSLATION_REASONS` 闭集
  - `normalizeTranslationLanguage(code, { allowAuto })` 与 `translationLanguageLabel(code)`：校验目标 / 源语言
  - `normalizeTranslationGlossary(input)`：name 必填 ≤60、description ≤200、entries 1–100；每项 `{source,target}`
    为非空字符串 trim 后 1–60 字；重复 source（大小写不敏感）拒绝并带 `entryIndex`；返回 `{ok:true, glossary}`
    或 `{ok:false, reason, message, entryIndex?}`
  - `splitTextParagraphs(text, ext)`：`.md/.markdown` 按空行分块、`.txt` 按非空行；trim 后去空；返回字符串数组
  - `buildTranslationPrompt({ docName, ext, paragraphs, targetLanguage, sourceLanguage, glossary, instruction, maxChars })`：
    目标 / 源语言标签、术语映射列表（`- source → target`）、补充要求（空写占位）、逐段编号列表 `[1] ...`、
    输出形状 `{ "translations": [ { "id": 1, "text": "..." } ] }` 与规则（逐段翻译、保持 id / 顺序、不合并拆分、
    术语命中按映射、不输出解释）；超过 `maxChars` 时截断并前后标注；空段落数组拒绝
  - `parseTranslationOutput(raw, { paragraphs })`：去围栏 / 前后说明取 JSON；`translations` 缺失或非数组返回
    `invalid-output`；按整数 id 映射到 1..N（非对象 / 未知 id / 空 text 跳过，重复 id 取首个）；返回
    `{ ok:true, paragraphs:[{ id, source, translation, status:"done"|"missing" }], counts:{ total, translated, missing } }`
  - `renderBilingualMarkdown({ documentName, targetLanguage, paragraphs, now })`：`# 双语对照 · <name>（<target label>）`、
    生成时间、按段落给出 `## 1` / `**原文**` / `**译文**`（缺失写 `（未翻译）`）；不丢原文、不丢未翻译标记
  - `buildTranslationFileName({ originalName, now, taken })`：`双语-<原主名>-YYYYMMDD-HHmm.<ext>`；`.docx` 保持
    `.docx`，其余回落 `.md`；清理非法字符 / Windows 保留名、空主名回落「文件」、重名大小写不敏感追加 `（2）`、
    总长 ≤100
- 新增 `tests/unit/translation-desk-core.test.mjs` 覆盖所有规则与边界

## 验收

- [ ] `npx vitest run tests/unit/translation-desk-core.test.mjs`、`npm run check:unicode`、`npm run lint:all` 通过
- [ ] 模块无 Electron / fs / 模型依赖

## 入手位置

- 新增 `src/main/daemon/translation-core.js`、`tests/unit/translation-desk-core.test.mjs`
- 参考 `review-core.js` / `redaction-core.js`（JSON 提取、文件名清理、reason 闭集）

## 难度

中等（适合首次贡献）
