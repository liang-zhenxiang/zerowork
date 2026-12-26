# PRD · 资料抽取台端到端、文档与 CHANGELOG

子任务：`.trellis/tasks/12-26-extraction-desk-e2e/`

## 需求

- 真实 Electron E2E（mock SSE 模型返回带 value/evidence 的 JSON）：
  - 入口：命令面板「打开资料抽取台」与侧栏；
  - 保存/编辑抽取方案，内置示例套用；删除方案；
  - 选文档 → 运行抽取（mock 收到含字段与文档原文的请求）→ 表格显示抽取值与「已核对」状态；
    引文未命中原文的单元格标「待核对」；类型不符标「类型不符」；缺失标「缺失」；失败单份显示原因；
  - 编辑单元格保存后状态「已修改」；取消勾选行不进入导出；
  - 导出 CSV（BOM + 表头 + 纳入行）与 XLSX（zip 结构/内容可读）；再次导出重名追加编号不覆盖；
  - 无模型错误；取消运行（慢速 mock）不再发起后续请求；浅/深截图与窄窗表格不撑破页面；审计不含字段值；
  - 运行时确认：不修改原文档、不创建会话/历史
- `docs/USAGE.md` 新增「资料抽取台」：文档范围、方案字段与保存位置、一次性无工具调用、引文核验口径、
  表格编辑与纳入、导出 CSV/XLSX 与不覆盖、边界（扫描件 PDF / OCR 不做、单格重抽不做、不自动写回）
  以及与资料问答 / 模板工坊 / 批量文档 / 对照台的分工
- 新增 `docs/adr/ADR-0015-extraction-desk.md`
- `CHANGELOG.md` `[Unreleased]` 新增条目（新增分类）；`lint:all`、`check:unicode`、
  `check-changelog-sections` 通过

## 验收

- [ ] `tests/e2e/extraction-desk.mjs` 接入 `test:gui` 并在 CI 真实跑过
- [ ] 文档与 ADR 与实现一致；CHANGELOG 写入 `[Unreleased]`

## 入手位置

- `tests/e2e/extraction-desk.mjs`、`package.json`
- `docs/USAGE.md`、`docs/adr/ADR-0015-extraction-desk.md`、`CHANGELOG.md`
