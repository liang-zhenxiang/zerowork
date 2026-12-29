# PRD · 脱敏工作台页面、入口、样式与最小 E2E

子任务：`.trellis/tasks/12-28-redaction-desk-ui/`　Issue：#799

## 需求

- 新增 `src/renderer/src/redaction-core.js` 与 `tests/unit/redaction-ui-core.test.mjs`：
  - 步骤常量 `REDACTION_STEPS`（选文档与方案 / 确认并扫描 / 核对与导出）、文件 / 方案 / 自定义词上限
    （与 daemon 同口径）、类别元数据 `REDACTION_CATEGORY_META`（id / label / token / description）、状态元数据
    （文档状态、命中 action、筛选）
  - 文件筛选 `filterRedactionFiles(files,{query,typeFilter})`（全部 / Word / Markdown / 文本）
  - 方案草稿 `newProfileDraft` / `profileToDraft` / `sampleToDraft` / `validateRedactionProfileDraft(draft)`（与
    daemon `normalizeRedactionProfile` 同口径：名称 / 描述 / 类别至少一项或自定义词至少一项 / 自定义词 2–50 字、
    最多 50 条、去重）
  - `canProceedStep1` / `selectionSummary`、命中选择与计数 `filterRedactionHits` / `hitCounts` / `countsText`、
    `jobProgressPercent` / `jobSummaryText`、`applyRedactionEvent`（只认当前 jobId；终态不回退）、
    `exportSummary(result)`、`formatRedactionBytes`
- 新增 `RedactionDeskView` 并接入侧栏「脱敏工作台」与命令面板「打开脱敏工作台」：
  - 路由 `view === "redaction"`；`data-redaction-page` / `data-redaction-step`；侧栏 `IconRedaction`；
    命令面板 action `action:redaction`（副标题说明「本地检测敏感信息并导出脱敏副本」）
  - 第 1 步：左列文档卡（搜索、类型筛选 全部 / Word / Markdown / 文本、多选 1–20、大小与类型徽标、全选可见 /
    清空、底部已选计数）；右列脱敏方案卡（已保存卡片：使用 / 编辑 / 删除二次确认；2 个只读示例带「示例」标签与
    套用；新建 / 编辑表单：名称、描述、类别复选 chips（显示替换 token）、自定义词行（新增 / 删除，移动端折行）、
    行内与顶部错误）；吸底全宽摘要条（`已选 N 份文档 · 方案名 · M 个类别 / K 个自定义词`）与「下一步：确认并扫描」
  - 第 2 步：所选方案摘要、文档回顾、类别与自定义词回顾、说明「扫描只在本机按确定性规则匹配，不调用模型、
    不联网」；吸底操作栏「上一步 / 开始扫描（N 份）」；错误可读
  - 第 3 步：作业头（状态徽章、方案名、进度条 role=progressbar、文档与命中计数、取消运行二次确认 / 新建脱敏
    二次确认、顶部「导出脱敏副本」主按钮与「新建脱敏」）；文档状态列表（全部完成无错误可折叠、失败原因）；
    筛选条（按处理状态 全部 / 待脱敏 / 已保留 + 按类别 chips，带计数）；按文档分组的命中卡片：
    - 类别徽章（文字 + 样式双通道）、命中上下文片段（命中文字高亮）、替换 token（如 `[邮箱]`）
    - 「脱敏 / 保留」切换按钮（`aria-pressed`、当前选中态高亮；仅非 running 可改）
    - 文档级 / 全局批量操作（全部脱敏 / 全部保留）
    - 空态（无命中 / 筛选后无结果）与截断提示（truncated）
    - 脱敏预览（至少展示当前文档脱敏后的文本片段或完整预览；可用折叠 / 预览卡）
    - 导出区：输出目录默认 `脱敏结果`、导出按钮、导出结果摘要（`已导出：脱敏结果/…（N 份文档，M 处已脱敏，X KB）`）、
      错误框与 toast；重名自动编号，导出后仍可调整决策再导出
- `.redaction-*` 样式只用既有设计 token；浅 / 深色成立；≤900px 折单列、不横向溢出；类名冲突基线无新增
- `tests/e2e/redaction-desk.mjs` 最小真实 Electron 链路并接入 `package.json` 的 `test:gui:redaction-desk` 与 `test:gui`
- 资深 UI/UX 设计师评审并迭代

## 验收

- [ ] `npx vitest run tests/unit/redaction-ui-core.test.mjs`、`npm run test:gui:redaction-desk`、
      `npm run build && npm run check:renderer-assets`、`npm run check:unicode`、`npm run lint:all` 通过
- [ ] 关联 GUI 回归（extraction-desk / rules-review / template-studio / palette / playbook）通过
- [ ] 浅 / 深截图与窄窗验证通过

## 入手位置

- 新增 `src/renderer/src/redaction-core.js`、`tests/unit/redaction-ui-core.test.mjs`、`tests/e2e/redaction-desk.mjs`
- 修改 `src/renderer/src/app.js`、`src/renderer/src/app.css`、`package.json`

## 难度

中偏难
