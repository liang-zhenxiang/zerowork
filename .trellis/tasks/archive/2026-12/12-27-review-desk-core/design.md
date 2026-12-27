# 设计 · 审阅核心纯逻辑

## 规则包与规则口径

- 规则包：`{ name, description, instruction, rules }`；name 必填 ≤60，description ≤200，instruction ≤2000，
  rules 1–30 条。
- 规则：`{ id, title, severity, instruction }`；id 同抽取字段 key（ASCII 标识符、≤24、不可重复），
  title 可空回落 id（≤60），severity 闭集 `high` / `medium` / `low`（中文「高 / 中 / 低」），
  instruction ≤500（告诉模型这一条要查什么）。
- 规则包校验失败返回 `{ ok:false, reason, message }`，字段 / 规则级错误在 message 中指出第几条与 id，
  供界面编辑器就地定位（可带 `ruleIndex`）。

## 提示词与输出形状

- 规则清单按顺序列出每条规则的 id、标题、严重级别与审阅口径；全局补充说明为空时写占位。
- 要求模型只输出一个 JSON 对象 `{ "findings": [ { "rule_id", "quote", "comment", "suggestion" } ] }`；
  没有问题时输出 `{"findings":[]}`；`quote` 必须逐字摘自文档原文，找不到原文依据不要报告；
  `suggestion` 是可执行的改法说明（不直接改文档）。
- 原文超过 24k 字时截断并在前后标注；空文本返回 `invalid-output`。

## 解析与引文核验

- JSON 提取：原样 → 去外层围栏 → 取首尾花括号之间；仍失败返回 `invalid-output`（message 带前 120 字）。
- `findings` 必须存在且为数组；`findings` 非数组 / 顶层非对象返回 `invalid-output`。
- 逐条处理：
  - 非对象条目跳过；`rule_id` trim 后不在规则包中的跳过；
  - `ruleTitle` 用规则定义（空标题回落 id），`severity` 取规则定义（不信任模型改级）；
  - `quote` 去 CRLF 并 trim，>500 截断并记 message；空引文 → `unverified`（message「缺少原文引文，未能核对」）；
    否则把引文与原文都做空白压缩（`normalizeWhitespace`，复用 extract-core 口径）后做字面子串匹配，
    命中 `verified`，未命中 `unverified`（message「引文未在原文中找到」）；
  - `comment` trim 截断 500、`suggestion` trim 截断 1000，超长在 message 里注明；
  - 去重键 = `ruleId + "\u0000" + 归一化引文`（引文为空时用归一化 comment 兜底）；
  - 单份最多 50 条（先到先留），返回 `{ ok:true, findings, counts:{ total, verified, unverified } }`。
- 引文超过 500 字符：截断后仍用于核验与展示，并在 message 说明「引文超过 500 字符，已截断后核对」。

## 报告渲染

- `renderReviewReport({ ruleset, files, now })` 返回 Markdown 文本（`\n` 行尾）：
  - 一级标题：`# 审阅报告 · <规则包名>`；生成时间 `YYYY-MM-DD HH:mm`；规则包描述（非空时）；
  - 总览：文档数、完成 / 失败 / 已取消计数；已采纳发现数（已核对 / 待核对）、已忽略数；
  - 每份文档一节（按 job.files 顺序）：`## <序号>. <文档名>`，状态行；失败显示 `审阅失败：<error>`；
    已取消且无结果写「已取消，未完成审阅」；完成且 0 采纳写「未发现需要纳入报告的问题（已忽略 N 条）」；
    有采纳发现时按发现顺序渲染：
    `### [高] <规则标题>（<ruleId>）`、引文核对状态行（已核对 / 待核对 + message）、
    `> ` 引用块（多行逐行加 `> `）、`**问题**：...`、`**建议**：...`（空为「（未填写）」）；
  - 被忽略（`included === false`）的发现正文不出现，只在计数中体现。
- 文件内容优先取文件对象上的 `findings`；未提供时为空数组；`files` 可为空数组（仍输出标题与总览）。

## 文件名额

- `buildReviewReportFileName({ rulesetName, now, taken })`：`审阅报告-<清理后的规则包名>-YYYYMMDD-HHmm.md`；
  清理 `\\/:*?"<>|`、控制字符，合并空白、去首尾点 / 空格，Windows 保留名加 `_`，空名回落「审阅结果」，
  总长度 ≤100（截断保留 `-时间戳.md` 与重名后缀）；`taken` 支持 Set / 数组 / 判定函数，
  大小写不敏感，重名追加 `（2）`…（上限 1000 后加毫秒兜底防死循环）。
