# PRD：pptx 文本替换引擎（#559）

## 背景

`.pptx` 目前只能读不能改（`read_document` 可提取文本，但没有写回工具）。幻灯片里的
错别字与过时数字只能回 PowerPoint 手改。改 pptx 的风险是「同一句话散落在多页 /
多个占位符」：错改一处，演示稿说法就不一致。

## 目标

1. 新引擎 `resources/pptx-engine/replace_text.py`（只用标准库）：
   - `--in/--out/--slide N/--find/--replace`；`--slide` 是**演示顺序**的页码（1 起），
     通过 `presentation.xml` 的 `sldIdLst` + rels 解析，**不假设文件名是 slideN.xml**；
   - 只改命中的 `a:t` 文本，run 的 `a:rPr`、标签、属性与其它节点不动；
   - 同一张幻灯片内必须唯一命中：0 → `not-found`，≥2 → `multiple-matches`；
   - 命中文字被拆在多个 `a:t`（同一段落）→ `cross-run`，并给手改指引；
   - 只重打包目标 slide XML，其余 zip 条目逐字节保留；写后自检。
2. Node 封装 `src/main/daemon/pptx-patch.js`：请求翻译、契约解析、错误码映射。
3. 夹具 `tests/fixtures/pptx/` + 单测覆盖成功与各类拒绝。

## 非目标

- 跨 run 合并、备注页 / 母版、图表 / SmartArt 文字、整册跨页、正则、多处替换。
- 工具层与修订模式（#560）。

## 验收

- [ ] 替换成功：目标 `a:t` 文本变化、`a:rPr` 原样；只有目标 slide XML 的 sha 变化
- [ ] 页码顺序正确（打乱文件名与演示顺序时仍按 `sldIdLst`）
- [ ] `not-found` / `multiple-matches` / `cross-run` / `missing-slide` 可读且不产出文件
- [ ] 非 pptx / 旧 .ppt / 超限 / 非法 XML 明确拒绝
- [ ] `npm test`、`lint:all`、`check:unicode`
