# PRD · 批量文档端到端、文档与 CHANGELOG

子任务：`.trellis/tasks/12-22-batch-docs-e2e/`　父任务：`12-22-batch-docs`　Issue：#738

## 需求

- E2E（真实 Electron + mock SSE 模型）：
  - `.md` / `.txt` 选文档 → `rewrite` 运行 → 逐份结果与差异 → 接受一份（写回 + 文件历史旧版）
    → 拒绝另一份（文件不变）
  - 运行后文件被改动 → 标过期，接受被拒并给出原因
  - `report` 模式 → 原文件不变、导出汇总 Markdown 到工作区
  - 自定义指令与工作区剧本两种来源
  - 取消、无模型 / 失败状态有可读文案
  - 命令面板与剧本页「批量运行」入口可见
- `docs/USAGE.md` 新增「批量文档工作台」：两种模式、文件范围与上限、来源、逐份接受与版本历史、
  docx 新文件、导出、边界；与「跨文件批量修改」「文档对照台」「自动化」分工
- `docs/adr/ADR-0013-batch-docs.md`：一次性无工具调用、逐份接受/拒绝、md/txt 覆盖+版本 vs
  docx 新文件、哈希过期、与固定批量替换边界
- `CHANGELOG.md` `[Unreleased]` 记入用户可感知变化
- `lint:all`、`check:unicode`、构建产物契约全绿

## 验收

- [ ] `tests/e2e/batch-docs.mjs` 接入 `test:gui` 并在 CI 真实跑过
- [ ] 文档与 ADR 与实现一致；CHANGELOG 插入 `[Unreleased]` 且 `check-changelog-sections` 通过

## 入手位置

- `tests/e2e/batch-docs.mjs`、`package.json`
- `docs/USAGE.md`、`docs/adr/ADR-0013-batch-docs.md`、`CHANGELOG.md`
