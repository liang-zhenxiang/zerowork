# 执行清单：#603

- [x] 读 `tests/e2e/gui-doc-edit-base.mjs` 现有 docx 场景与夹具 `b-table-header-footer.docx`
- [x] 页眉场景：location=header → 建议 → 接受 → 页眉变、正文/页脚不变
- [x] 表格场景：徽标「第 1 张表 · 2 行 1 列」→ 接受 → 只改单元格文字
- [x] 双页眉同文拒绝，文件不变
- [x] 版本历史还原
- [x] `docs/USAGE.md` 补页眉页脚与表格
- [x] 新增 `docs/adr/ADR-0006-docx-parts-and-tables.md`
- [x] `CHANGELOG.md` `[Unreleased]`
- [x] `npm run test:gui`、`lint:all`、`check:unicode`、`build`
- [ ] 提交 / PR（Closes #603）

## 验证命令

```bash
npm run test:gui
npm run lint:all
npm run check:unicode
npm run build
```
