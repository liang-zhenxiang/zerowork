# ADR-0018：双语对照翻译台（逐段双语对照 + 术语表 + 不覆盖导出）

- **状态**：已决定（未发布，`[Unreleased]`）
- **日期**：2027-01-01
- **关联**：#816 / #817 / #818 / #819；相关 PRD `.trellis/tasks/12-31-translation-desk/`
- **一句话结论**：把工作区 `.docx` / `.md` / `.markdown` / `.txt` 按目标语言与可复用术语表
  逐段翻译，原文与译文一一对照，可逐段编辑或重译，确认后导出双语对照文档（Markdown 或
  `.docx` 原段落 + 译段落）；缺失译文标「未翻译」不伪造，原文档只读，不覆盖、不留半成品。

---

## 一、为什么是「逐段双语对照」而不是整篇译文

整篇译文有三种失败形态用户看不见：模型漏译一段、把两段合并成一段、悄悄改写原意。
翻译结果如果只有译文，用户没有原文可对照，也无从发现这些问题。

因此 v0.48 以**段落编号**为边界：提示词把原文切成 `[1] ... [2] ...` 逐段发送，模型按 id 返回
`{ "translations": [{ "id": 1, "text": "..." }] }`；应用按 id 回收，模型漏掉、返回空文本或
给出未知 id 的段一律标 `missing`，界面并排展示原文与译文并用预警色标出「未翻译」，导出时写
「（未翻译）」。**宁可显式告诉用户这一段没翻，也不拿原文冒充译文或悄悄删段。**

## 二、语言、术语表与存储

- 目标语言固定 7 种：`zh-CN` 简体中文、`en` English、`ja` 日本語、`ko` 한국어、`fr` Français、
  `de` Deutsch、`es` Español；源语言额外允许 `auto` 自动识别。
- 术语表存放在 `<工作区>/.zerowork/glossaries/<id>.json`，内容
  `{ version:1, name, description, entries:[{source,target}] }`。名称 ≤60、描述 ≤200；
  1–100 条术语，source / target trim 后 1–60 字，拒绝控制字符 / 换行，source 不区分大小写
  不可重复（重复时带行号拒绝）。
- id 规则 / 派生 / 重名自动编号 / 坏文件 `unloaded` / 原子写 / 逐层 lstat 与 realpath 拒绝
  符号链接与越界，与 `redaction-profiles.js` / `review-rulesets.js` / `extract-schemas.js`
  同口径。
- 内置「中英商务术语」（甲方→Party A、乙方→Party B、合同→Contract、保密信息→Confidential
  Information、违约责任→Liability for Breach of Contract、不可抗力→Force Majeure）与
  「中英产品术语」（用户→User、需求→Requirement、迭代→Iteration、发布→Release、缺陷→Defect、
  文档→Documentation）两个只读示例，不自动写盘；保存 / 删除写审计只记文件名，不记术语正文。

## 三、文件范围、段落拆分与 .docx 双语输出

- 白名单 `.docx` / `.md` / `.markdown` / `.txt`；1–10 份、≤20 MiB、非空、相对路径去重、
  工作区 realpath 与逐层 lstat 拒绝符号链接与越界；任一份不合规整体拒绝并指明是哪份。
- 文本文件：UTF-8 读取并去 BOM；`.md` / `.markdown` 按空行分块，`.txt` 按非空行；每段 trim
  后过滤空段。`.docx` 用 JSZip + `parseDocxBody` 解析 `word/document.xml`，只取正文文本非空的
  段落并记录其在原段落序列中的下标；损坏 zip / 缺 `word/document.xml` 单份失败（`parse-failed`）。
- 单份正文超过 24000 字符或 300 段时该份明确失败（`too-long` / `too-many-paragraphs`），
  **不静默截断**——漏译后半份比失败更糟。
- 导出 `.md` / `.txt`：按 `renderBilingualMarkdown` 生成 `# 双语对照 · <文档名>（<目标语言>）`，
  逐段 `## id` / 原文 / 译文（缺失写「（未翻译）」）。
