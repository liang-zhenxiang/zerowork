# 技术设计 · Playbook 端到端、文档与 CHANGELOG

## E2E 扩展（`tests/e2e/playbook.mjs`，#720 已有 13 项）

在既有真实 Electron 链路上补「跨层」断言，不重复单测：

1. **手动运行溯源**（运行表单检查内或新增检查）：运行带输入剧本后，从
   `h.CONFIG_DIR/sessions/*.jsonl` 读到新会话文件：
   - 第一条 `custom` 条目 `customType === "playbook_run"`，`data.id` / `data.name` 与剧本一致；
   - 首条 user 消息包含插值后的完整提示词（剧本名、输入值、步骤正文）；
   - `playbook_run` 条目**不含**输入正文（只记 id/name）。
2. **自动化绑定触发**：保存绑定剧本的自动化任务后调用 `runAutomationNow(task.id)`，
   mock 模型收到组装后的提示词（含剧本名 + 输入值 + 补充说明），`listAutomations()` 的运行记录
   带 `playbook: { id, name }`，且 success。
3. **绑定剧本失效失败**：删除被绑定剧本后再 `runAutomationNow`，该次运行 `success: false`、
   `error` 有可读原因（含剧本不可用/找不到），且 mock 未收到新请求（不静默发空 prompt）。
4. **无模型状态**：在 playwright 里移除当前 provider 的 API Key 后点运行，运行表单显示可读错误
   （模型不可用/到设置检查），不创建空会话（`listSessions` 数量不变）；随后恢复 Key。
5. 既有 13 项与浅/深截图保留；新增断言放在合适检查或新检查里，不依赖脆弱的固定文件路径
   （按 session 首条消息匹配找到目标文件）。

## 文档

- `docs/USAGE.md`：在「速令浮窗」之后、「会话检索」之前新增「工作区剧本（Playbook）」：
  - 文件位置 `<工作区>/.zerowork/playbooks/<id>.md` 与 frontmatter 示例
    （name / description / quick / inputs[key,label,placeholder,required,default] / body）
  - 变量语法 `{{key}}`（单趟插值、不二次展开输入值里的占位符；未知占位符保存时拒绝）
  - 三个内置示例与「从示例创建」才落盘
  - 四个入口：剧本页（画廊/新建/编辑/删除/运行/预览）、命令面板（打开剧本 / 运行剧本 · name）、
    速令浮窗（`quick: true` 且无必填输入）、自动化（内容来源「运行剧本」+ 输入项 + 补充说明）
  - 边界表：不绕过权限/沙箱/值守边界；审计/事件日志不写正文；`quick` 无工具一次性调用；
    删除被绑定剧本后自动化运行会失败并写明原因，不静默发空提示词；不自动写工作区示例
  - 与开局模板 / 提示词模板 / 自动化任务 / 专家的分工
- 命令面板表格补「打开剧本 / 运行剧本」；自动化章节补剧本绑定一句。
- `docs/adr/ADR-0012-playbook.md`：为什么用工作区 Markdown 文件、校验/插值口径、为什么示例不自动落盘、
  quick 限制、自动化绑定与失效语义、非目标。
- `CHANGELOG.md` `[Unreleased]` 的「新增」记入用户可感知变化（文件位置/示例/四入口/自动化绑定/quick）；
  分类按实际，不写到已发布段落。

## 验证

```bash
npm run test:gui:playbook
npm run build && npm run check:renderer-assets
npm run check:unicode
npm run lint:all
node scripts/check-changelog-sections.mjs
```
