# PRD：xlsx_edit_rows 工具与修订模式（#541）

## 背景

#540 给了受控的插入/删除行引擎。工具层要把它接成产品路径：模型调用工具、修订模式生成建议、直接写回走三道闸。

**依赖**：#540。

## 目标

1. 新工具 `xlsx_edit_rows`：`{ path, sheet, action: "insert"|"delete", row }`。
   - 工作区内 `.xlsx`、普通文件、≤20 MiB；
   - 修订模式：生成 `kind:"xlsx"` 的**操作型**建议（`op`、`sheet`、`row`、`rowsBefore`/`rowsAfter` 可选），不写盘；
   - 直接写回：哈希守卫 → 一次二进制版本 → 引擎 → 一条审计（记文件、工作表、操作、行号，不记内容）。
2. `doc-edits.js` 的 xlsx 建议支持两种形态：单元格写入（`cells`）与行列操作（`op`）；旧建议读取不受影响；`summarize` 统计按形态报「N 处修改」/「1 处结构修改」。
3. `applyXlsxProposal` 按建议形态路由：`op` → `editXlsxRows`；否则 `setXlsxCells`；版本/审计仍各一次。
4. 注册进用户会话与 run 会话；`MUTATING` 与 craft 白名单同步。

## 非目标

- 工作台 UI（#542）。
- 列操作。

## 验收

- [ ] 工具参数/路径/体积拒绝可读；修订模式下文件不变、建议落盘且带 op/sheet/row
- [ ] 直接写回：顺序 ensure → 版本 → 引擎；失败不改文件；审计不含内容
- [ ] 接受操作型建议：哈希守卫 → 版本 → 引擎；返回操作摘要
- [ ] 旧 xlsx 建议（cells/单条）读取与接受不回归
- [ ] `npm test`、`lint:all`、`check:unicode`、`check:renderer-assets`
