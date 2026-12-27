# PRD · 审阅规则台端到端、文档与 CHANGELOG

子任务：`.trellis/tasks/12-27-review-desk-e2e/`　Issue：#785

## 需求

- 真实 Electron E2E（mock SSE 模型返回带 `findings` 的 JSON）：
  - 入口：命令面板「打开审阅规则台」与侧栏；
  - 保存 / 编辑规则包，内置示例套用；删除规则包二次确认；
  - 选文档 → 运行审阅（mock 收到含规则定义与文档原文的请求）→ 发现卡片显示严重级别、规则标题 / id、
    引文与「已核对 / 待核对」状态、问题说明与建议改法；
  - 引文未命中原文的发现标「待核对」；单份损坏文档失败显示原因；
  - 逐条「采纳 / 忽略」切换并验证计数；筛选全部 / 已采纳 / 已忽略；
  - 导出 Markdown 审阅报告（默认 `审阅报告/`）：只含已采纳发现、含引文 / 问题 / 建议、忽略项不出现；
    再次导出重名追加 `（2）` 不覆盖；失败不留半成品；
  - 无模型错误；取消运行（慢速 mock）不再发起后续请求；浅 / 深截图与窄窗不撑破页面；
  - 审计不含引文 / 评论 / 建议 / 文档正文；不创建会话 / 历史；不修改原文档
- `docs/USAGE.md` 新增「审阅规则台」：文档范围、规则包字段与保存位置、内置示例、一次性无工具调用、
  引文核验口径与严重级别、采纳 / 忽略与筛选、报告导出与不覆盖、边界（不自动写回、不做正则检查器、
  不做 OCR 等）以及与资料抽取台 / 批量文档 / 文档对照台的分工
- 新增 `docs/adr/ADR-0016-review-desk.md`（为什么是规则包 + 引文核验 + 只读报告；规则模型；一次性
  无工具调用；解析 / 核验口径；采纳与不覆盖导出；审计与安全；非目标）
- `CHANGELOG.md` `[Unreleased]` 增加 `### 新增` 分类并写入审阅规则台条目，同时整理既有 #781
  资料抽取台体验条目到该分类；`check:changelog-sections` 通过

## 验收

- [ ] `tests/e2e/rules-review.mjs` 接入 `test:gui` 并在 CI 真实跑过
- [ ] 文档与 ADR 与实现一致；CHANGELOG 写入 `[Unreleased]`；`check:docs`、`check:unicode`、`lint:all` 通过

## 入手位置

- `tests/e2e/rules-review.mjs`、`docs/USAGE.md`、`docs/adr/ADR-0016-review-desk.md`、`CHANGELOG.md`
