# PRD · Playbook 端到端、文档与 CHANGELOG

子任务：`.trellis/tasks/12-20-playbook-e2e/`　父任务：`12-20-playbook`　Issue：#721

## 需求

- E2E（真实 Electron + mock SSE 模型）：
  - 从示例创建 / 保存 / 列出 / 删除剧本；解析失败文件不拖垮列表
  - 运行带输入的剧本 → 新任务自动发送插值后的完整提示词，mock 收到请求，会话带 `playbook_run` 溯源
  - 自动化任务绑定剧本并触发 → mock 收到组装后的提示词，运行记录带剧本标识
  - 删除被绑定的剧本后再运行 → 该次运行失败且有可读原因（不静默发空 prompt）
  - 命令面板「运行剧本 · …」入口可见；速令浮窗 quick 剧本链路（若 UI 任务实现）
  - 无工作区 / 校验失败 / 无模型等错误状态有可读文案
- 文档 `docs/USAGE.md` 新增「工作区剧本（Playbook）」：文件位置与格式、变量语法、示例、
  四个入口（剧本页 / 命令面板 / 速令 / 自动化）、边界（不绕过权限、审计不写正文、quick 剧本无工具）、
  与开局模板 / 提示词模板 / 自动化的分工；命令面板表与自动化章节补入口
- ADR `docs/adr/ADR-0012-playbook.md`：为什么用工作区 Markdown 文件、变量插值与校验、
  quick 限制、自动化绑定与失效语义
- `CHANGELOG.md` `[Unreleased]` 记入用户可感知变化（分类按实际）
- `npm run lint:all`、`npm run check:unicode`、`npm run build && npm run check:renderer-assets` 全绿

## 验收

- [ ] `tests/e2e/playbook.mjs` 接入 `test:gui` 并在 CI 真实跑过
- [ ] 文档与 ADR 与实现一致，中文无 U+FFFD
- [ ] CHANGELOG 插入位置落在 `[Unreleased]`（`check:changelog-sections` 通过）

## 入手位置

- `tests/e2e/playbook.mjs`、`package.json`
- `docs/USAGE.md`、`docs/adr/ADR-0012-playbook.md`、`CHANGELOG.md`
