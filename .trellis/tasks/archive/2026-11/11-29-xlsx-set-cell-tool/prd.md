# PRD：xlsx_set_cell 工具与修订模式（#515）

## 背景

#514 给了单元格写入引擎与只读旧值能力。要让它成为用户可用的产品路径，需要与 docx 同一套纪律：修订模式先生成建议、不写盘；直接写回走「哈希守卫 → 二进制版本 → 引擎原子修补 → 审计」。

## 目标

1. 新工具 `xlsx_set_cell`：`{ path, sheet, cell, value, type? }`（type 默认 string）。
   - 路径必须在工作区内、扩展名 `.xlsx`、普通文件、≤20 MiB；
   - 修订模式开启：生成 `kind:"xlsx"` 建议（含 sheet / cell / 旧值 old / 新值 value / type），**不写盘**；
   - 修订模式关闭：哈希守卫（ensure 后重读）→ `recordBinaryVersion` → 引擎写回 → 审计（只记文件名 / sheet / 单元格）。
2. 建议结构进 `doc-edits.js`：`DOC_EDIT_KIND_XLSX`、`buildXlsxProposal`、`parseProposal` 校验、`summarize`（列表项带 sheet / cell）。
3. 接受通道 `applyXlsxProposal`：同一套三道闸；成功返回 `{ path, sheet, cell, proposalDeleted }`。
4. 注册进用户会话与 run 会话；`MUTATING` 加 `xlsx_set_cell`；craft 白名单同步。
5. 旧值读取是**可选**：运行时未就绪时建议仍生成，`old` 标记为空、`oldReadable:false`（后续 UI 如实显示「旧值不可读」）。

## 非目标

- 工作台 UI（#516）。
- 批量单元格、公式重算。

## 验收

- [ ] 工具参数/路径/扩展名/体积拒绝可读；修订模式下文件字节不变、建议落盘
- [ ] 直接写回：顺序 ensure → 版本 → 引擎；任一步失败不改原文件；审计不含单元格内容
- [ ] 旧值可读时写进建议；运行时未就绪时建议仍生成且 `oldReadable:false`
- [ ] 接受建议：哈希守卫通过才写；原文变过拒绝；版本可还原
- [ ] 单测覆盖上述路径；MUTATING 与白名单同步
- [ ] `npm test`、`lint:all`、`check:unicode`
