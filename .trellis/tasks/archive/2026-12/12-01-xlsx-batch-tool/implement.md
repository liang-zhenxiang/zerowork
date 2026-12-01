# 执行清单：#531

- [x] `doc-edits.js`：normalizeXlsxCells、build/parse/summarize 多条、applyXlsxProposal 选择
- [x] `xlsx-set-cell-tool.js`：cells 参数、旧值逐条降级、批量写回、回执
- [x] `session-files.js`：applyDocEdit 传 selectedIndices
- [x] `app.js`：xlsx 多条渲染（无勾选，按钮条数）
- [x] 单测：参数、建议、旧值降级、批量写回、选择应用、空选择
- [x] 反向验证：去掉「只写勾选项」→ 部分接受用例红
- [x] `npm test`、`lint:all`、`check:unicode`、`check:renderer-assets`
- [x] PR（Closes #531）
