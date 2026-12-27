# PRD · 审阅规则模型、提示词、发现规范化与报告渲染纯逻辑

子任务：`.trellis/tasks/12-27-review-desk-core/`　Issue：#782

## 需求

- `src/main/daemon/review-core.js`（不 import Electron、不读文件、不调模型）：
  - 常量与 reason 闭集：`REVIEW_MAX_FILES=20`、`REVIEW_MAX_FILE_BYTES=20*1024*1024`、`REVIEW_MIN_FILES=1`、
    `REVIEW_MAX_RULES=30`、`REVIEW_MAX_RULE_ID_LENGTH=24`、`REVIEW_MAX_RULE_TITLE=60`、
    `REVIEW_MAX_RULE_INSTRUCTION=500`、`REVIEW_MAX_RULESET_NAME=60`、`REVIEW_MAX_RULESET_DESCRIPTION=200`、
    `REVIEW_MAX_INSTRUCTION=2000`、`REVIEW_MAX_FINDINGS=50`、`REVIEW_MAX_QUOTE_CHARS=500`、
    `REVIEW_MAX_COMMENT_CHARS=500`、`REVIEW_MAX_SUGGESTION_CHARS=1000`、
    `REVIEW_MAX_PROMPT_TEXT_CHARS=24000`、`REVIEW_MAX_FILE_NAME_CHARS=100`、
    `REVIEW_RULE_ID_RE`、`REVIEW_SEVERITIES=["high","medium","low"]`、`REVIEW_SEVERITY_LABELS`、
    `REVIEW_REASONS`（invalid-ruleset / invalid-rule / duplicate-rule / too-few-rules / too-many-rules /
    invalid-output / invalid-export）
  - `normalizeReviewRuleset(input)`：name（必填 ≤60）/ description（≤200）/ instruction（≤2000）/
    rules（1–30 条）；规则 id 为 ASCII 标识符且不可重复、title（可空回落 id、≤60）、
    severity ∈ high/medium/low、instruction ≤500；返回 `{ok:true, ruleset}` 或 `{ok:false, reason, message}`
  - `buildReviewPrompt({ ruleset, docName, ext, text, truncated, totalPages, maxChars })`：包含全局补充
    说明、规则清单（id / 标题 / 严重级别中文 / 审阅口径）、输出 JSON 形状
    `{ "findings": [ { "rule_id", "quote", "comment", "suggestion" } ] }`、无发现输出 `{"findings":[]}`、
    引文必须逐字摘自原文、只报告确实存在的问题、截断前后标注；空文本拒绝
  - `parseReviewOutput(raw, { ruleset, sourceText })`：去围栏 / 前后说明取 JSON 对象；`findings` 缺失
    或非数组返回 invalid-output；逐条规整为 `{ ruleId, ruleTitle, severity, quote, comment, suggestion,
    status, message? }`；非对象与未知 rule_id 跳过；单份最多 50 条；同规则 + 归一化引文去重；
    严重级别取规则定义；引文空白压缩后按原文子串核验，命中 `verified`，缺引文或未命中 `unverified`
    并保留 quote + message；quote / comment / suggestion 超长分别截断到 500 / 500 / 1000 并记 message
  - `renderReviewReport({ ruleset, files, now })`：Markdown；总览（文档状态计数、已采纳 / 已忽略、
    已核对 / 待核对），按文档分节：状态 / 失败原因 / 已采纳发现（严重级别、规则标题与 id、引文核对
    状态、原文引文引用块、问题说明、建议改法）/ 无采纳发现时说明（含已忽略计数）；默认不输出被忽略
    发现的正文
  - `buildReviewReportFileName({ rulesetName, now, taken })`：`审阅报告-<规则包名>-YYYYMMDD-HHmm.md`、
    清理非法字符与 Windows 保留名、空名回落「审阅结果」、重名大小写不敏感追加 `（2）`、长度 ≤100
- `tests/unit/review-desk-core.test.mjs` 覆盖全部规则与边界

## 验收

- [ ] `tests/unit/review-desk-core.test.mjs` 通过；`npm run lint:all`、`check:unicode` 通过
- [ ] 模块无 Electron / fs / 模型依赖，可被 daemon 与测试直接 import

## 入手位置

- 新增 `src/main/daemon/review-core.js`、`tests/unit/review-desk-core.test.mjs`
- 参考 `extract-core.js`（引文核验、文件名清理、reason 闭集）、`report-evidence.js`

## 难度

中等
