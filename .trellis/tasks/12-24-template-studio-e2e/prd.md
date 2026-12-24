# PRD · 模板工坊端到端、文档与 CHANGELOG

子任务：`.trellis/tasks/12-24-template-studio-e2e/`　父任务：`12-24-template-studio`

## 需求

- 真实 Electron E2E（mock 模型不需要；本功能不调模型）：
  - 新建/保存文本模板（`{{字段}}` 识别与字段表单），手动填写生成 `.md`/`.txt`，内容逐字正确、
    不覆盖已有同名文件（追加 `（2）`）
  - CSV 批量：粘贴/导入 CSV，一行一份按文件名模式生成；缺列/缺失必填字段时整批拒绝并指出
    行号与字段，输出目录无新增文件
  - 模板编辑保存保留文件历史旧版本；删除模板不影响已生成文件
  - 从工作区导入 `.docx` 模板并识别占位符/文本预览（若运行时可用，生成真实 `.docx` 并校验
    输出内容与其他 zip 条目）；docx 运行时未就绪时给出可读原因且不留半成品
  - 图表/失败错误文案可读；浅/深截图与窄窗不溢出
  - 侧栏入口与命令面板入口
- `docs/USAGE.md` 新增「文档模板工坊」：模板存放位置与格式、`{{字段}}` 规则、手动/CSV 数据源、
  输出目录与文件名模式、不覆盖与审计边界、与批量文档/剧本/成稿/跨文件批量修改的分工
- 新增 `docs/adr/ADR-0014-doc-template-studio.md`：为什么确定性模板独立于 AI 批量文档、
  docx 渲染保真策略与跨格式 run 拒绝、CSV 校验与整批拒绝、先暂存后提交与不覆盖、审计边界
- `CHANGELOG.md` `[Unreleased]` 新增条目（新增分类）
- `lint:all`、`check:unicode`、构建产物契约通过；`check-changelog-sections` 通过

## 验收

- [ ] `tests/e2e/template-studio.mjs` 接入 `test:gui` 并在 CI 真实跑过
- [ ] 文档与 ADR 与实现一致；CHANGELOG 写入 `[Unreleased]`

## 入手位置

- `tests/e2e/template-studio.mjs`、`package.json`
- `docs/USAGE.md`、`docs/adr/ADR-0014-doc-template-studio.md`、`CHANGELOG.md`
