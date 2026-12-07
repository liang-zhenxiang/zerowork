# 执行清单：资料成稿工作台（v0.36.0）

> 一轮四个 Issue、四个分支、四个 PR，按依赖顺序完成。
> 每个 Issue 开工前在 Issue 里留一行「我开始了」，并确认没有其他 PR / 分支在做同一项。

## Issue #615 —— 来源包与草稿存储

- [ ] 新增 `src/main/daemon/report-sources.js`：`collectReportSources({ paths, cwd, limits? })`
  - 1–5 个文件；工作区内、存在、普通文件、单文件 ≤ 20 MiB、总 ≤ 50 MiB
  - 复用 `extractDocument`；单文件文本 ≤ 40k 字符并记 `truncated`
  - 返回 `sources[]`：id / path / name / ext / bytes / chars / truncated / sha256 / excerpt（120 字）
- [ ] 新增 `src/main/daemon/report-drafts.js`：`buildReportDraft` / `saveReportDraft` / `listReportDrafts` / `readReportDraft` / `updateReportDraft` / `deleteReportDraft`
  - 原子写、id 校验、坏记录忽略、512 KiB 上限
  - `normalizeReportDraft` 校验章节/要点/sourceIds，错误指出第几节第几点
- [ ] 单测：`tests/unit/report-sources.test.mjs`、`tests/unit/report-drafts.test.mjs`
- [ ] 反向验证：去掉来源 id 校验 → 对应用例变红

验证：`npx vitest run tests/unit/report-sources.test.mjs tests/unit/report-drafts.test.mjs`、`npm run lint:all`

## Issue #616 —— `report_draft` 工具与大纲校验

- [ ] 新增 `src/main/daemon/report-draft-tool.js`
  - 参数校验 → `collectReportSources` 重读 → `buildReportDraft` → `saveReportDraft`
  - 返回 `report_draft_result`，文案说明「文件尚未生成」
- [ ] 注册：用户会话（`session-files.js`）与子代理（`command-exec.js`）
- [ ] PromptGuidelines：先读资料、不编数字、来源不足就减少章节、不要重复调用
- [ ] 单测：`tests/unit/report-draft-tool.test.mjs`（参数面、引用不存在、成功、坏 JSON）
- [ ] `npm run check:daemon-graph`

验证：`npx vitest run tests/unit/report-draft-tool.test.mjs`、`npm run lint:all`

## Issue #617 —— 成稿工作台界面 + IPC

- [ ] IPC 常量（`src/shared/ipc.js`）与 preload：`reports:collect-sources` / `list` / `read` / `update` / `compose`
- [ ] daemon 句柄接线（`session-files.js` 或 `index.js`），路径与参数在主进程侧再校验
- [ ] 新增 `src/renderer/src/report-composer-core.js`：步骤可用性、章节编辑、来源缺失提示、格式化（纯函数）
- [ ] 新增 `ReportComposerView`（`app.js`）+ 侧栏/命令面板入口
- [ ] 「生成大纲」发结构化消息给当前会话并轮询草稿；状态条、取消/返回、失败引导
- [ ] 三步式视觉：选资料卡、模板卡、章节编辑、结构预览；亮/暗与窄宽
- [ ] 派遣资深 UI/UX 设计师 subagent 评审，按意见迭代并截图
- [ ] 单测（core）+ e2e 可达性（真实 Electron）
- [ ] 反向验证：把「无来源提醒」去掉 → e2e 断言变红

验证：`npx vitest run tests/unit/report-composer-core.test.mjs`、`npm run test:gui:<新套件>`、`npm run lint:all`

## Issue #618 —— 生成、端到端与文档

- [ ] 新增 `src/main/daemon/report-compose.js`：草稿 → HTML → `convertHtmlToDocx` → 工作区 `.docx`
  - 模板三选一；HTML 转义；来源附录；重名后缀；失败不留半成品
  - 草稿状态与审计（不含正文）
- [ ] e2e：真实 Python 生成 docx，解压验证章节/要点/来源附录；重名不覆盖；截图
- [ ] `docs/USAGE.md` 新增「成稿工作台」
- [ ] 新增 `docs/adr/ADR-0007-local-report-composer.md`
- [ ] `CHANGELOG.md` `[Unreleased]`（新增）
- [ ] 全量：`npm test`、`npm run lint:all`、`npm run check:unicode`、`npm run build`、`npm run test:gui:<新套件>`

验证：上述全绿 + CI `CI 总览`

## 合并顺序与回滚

1. #615 合并后，#616 rebase 到新 main；#617 依赖两者；#618 最后。
2. 每个 PR 独立可回滚：底座与工具不改变既有工具行为；UI 新增路由；合成只新增文件。
3. 若 #617 界面卡住，#615 / #616 可先独立保留（模型能产草稿，用户可在对话里看到结果），不阻塞发布。
