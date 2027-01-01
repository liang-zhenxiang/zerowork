# 设计 · 翻译核心纯逻辑

## 语言

- 目标语言固定 7 个：`zh-CN` 简体中文、`en` English、`ja` 日本語、`ko` 한국어、`fr` Français、`de` Deutsch、
  `es` Español。源语言额外允许 `auto` 自动识别。`normalizeTranslationLanguage(code, { allowAuto })` 返回
  `{ ok:true, code }` 或 `{ ok:false, reason:"invalid-language", message }`；`translationLanguageLabel` 未知回落 code。

## 术语表与段落

- 术语表 `{ name, description, entries:[{source,target}] }`：name 必填 ≤60、description ≤200；entries 1–100；
  source / target trim 后 1–60 字、拒绝控制字符 / 换行；重复 source（toLowerCase）拒绝并带 entryIndex。
- `splitTextParagraphs(text, ext)`：先归一 `\r\n?` 为 `\n`；`.md/.markdown` 按空行（`/\n[ \t]*\n+/`）分块，
  `.txt` 按行拆分；每段 trim，过滤空段；返回数组。

## 提示词与解析

- `buildTranslationPrompt` 输出：角色与任务（只翻译、不解释）、目标语言、源语言（auto 写自动识别）、术语表
  映射列表（空写「未使用术语表」）、补充要求（空写占位）、输出规则、输出 JSON 形状、文档信息（名称 / 格式 /
  段落数 / 截断说明）、`## 待翻译段落` 下的 `[id] text` 列表；`maxChars` 默认 24000，超出截断并前后标注。
- `parseTranslationOutput`：JSON 提取同 review-core（原样 → 去外层围栏 → 取首尾花括号之间）；要求
  `translations` 数组；遍历条目，id 为 1..N 整数且 text 为非空字符串才接受；同 id 首个生效；其余段落
  `translation:""`、`status:"missing"`；返回段落顺序与输入一致；空 paragraphs 返回 ok 空数组。
- **缺失不伪造**：模型漏掉 / 空字符串一律 `missing`，界面与导出明确标「未翻译」，由用户重译或编辑。

## 渲染与文件名

- `renderBilingualMarkdown`：标题 `# 双语对照 · <documentName>（<targetLanguageLabel>）`、生成时间
  `YYYY-MM-DD HH:mm`、总段落 / 已翻译 / 未翻译计数；每段 `## <id>`、`**原文**` + 原文全文、`**译文**` +
  `translation`（空写「（未翻译）」）；空行分隔。
- `buildTranslationFileName`：`双语-<清理后主名>-YYYYMMDD-HHmm.<ext>`；扩展名 `.docx` 保留，其余（`.md/.markdown/.txt`）
  输出 `.md`；清理 `\\/:*?"<>|` 与控制字符、合并空白、去首尾点 / 空格、Windows 保留名加 `_`、空主名回落「文件」、
  总长 ≤100；taken 支持 Set / 数组 / 函数，大小写不敏感重名 `（2）`…（1000 次兜底不循环）。
