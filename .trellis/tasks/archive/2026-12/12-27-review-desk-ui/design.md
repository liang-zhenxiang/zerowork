# 设计 · 审阅规则台界面

## 信息架构

- 复用 `.settings-head` / `.settings-body` 骨架：`data-rules-review-page` / `data-rules-review-step`；
  步骤条 `.rules-review-steps` 等全部使用 `rules-review-` 前缀，避免与既有 `.review-*`（变更审阅）冲突。
- 第 1 步：`.rules-review-step1-grid` 两列（minmax(0,1fr) 各一）；左列文档卡（搜索 + 类型筛选
  seg-toggle + 文档行复选 + 底部已选计数 / 全选可见 / 清空）；右列规则包卡（已保存卡片 + 编辑器 +
  当前方案条（仅未保存的示例 / 草稿）+ 内置示例列表）。底部全宽摘要条 `.rules-review-footer-bar` 吸底，
  摘要与「下一步：确认并运行」按钮。
- 第 2 步：所选栏、文档回顾卡、规则清单只读表（id / 标题 / 严重级别 / 审阅口径）、补充说明输入、
  错误框、底部上一步 / 开始按钮。
- 第 3 步：
  - `.rules-review-job-head`：状态徽章、规则包名、进度条（role=progressbar）、计数（文档 / 发现分组）、
    取消运行（二次确认）/ 新建审阅；
  - 文档状态列表 `.rules-review-job-files`（全完成无错误时折叠为 `<details>` 摘要）；
  - 筛选工具条 `.rules-review-filter`（全部 / 已采纳 / 已忽略，带数量，seg-toggle）；
  - 发现区 `.rules-review-findings`：按文档分组 `.rules-review-doc-section`（文档标题与状态、
    失败原因或无可采纳发现说明）；每张 `.rules-review-finding` 卡片含严重级别徽章、规则标题 / id、
    引文核对状态徽章、引用块 `.rules-review-quote`、问题说明、建议改法、底部操作区
    「采纳」（`.rules-review-accept-btn`）与「忽略」（`.rules-review-ignore-btn`），按钮带
    `aria-pressed` 与禁用态（运行中 / 正在保存）；筛选后空态给出可读提示；
  - 导出区 `.rules-review-export-bar`（普通卡片，不吸底以免遮挡发现卡片）：输出目录（默认 `审阅报告`）、
    「导出审阅报告」（主按钮）、结果行 `.rules-review-export-result` / 错误框与 toast。

## 纯逻辑（rules-review-core.js）

- 常量：`RULES_REVIEW_STEPS`、`RULES_REVIEW_MAX_FILES=20`、`RULES_REVIEW_MAX_RULES=30` 等与 daemon
  同口径的上限；严重级别 `RULES_REVIEW_SEVERITY_META`（高 / 中 / 低，tone error/warn/muted）；发现核对状态
  `RULES_REVIEW_FINDING_STATUS_META`（已核对 ok / 待核对 warn）；文档行状态 `RULES_REVIEW_FILE_STATUS_META`
  （排队 / 审阅中 / 完成 / 失败 / 已取消）；筛选 `RULES_REVIEW_FINDING_FILTERS`（all / accepted / ignored）。
- 文件类型与筛选：`rulesReviewFileKind` / `rulesReviewFileTypeLabel` / `filterRulesReviewFiles(files,{query,typeFilter})`
  （与抽取台同一口径：全部 / PDF / Word / 文本，Markdown 与 txt 归「文本」）。
- 规则包草稿：`newRuleDraft` / `newRulesetDraft` / `rulesetToDraft` / `sampleToDraft` /
  `validateRulesetDraft(draft)`——与 daemon `normalizeReviewRuleset` 同口径（名称 / 描述 / 补充说明 /
  1–30 条规则 / id / 标题 / 严重级别 / 口径长度 / 重复 id），错误带 `ruleIndex` 用于行内定位；
  返回可直接传给 `reviewSaveRuleset` 的 payload（新建不带 id、编辑带 id）。
- `canProceedStep1({selectedCount, ruleset})` 与 `rulesReviewSelectionSummary`（已选 N 份文档 · 名称 · M 条规则）。
- 发现与计数：`findingCounts(findings)` → `{total, verified, unverified, accepted, ignored}`；
  `filterFindings(findings, filter)`；`formatReviewFileCounts(counts)`（文档：完成 / 失败 / 已取消）；
  `formatReviewFindingCounts(findings)`（发现：已采纳 / 已忽略 / 已核对 / 待核对）；
  `jobProgressPercent(job)`、`jobSummaryText(job)`；
  `applyRulesReviewEvent(job, event)`：只认当前 jobId；终态不回退（job/file 同抽取台口径）。
- `rulesReviewExportSummary(result)`：`已导出：<relPath>（<documents> 份文档，<findings> 条已采纳发现，<bytes>）`；
  `formatRulesReviewBytes`。

## 入口与可访问性

- 侧栏导航项 `{ icon: IconRulesReview, label: "审阅规则台", ready: true, view: "rules-review" }`；
  命令面板 `action:rules-review`「打开审阅规则台」；`App` 增加 `openRulesReview` 与 `returnView` 同既有页面；
  路由 `view === "rules-review"` 渲染 `RulesReviewView({ cwd, onClose, onToast })`。
- 发现卡片操作按钮可键盘聚焦；`aria-pressed` 表达采纳 / 忽略；引文引用块带 `aria-label`；状态徽章
  使用文字 + 样式双通道；无发现 / 运行中 / 忙碌态有文字说明；所有 IPC 失败都展示可读 message。
