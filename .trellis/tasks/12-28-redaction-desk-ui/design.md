# 设计 · 脱敏工作台界面

## 信息架构与命名

- 复用 `.settings-head` / `.settings-body` 骨架；新页面全部使用 `redaction-` 前缀，避免与既有
  `review-*` / `extract-*` / `template-*` 冲突：
  - `data-redaction-page` / `data-redaction-step`
  - CSS：`.redaction-steps` / `.redaction-step` / `.redaction-step1-grid` / `.redaction-card` / `.redaction-footer-bar` /
    `.redaction-hit-card` / `.redaction-quote` 等；不改既有 `.extract-*` / `.rules-review-*` / `.rv-*`
  - view id `"redaction"`；组件 `RedactionDeskView`；renderer 纯逻辑 `redaction-core.js`；单测
    `tests/unit/redaction-ui-core.test.mjs`；E2E `tests/e2e/redaction-desk.mjs`；脚本 `test:gui:redaction-desk`
- 侧栏在「审阅规则台」之后加入「脱敏工作台」`{ icon: IconRedaction, label: "脱敏工作台", ready: true, view: "redaction" }`；
  命令面板 `action:redaction`「打开脱敏工作台」，副标题「本地检测敏感信息并导出脱敏副本」；App 增加 `openRedaction`。

## 三步布局

### 第 1 步：选文档与方案

- `.redaction-step1-grid` 两列 `minmax(0,1fr)`；≤900px 单列。
- 左：文档卡（标题 + 数量、搜索框、seg-toggle 类型筛选 全部/Word/Markdown/文本、文档行复选 + 文件类型徽标 +
  名称 / 路径 / 大小、全选可见 / 清空、已选计数 `已选 N 份（上限 20）`）。
- 右：脱敏方案卡（已保存方案卡片：名称 / 描述 / 类别 chips（含 token 提示） / 使用按钮或「当前选用」状态徽标 /
  编辑 / 删除二次确认；内置 2 个只读示例带「示例」标签；新建 / 编辑编辑器：名称、描述、类别复选列表（每项标签 +
  替换 token）、自定义词行（输入 + 删除 + 添加，显示条数 / 上限）、错误框与行内错误；取消 / 保存）。
- 底部 `.redaction-footer-bar` 吸底全宽：摘要 `已选 N 份文档 · <方案名> · <类别数> 个类别 / <自定义词数> 个自定义词`、
  提示文案与「下一步：确认并扫描」。
- 选中方案状态：已保存方案用绿色「✓ 当前选用」徽标（与规则台一致），未保存示例 / 草稿用当前方案条提供「修改当前方案」。

### 第 2 步：确认并扫描

- 所选栏、说明文案（确定性本地、不调模型、不联网）、文档回顾卡（类型徽标 + 名称 / 路径 / 大小）、方案回顾卡
  （类别 chips + 替换 token、自定义词列表）、提示「原文档不会被修改，导出的是新的脱敏副本」。
- 吸底 `.redaction-footer-bar`：左摘要（方案名 · N 份文档 · M 个类别 / K 个自定义词 + 提示），右「上一步」+
  「开始扫描（N 份）」；错误框可读。

### 第 3 步：核对与导出

- 作业头 `.redaction-job-head`（`data-job-status`）：状态徽章、方案名、进度条、`文档：完成 X · 失败 Y · 已取消 Z`、
  `命中：共 T · 待脱敏 R · 已保留 K`；运行中显示「取消运行」（二次确认），完成后主按钮「导出脱敏副本」+「新建脱敏」
  （二次确认，保留当前决策不丢提示）。
- 文档状态列表 `.redaction-job-files`：每份状态徽标、序号、名称 / 路径 / 失败原因、命中计数；全部完成无错误时
  折叠为 `<details>` 摘要。
- 筛选条：seg-toggle 按处理状态 `全部 T / 待脱敏 R / 已保留 K`；类别筛选 chips（仅出现于命中的类别，带计数），
  空态说明。
- 命中区 `.redaction-findings` 按文档分组（`.redaction-doc-section`，`data-file-index`）：
  - 文档头：名称、状态徽标、`共 N 处命中 · 待脱敏 R · 已保留 K`；文档级批量「全部脱敏 / 全部保留」；
  - 命中卡片 `.redaction-hit-card[data-category][data-action]`：
    - 头部：类别徽章（如「邮箱」）、替换 token 芯片（如 `[邮箱]`，`title` 说明）、状态/操作按钮；
    - 上下文片段 `.redaction-context`：`before` + `<mark>` 命中原值 `</mark>` + `after`，保留空白折叠；
    - 「脱敏 / 保留」按钮 `.redaction-redact-btn` / `.redaction-keep-btn`（`aria-pressed`，选中态高亮而非禁用灰；
      运行中禁用）；
    - 卡片按 action 区分样式（保留态中性，不降整卡透明度导致对比度不足）；
  - 文档脱敏预览 `.redaction-preview`：`<details>` 折叠或并排预览，展示按当前决策替换后的文本片段（可截断标注），
    便于核对 token 与保留项。
- 导出区 `.redaction-export-bar`（普通卡片，不吸底遮挡内容）：输出目录（默认 `脱敏结果`）、「导出脱敏副本」主按钮、
  说明（只替换「脱敏」项、原文档不变、重名追加编号、不覆盖已有文件）、错误框、结果摘要与文件列表；顶部导出主按钮
  触发同一导出函数并用 toast 提示成功 / 失败。

## 纯逻辑（renderer redaction-core.js）

- 常量：`REDACTION_STEPS`、`REDACTION_MAX_FILES=20`、`REDACTION_MAX_CUSTOM_TERMS=50`、`REDACTION_MAX_PROFILE_NAME=60`、
  `REDACTION_MAX_PROFILE_DESCRIPTION=200`、`REDACTION_MAX_CUSTOM_TERM_CHARS=50`、`REDACTION_MIN_CUSTOM_TERM_CHARS=2`、
  `REDACTION_CATEGORY_META`（与 daemon 同顺序 / 标签 / token）、`REDACTION_TYPE_FILTERS`、
  `REDACTION_ACTION_FILTERS`、`REDACTION_FILE_STATUS_META`。
- 函数：`redactionFileKind` / `redactionFileTypeLabel` / `filterRedactionFiles` / `formatRedactionBytes` /
  `newProfileDraft` / `profileToDraft` / `sampleToDraft` / `validateRedactionProfileDraft` /
  `canProceedStep1({ selectedCount, profile })` / `selectionSummary({ selectedCount, profile })` /
  `hitCounts(hits)` / `filterRedactionHits(hits, { actionFilter, categoryFilter })` / `formatHitCounts(counts)` /
  `jobProgressPercent(job)` / `jobSummaryText(job)` / `applyRedactionEvent(job, event)` / `exportSummary(result)`。
- 事件归并：只认当前 `jobId`；作业终态后迟到的 running / 相反终态不覆盖；文件终态后迟到的 queued/running 不覆盖。

## 可访问性

- 命中切换按钮 `aria-pressed`、类别徽章文字 + 样式双通道；进度条 `role="progressbar"` + aria-valuenow；
  引用片段 `<mark>` 不依赖颜色单通道（有类别标签）；成功 / 失败用 toast + 内联文字双通道；窄窗下按钮 / 筛选可换行。