- 导出 `.docx`：克隆每个原文段落 XML（保留段落属性、运行属性与原有结构），把首个 `<w:t>`
  的文本替换为译文、其余文本节点清空（必要时补 `xml:space="preserve"`），插入在原段落之后；
  其余 XML 与 zip 条目内容保留。v1 明确不翻译页眉页脚 / 批注 / 文本框 / 嵌入对象，原样保留。
- 翻译时记录每份源文件 sha256；导出前重读并复核文件未变化（`changed`），避免译文与真实
  文件错位。

## 四、模型调用、取消与缺失处理

- 每份文档一次**一次性无工具内存会话**（`toolsOverride: []`、`extensions: []`、
  `inMemorySession: true`、`markCompareRun`），不建会话 / 历史 / 统计；单份 120 秒超时；
  可取消，取消后 abort 当前宿主且不再发起下一份，未开始的文档标 `cancelled`。
- 开始前做模型门：未选模型（`no-model`）、模型不可用（`model-unavailable`）、目录读取失败
  （`catalog-error`）在创建作业前拒绝并给出设置指引；单份失败只影响该份并显示可读原因。
- 模型输出经围栏 / 前后说明提取 JSON；非对象、未知 id、空文本跳过；重复 id 取首个；
  `translations` 缺失或非数组返回 `invalid-output`。
- 逐段「编辑译文」只更新本地作业状态（空文本置回 `missing`，≤5000 字），不调模型；
  「重译本段」重新做模型门并只发送该段，成功才覆盖该段，失败保留原值。

## 五、双语核对界面与不覆盖导出

- 三步工作台：① 选文档与设置（搜索 / 类型筛选 / 多选 1–10、目标与源语言、术语表卡片 /
  示例 / 编辑器 / 删除二次确认）→ ② 确认并翻译（回顾 + 补充要求 ≤1000 字）→
  ③ 双语核对与导出（作业头状态与进度、取消 / 新建二次确认、文档状态、段落状态筛选、
  并排双语段落卡片、编辑译文 / 重译本段、导出设置与吸底导出栏）。
- 状态语义分离：已翻译段落徽章为中性，未翻译段落用 warning 预警色并给「补写译文」主操作；
  有失败文档时作业头显示「部分完成」预警色并写明「失败文档不会导出」，导出按钮显示实际可
  导出的文档数。
- 导出默认 `双语结果/`，可改工作区内相对目录（拒绝符号链接 / 越界 / 工作区根 / `..`）。
  只导出成功翻译的文档：先在内存准备全部字节并校验源哈希，再按 `wx` 排他写；文件名
  `双语-<原主名>-YYYYMMDD-HHmm.<ext>`（`.docx` 保持 `.docx`，其余输出 `.md`），重名大小写
  不敏感追加 `（2）`；任一失败清理本次已写文件，绝不覆盖、不留半成品、不改变原文档。

## 六、审计、安全与隐私边界

- 不执行命令、不给工具、不联网（除模型调用外）；补充要求只随提示词发送，不写审计或事件日志。
- 审计：术语表保存 / 删除只记文件名；导出只记相对目录、文档数、已翻译段数与字节数；事件日志
  记录启动 / 终态 / 失败原因与导出摘要。**任何日志都不记原文、译文、术语正文或补充要求**；
  公开状态与事件不含 `workspaceDir` / `absPath` / `sha256` / 文档内部映射。
- 纯逻辑在 `src/main/daemon/translation-core.js`；术语表存储 / 执行器在
  `translation-glossaries.js` / `translation-runner.js`；界面纯逻辑在
  `src/renderer/src/translation-core.js`；路由、CSS 与 E2E 统一 `translation` 前缀
  （`TranslationDeskView`、`.translation-*`、`tests/e2e/translation-desk.mjs`、
  `test:gui:translation-desk`）。

## 七、非目标

- PDF / PPTX / XLSX 翻译；OCR / 扫描件；
- 自动写回原文档、翻译结果落盘为可恢复作业（退出即丢）；
- 跨工作区翻译、术语自动抽取、定时翻译、多人协作；
- `.docx` 页眉页脚 / 批注 / 文本框 / 嵌入对象翻译。
