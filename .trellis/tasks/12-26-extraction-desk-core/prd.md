# PRD · 抽取模型、提示词、结果规范化与导出渲染纯逻辑

子任务：`.trellis/tasks/12-26-extraction-desk-core/`

## 需求

- **Schema 规整**：`normalizeExtractSchema`：name（≤60）、description（≤200）、instruction（≤2000）、
  fields（1–30 个，key 为 ASCII 标识符、首字符非数字、最长 24、不重复；label ≤40；type ∈
  text/number/date/boolean；description ≤120；required 缺省 true）；导出 `EXTRACT_FIELD_TYPES`、
  `EXTRACT_REASONS` 闭集与上限常量
- **提示词**：`buildExtractPrompt`：说明只从给定文档抽取、逐字段输出 JSON
  `{ "<key>": { "value": ..., "evidence": "原文逐字引用" } }`；值类型要求（number 纯数字、date
  YYYY-MM-DD、boolean 是/否、text 原文最短充分片段）；缺失字段 value 为 null 且 evidence 为空，
  不得猜测补写；截断时前后标注「仅提供前 N 字」；可选补充说明附在字段定义后
- **模型输出解析**：`parseExtractOutput(raw, { schema, sourceText })`：去外层代码围栏、容忍前后
  少量说明并取出 JSON 对象；逐字段规整：
  - 缺失 / null / 空串 → `{ value:"", status:"missing", evidence:"" }`
  - 类型：number 解析数值（去掉千分位逗号、货币符号与空白；不能解析 → status "invalid" 保留原串与
    原因）；date 接受 YYYY-MM-DD / YYYY/MM/DD / YYYY年MM月DD日 归一为 YYYY-MM-DD，不能解析 → invalid；
    boolean 接受 true/false、是/否、true/false 字符串、1/0，归一为「是」/「否」，否则 invalid；
    text 去首尾空白，超过 2000 字符截断并在 message 说明（status 保持 ok? 或 invalid? 设计定：截断并
    标 invalid 消息「超过 2000 字符已截断」？下面设计统一）
  - 引文核验：evidence 去首尾空白并压缩空白后必须是 sourceText 压缩空白后的子串；空引文或
    未命中 → status "unverified"（保留 value 与 message，不丢弃值）；命中且类型有效 → "ok"
  - 非法 JSON / 非对象 → `{ ok:false, reason:"invalid-output", message }`（指明第几次尝试/摘要）
- **导出渲染**：
  - `renderExtractCsv({ schema, rows })`：表头 `文档` + 各字段 label（空则 key）；RFC 4180 转义；
    UTF-8 BOM（Excel 中文兼容）；缺失值空串
  - `renderExtractXlsx({ schema, rows })`：用 JSZip 生成最小合法 XLSX（单工作表、表头加粗样式可选、
    inlineStr/数字单元格、XML 转义、列宽适当），返回 Promise<Buffer>；可被既有 `extractDocument`
    读取
  - `buildExportFileName({ schemaName, ext, now, taken })`：默认 `抽取-<方案名>-YYYYMMDD-HHmm.<ext>`；
    清理非法字符与 Windows 保留名；重名追加（2）；扩展名不重复
- 失败统一 `{ ok:false, reason, message }`，reason 闭集；单测覆盖全部规则与边界

## 验收

- [ ] `tests/unit/extract-core.test.mjs` 覆盖 schema、提示词、JSON 解析/类型/引文/非法输出、CSV、XLSX
- [ ] 不启动 Electron、不调模型；`npm run lint:all`、`check:unicode` 通过

## 入手位置

- 新增 `src/main/daemon/extract-core.js`（或拆分 `extract-xlsx.js` 均可，但导出统一从核心模块）
- 新增 `tests/unit/extract-core.test.mjs`
- 参考 `src/main/daemon/batch-docs-core.js`（reason 闭集、截断标注）、`report-evidence.js`（引文核验口径）
