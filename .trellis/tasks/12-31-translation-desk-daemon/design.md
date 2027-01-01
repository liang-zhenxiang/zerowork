# 设计 · 翻译 daemon 层

## 术语表存储（translation-glossaries.js）

- 与 `redaction-profiles.js` 同一套 store 模板：`.zerowork/glossaries/<id>.json`；id 允许 Unicode 字母 / 数字 / `_` / `-`
  且 ≤64；新建重名自动编号；原子写（同目录临时文件 + rename）；坏 JSON / 非法术语表 / 非法文件名进 `unloaded`；
  目录 / 文件 / `.zerowork` 逐层 lstat + realpath 拒绝符号链接与越界；保存 / 删除审计只记 `术语表保存：<id>.json`
  / `术语表删除：<id>.json`。
- 内置示例两个只读深拷贝、不自动写盘（中英商务术语 / 中英产品术语，各 6 对）。

## 段落提取与 docx 双语导出

- 文本文件：`readFileSync(..., "utf8").replace(/^BOM/, "")`；先按 core `splitTextParagraphs` 拆分；空文本 /
  无段落 `empty-file`；超过 24000 字符 `too-long`；超过 300 段 `too-many-paragraphs`。
- `.docx`：`parseDocxBody`（复用 `redaction-runner.js` 导出的解析器）取正文段落与 `word/document.xml` 文本；
  保留有非空文本的段落并记录段落索引；同样应用字符 / 段数上限；损坏 zip / 缺 `word/document.xml` 为
  `parse-failed`；扫描时记录 sha256（私有）。
- docx 双语导出：重新读取源文件并复核 sha256；用 `parseDocxBody` 重建段落映射；按 `paragraphs` 中段落 id 对应
  到原段落；对每个原段落克隆 XML，把其 `<w:t>` 节点内容改为译文（首个节点写 `translation || "（未翻译）"`，其余置空，
  必要时保留 `xml:space="preserve"`），插在原段落 XML 之后；其余 XML 不变；用 JSZip 替换 `word/document.xml` 后
  `generateAsync({type:"nodebuffer", compression:"DEFLATE"})`。页眉页脚 / 批注 / 文本框 / 嵌入对象按 v1 边界原样保留。
- `.md/.markdown/.txt`：按 core `renderBilingualMarkdown` 生成 Markdown 文本（UTF-8）。

## 作业、模型调用与决策

- `createTranslationRunner(deps)` 注入：`getModelKey`、`getCatalog`、`createHost ?? SessionHost.create`、
  `getThinkingLevel`、`resources`、`isTempCwd`、`now`、`audit`、`pushEvent`、`reportError`。所有副作用可注入，
  单测用假宿主 / 假目录 / 假时钟不启动 Electron、不调真实模型。
- `start` 校验顺序：参数对象 → targetLanguage / sourceLanguage → optional glossary（core 规范化，空不启用）→
  instruction ≤1000 → 单 running 互斥 → resolve files → 模型门 → 建 `translate-N` 作业并后台 `runJob`。
- `runJob` 顺序处理：每份读取 / 拆段 → 构建 prompt → `createHost`（一次性无工具内存会话）→ `host.prompt` 带
  120s 超时与取消 abort → 收集 `assistant_done` 文本 / 流式兜底 → `parseTranslationOutput` → 写入文件段落与状态。
  超时 / 宿主错误 / 输出非法只让该份 failed 并写可读 error；取消后剩余 queued 标 cancelled；finally 终态 emit job。
- `updateParagraphTranslation`：仅非 running；校验 fileIndex / paragraphId（1..N）/ text 类型与 ≤5000 字；trim；
  空则 status missing，否则 done；emit file + job；返回最新公开 job。
- `retranslateParagraph`：仅非 running；模型门；构建只含该段（id 1）的 prompt 调一次性无工具宿主（120s 超时），
  解析 id 1 的 text，成功写回该段（status done；失败保留原值并返回可读错误）；emit。
- 公开状态：`paragraphs` 包含 `id/source/translation/status`（界面需要双语展示）；**不含** `workspaceDir` / `absPath` /
  `sha256` / 内部 docx 映射。`getState(jobId?, { workspaceDir })` 按工作区隔离；最多保留 10 个已完成作业。

## 导出事务与审计

- `exportReport({ jobId, outputDir? })`：非 running；要求至少一份 done（`nothing-to-export`）；逐份重读并校验
  sha256（变化 `changed`）；准备所有输出 buffer（文本双语 md / docx 双语包）；解析输出目录（边界同 redaction）并
  ensure；使用同一 `now` 与 `buildTranslationFileName`，taken 包含已有文件名 + 本批新名；全部先准备再 `wx` 逐个写；
  任一失败删除本次已写文件并返回 `already-exists` / `io-error`；成功返回 files/documents/paragraphs/translated/
  missing/bytes；审计 `双语导出：<relDir>，<documents> 份文档，<translated> 段已翻译，<bytes> 字节`。
- IPC 封装与 `safeRedactionCall` 同款：`safeTranslationCall`，无工作区回 `no-workspace`；事件日志仅记 jobId /
  目标语言代码 / 术语表名 / 计数 / 文件名 / 字节数，不记原文、译文、术语正文或补充要求。
