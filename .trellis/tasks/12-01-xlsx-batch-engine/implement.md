# 执行清单：#530

- [x] `set_cell.py`：`--cells-file` 解析、全部先校验、按表分组替换、一次重打包
- [x] 多目标写后自检（每个目标 + 其余条目 sha）
- [x] `xlsx-set-cell.js`：`setXlsxCells`（临时 JSON、契约、错误映射）
- [x] 单测：跨表成功、重复拒绝、第 2 条失败不写、自检、单条回归
- [x] 反向验证：去掉「先全部校验」→ 部分写入用例红
- [x] `npm test`、`lint:all`、`check:unicode`
- [x] PR（Closes #530）
