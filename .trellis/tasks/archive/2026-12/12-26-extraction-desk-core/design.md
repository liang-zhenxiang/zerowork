# 设计 · 抽取核心纯逻辑

## 关键口径

- **值类型归一**：内部 `value` 一律用字符串表示（便于表格编辑与 CSV/XLSX 导出）；boolean 归一为
  「是」/「否」；number 归一为十进制字符串（去掉千分位/货币符号，保留小数，有限数才有效）；
  date 归一为 `YYYY-MM-DD`。
- **状态闭集**：`ok`（类型有效且引文命中）、`unverified`（值有效但引文缺失或未命中）、
  `invalid`（类型无法解析或文本超长截断）、`missing`（缺失）、`edited`（用户在表格修改后由 daemon 设置）。
  优先级：missing > invalid > unverified > ok。
- **引文核验**：与 `report-evidence` 同思路但不依赖其模块（避免跨模块耦合）：空白压缩（连续
  Unicode 空白替换为单空格）后做字面子串匹配；evidence 去掉首尾空白。过长引文（>400 字）截断?
  不截断，但限制模型输出 evidence 长度 ≤ 500 字符，超过则 invalid? 未超长则按原样核验；超过 500
  记 `evidence-too-long`? 简化：核验前截断不是好主意；若 evidence > 500 字仍按原样核验，但展示会
  很长；PRD 说值上限；我们限制 evidence 长度 600，超过则 truncated 提示? 干脆不限制长度但 UI
  可换行；设计建议限制 500 字符并在 message 标注「引文过长已截断」，仍用截断后引文核验。为了测试
  简单：evidence 有效长度 ≤ 500，超长先截断再核验并 message。可以。
- **JSON 提取**：`stripCodeFence` 后尝试 `JSON.parse`；失败时找第一个 `{` 到最后一个 `}` 再
  `JSON.parse`；仍失败 → `invalid-output`，消息带原始输出前 200 字摘要（不写完整文档正文）。
- **CSV**：`﻿` + 表头 + 行，换行 `
`；字段含 `,` `"` `
` 时加引号并把 `"` 双写。
- **XLSX 最小包**：entry 列表 `[Content_Types].xml`、`_rels/.rels`、`xl/workbook.xml`、
  `xl/_rels/workbook.xml.rels`、`xl/worksheets/sheet1.xml`；header 行用 `<t>` inlineStr 并可选
  `s="1"` 加粗（需 styles.xml；若无 styles 则省略 s）；数字型字段可写 `<c t="n">` 但为保真中文/前导零
  一律 inlineStr 更稳妥（设计决定：全部按 inlineStr 写，Excel 仍显示文本；或 number 类型写数字？
  设计选择：value 全按 inlineStr，避免日期/编号被 Excel 自动变形）。行数 = 1 表头 + 纳入行。
- **导出文件名**：`抽取-<sanitized schemaName>-<YYYYMMDD-HHmm>.<csv|xlsx>`；重名 `（2）`。

## 导出接口

```js
renderExtractCsv({ schema, rows }) // -> string（含 BOM）
renderExtractXlsx({ schema, rows }) // -> Promise<Buffer>
buildExportFileName({ schemaName, ext, now, taken }) // -> fileName
rows: [{ fileName: string, values: { [key]: string } }]
```
