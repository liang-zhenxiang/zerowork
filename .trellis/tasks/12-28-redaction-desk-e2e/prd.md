# PRD · 脱敏工作台端到端、文档与 CHANGELOG

子任务：`.trellis/tasks/12-28-redaction-desk-e2e/`　Issue：#800

## 需求

- 真实 Electron E2E（`tests/e2e/redaction-desk.mjs`）：
  - 入口：命令面板「打开脱敏工作台」与侧栏；
  - 第 1 步：文档搜索 / 类型筛选（Word / Markdown / 文本）；方案编辑器校验与保存、编辑；内置示例套用；
    删除二次确认；浅 / 深截图与窄窗不横向溢出；
  - 第 2 步：回顾、开始扫描；
  - 第 3 步：命中卡片显示类别、上下文（命中片段高亮）、替换 token；逐条脱敏 / 保留与批量操作、筛选与计数；
    脱敏预览随决策更新；导出 `.md` / `.txt` 脱敏副本到 `脱敏结果/`（只替换脱敏项，保留项原样；原文档不变）；
    导出 `.docx` 脱敏副本（有效 zip、正文命中替换为 token、其它原文档不变）；再次导出重名 `（2）` 不覆盖；
    导出到工作区外给出可读错误且不产生目录 / 文件；
  - 损坏 `.docx` 单份失败显示原因、不拖垮其它份；审计只记方案保存 / 删除 / 导出且不含真实敏感值、自定义词、
    文档正文；不创建会话 / 历史；不修改原文档；
  - 取消扫描语义由 daemon 单测覆盖（如 E2E 能稳定触达则同时验证）。
- `docs/USAGE.md` 新增「脱敏工作台」章节（放在「审阅规则台」之后、「会话检索」之前）；命令面板动作表补
  「打开脱敏工作台」；写明文档范围、内置类别与校验口径、自定义词、方案存储、逐条核对与替换 token、导出与不覆盖、
  边界（不做 PDF/PPTX/XLSX、不做 OCR、不做 NER 姓名识别、不处理页眉页脚 / 批注 / 文本框、不写回原文档）与分工。
- 新增 `docs/adr/ADR-0017-redaction-desk.md`：为什么是本地确定性脱敏 + 可复核命中；类别 / 校验与重叠合并口径；
  方案模型与存储；docx 正文保留策略与范围边界；逐条决策、源哈希守卫与不覆盖导出；审计 / 安全 / 隐私边界；非目标。
- `CHANGELOG.md` `[Unreleased]` 归入「新增」分类；`check:docs`、`check:unicode`、`check:changelog-sections` 通过。

## 验收

- [ ] `tests/e2e/redaction-desk.mjs` 接入 `test:gui` 并在 CI 真实跑过
- [ ] 文档与 ADR 与实现一致；CHANGELOG 写入 `[Unreleased]`；lint / unicode / 构建 / E2E 全绿

## 入手位置

- `tests/e2e/redaction-desk.mjs`、`docs/USAGE.md`、`docs/adr/ADR-0017-redaction-desk.md`、`CHANGELOG.md`

## 难度

中等
