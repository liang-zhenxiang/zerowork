# 执行清单：#514

- [x] `resources/xlsx-engine/set_cell.py`：workbook/rels 解析、单元格定位、读写、自检
- [x] `--inspect` 只读旧值
- [x] 夹具生成脚本（标准库）+ 两个夹具
- [x] `src/main/daemon/xlsx-set-cell.js`：契约与错误映射
- [x] 单测：字符串/数字/共享字符串/公式/合并/缺失/自检
- [x] ADR-0002
- [x] 反向验证：共享字符串不改写 → 用例红
- [x] `npm test`、`lint:all`、`check:unicode`
- [x] PR（Closes #514）
