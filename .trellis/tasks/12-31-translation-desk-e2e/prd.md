# PRD · 双语对照翻译台端到端、文档与 CHANGELOG

子任务：`.trellis/tasks/12-31-translation-desk-e2e/`　Issue：#819

## 需求

- 真实 Electron E2E（`tests/e2e/translation-desk.mjs`）：
  - 入口（命令面板 / 侧栏）、第 1 步文档搜索 / 类型筛选 / 多选、目标 / 源语言选择、术语表保存 / 编辑 / 示例 /
    删除二次确认、浅 / 深截图与窄窗；
  - 第 2 步回顾、补充要求、开始翻译；mock SSE 模型收到含段落编号、目标语言、补充要求与术语映射的请求；
  - 第 3 步：逐段双语展示（原文 / 译文一一对应）、缺失译文标记「未翻译」（mock 漏段场景）、编辑译文保存、
    单段重译（第二次请求含该段）、状态筛选、计数；导出双语 `.md`（`.md/.txt` 输入）与双语 `.docx`（原段落 +
    插入译段落、其它 zip 条目内容保留、可重新打开）；重名追加编号不覆盖；损坏文档单份失败；
  - 无模型 / 模型不可用可读错误、不发请求；审计不含原文 / 译文 / 术语正文 / 补充要求；不创建会话 / 历史；
    原文档不变。
- `docs/USAGE.md` 新增「双语翻译台」章节（放在「脱敏工作台」之后、「会话检索」之前）；命令面板动作表补
  「打开双语翻译台」；写明文档范围、语言、术语表存储、一次性无工具调用、逐段解析 / 缺失标记、编辑 / 重译、
  双语文档导出与不覆盖、真实边界与工作台分工。
- 新增 `docs/adr/ADR-0018-translation-desk.md`：为什么逐段双语对照而不是整篇替换；语言与术语表模型；
  段落拆分与 docx 双语输出策略；一次性无工具调用与模型门；逐段编辑 / 重译与事务导出；审计 / 安全 / 隐私；非目标。
- `CHANGELOG.md` `[Unreleased]` 写入「新增」分类条目；`check:docs`、`check:unicode`、`check:changelog-sections` 通过。

## 验收

- [ ] `tests/e2e/translation-desk.mjs` 接入 `test:gui` 并在 CI 真实跑过
- [ ] 文档与 ADR 一致；CHANGELOG 写入 `[Unreleased]`；lint / unicode / 构建 / E2E 全绿

## 入手位置

- `tests/e2e/translation-desk.mjs`、`docs/USAGE.md`、`docs/adr/ADR-0018-translation-desk.md`、`CHANGELOG.md`

## 难度

中等
