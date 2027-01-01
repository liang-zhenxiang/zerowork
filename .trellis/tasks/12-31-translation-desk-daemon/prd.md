# PRD · 翻译术语表存储、执行器与导出 IPC

子任务：`.trellis/tasks/12-31-translation-desk-daemon/`　Issue：#817

## 需求

- 新增 `src/main/daemon/translation-glossaries.js`：
  - 术语表存 `<工作区>/.zerowork/glossaries/<id>.json`（`{ version:1, name, description, entries }`）；
    id 规则 / 派生 / 重名编号 / 原子写 / 坏文件 `unloaded` / 逐层 lstat 与 realpath 拒绝符号链接与越界与
    `redaction-profiles.js` 同口径
  - `listTranslationGlossaries` / `readTranslationGlossary` / `saveTranslationGlossary` / `deleteTranslationGlossary` /
    `sampleTranslationGlossaries`：内置「中英商务术语」（甲方→Party A、乙方→Party B、合同→Contract、
    保密信息→Confidential Information、违约责任→Liability for Breach of Contract、不可抗力→Force Majeure）与
    「中英产品术语」（用户→User、需求→Requirement、迭代→Iteration、发布→Release、缺陷→Defect、文档→Documentation）
    两个只读示例；保存 / 删除审计只记文件名，不记术语正文
- 新增 `src/main/daemon/translation-runner.js`：
  - `listTranslationFiles(workspaceDir)`（`.docx/.md/.markdown/.txt`）、`resolveTranslationFiles({ workspaceDir, paths })`
    （1–10 份、≤20 MiB、非空、白名单、去重、逐层拒绝符号链接与越界）
  - `createTranslationRunner(deps)`：`start` / `cancel` / `getState` / `updateParagraphTranslation` /
    `retranslateParagraph` / `exportReport`（或 `export`）
    - `start({ workspaceDir, paths, targetLanguage, sourceLanguage?, glossary?, instruction? })`：校验语言 / 术语表 /
      补充要求 → 单 running 互斥（busy）→ 文件解析 → 模型门（getModelKey / getCatalog，缺模型、模型不可用、
      目录错误在创建作业前拒绝）→ 逐份顺序翻译：每份解析段落（文本用 `splitTextParagraphs`，docx 用正文段落后
      非空 trim 段落）；正文 >24000 字符或 >300 段单份失败（`too-long` / `too-many-paragraphs`，不静默截断）；
      每份构建提示词并走一次性无工具内存会话（`toolsOverride: []`、`extensions: []`、`inMemorySession: true`、
      `markCompareRun`），单份 120 秒超时；取消后不再发起下一份并 abort 当前宿主；`parseTranslationOutput`
      结果写回段落（缺失为 `missing`）；单份失败不拖垮其它份
    - 公开 job：`{ id, targetLanguage, sourceLanguage, glossary:{ name, entryCount }, instruction, createdAt, status,
      counts, files }`；文件 `{ index, relPath, name, ext, size, status, paragraphs:[{ id, source, translation,
      status:"done"|"missing" }], counts:{ total, translated, missing }, error?, truncated? }`；不含绝对路径 /
      sha256 / 原始内部映射
    - `updateParagraphTranslation({ jobId, fileIndex, paragraphId, text })`：非 running；text ≤5000 字；空文本
      置 `missing`；emit file + job；返回 `{ ok:true, job }`
    - `retranslateParagraph({ jobId, fileIndex, paragraphId })`：非 running；重新做模型门；对单段构造一次性
      无工具调用并解析更新该段（失败保留原文与状态）；emit；返回 `{ ok:true, job }`
    - `export`：默认 `双语结果/`（可改工作区内相对目录，拒绝符号链接 / 越界 / 根 / `..`）；导出成功扫描的文档：
      `.md/.markdown/.txt` 渲染双语 Markdown；`.docx` 解析 `word/document.xml` 并在每个有原文的段落后插入
      译段落（克隆原段落 XML，保留段落 / 运行属性，把首个 `<w:t>` 文本设为译文、其余清空；缺失写「（未翻译）」）；
      其余 zip 条目内容保留；文件名按 core；导出前复核源文件 sha256 未变化；先准备全部字节再 `wx` 排他写，
      重名追加编号、失败清理已写文件不留半成品、不覆盖；返回 `{ ok:true, files:[{fileName,relPath,bytes}], documents,
      paragraphs, translated, missing, bytes }`
    - 作业按工作区隔离、最多保留 10 个已完成作业；事件 `PUSH.translationEvent`（`file` / `job`）；审计只记相对路径、
      文档数、已翻译段数、字节数；**不记原文、译文、术语正文或补充要求**；不创建会话 / 历史
- IPC：`src/shared/ipc.js` / `src/preload/index.js` / `src/main/daemon/session-files.js`：10 条 invoke
  （`translation:list-files`、`translation:list-glossaries`、`translation:save-glossary`、`translation:delete-glossary`、
  `translation:start`、`translation:state`、`translation:cancel`、`translation:update-paragraph`、
  `translation:retranslate-paragraph`、`translation:export`）+ `PUSH.translationEvent`，事件日志
  `translation_glossary_saved/deleted`、`translation_started`、`translation_start_failed`、`translation_finished`、
  `translation_exported`
- 单测：`translation-glossaries.test.mjs`、`translation-runner.test.mjs`、`translation-ipc.test.mjs`，更新 `ipc.test.mjs`

## 验收

- [ ] 新增 / 更新单测通过；`npm run check:unicode`、`npm run lint:all` 通过
- [ ] 导出不覆盖、失败不留半成品、原文档不变；审计与公开事件不泄露原文 / 译文 / 术语正文 / 绝对路径

## 入手位置

- 新增 `translation-glossaries.js`、`translation-runner.js` 与测试；修改 `session-files.js`、`src/shared/ipc.js`、
  `src/preload/index.js`、`tests/unit/ipc.test.mjs`
- 参考 `review-runner.js`（一次性宿主 / 模型门 / 事件）、`redaction-runner.js`（sha256、事务导出、docx 解析）

## 难度

中偏难
