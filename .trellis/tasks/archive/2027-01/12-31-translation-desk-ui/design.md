# 设计 · 双语对照翻译台界面

## 信息架构

- 全部使用 `translation-` 前缀：`data-translation-page` / `data-translation-step`、`.translation-*` 样式；
  `TranslationDeskView`、`translation-core.js`、`tests/e2e/translation-desk.mjs`、`test:gui:translation-desk`。
- 侧栏在「脱敏工作台」后加入「双语翻译台」`{ icon: IconTranslation, label: "双语翻译台", ready: true, view: "translation" }`；
  命令面板 `action:translation`「打开双语翻译台」（副标题「逐段翻译并对齐原文译文，导出双语文档」）。
- 三步：① 选文档与设置 → ② 确认并翻译 → ③ 双语核对与导出。

## 三步布局

- 第 1 步：`.translation-step1-grid` 两列 → 左边文档卡（搜索 + 类型筛选 全部 / Word / Markdown / 文本、多选行、
  全选可见 / 清空、已选 N / 上限 10）；右边设置卡：语言两列（目标语言必选默认「简体中文」，源语言默认「自动识别」）、
  术语表区（卡片名称 / 描述 / 词条数 / 使用或「当前选用」徽标 / 编辑 / 删除二次确认；示例带「示例」标签；
  编辑器：名称 / 描述 / 词条行 `原文输入 → 译文输入` + 删除 + 添加 + 行内校验、取消 / 保存；另提供「不使用术语表」提示）；
  底部吸底摘要条（`已选 N 份文档 · 目标语言 · 术语表名/未使用术语表`）与下一步。
- 第 2 步：所选摘要条、说明（一次性无工具调用、原文档不改、导出双语文档）、文档回顾、语言与术语表回顾、补充要求
  textarea（可选 ≤1000 字）、错误框；吸底上一步 / 开始翻译（N 份）。
- 第 3 步：作业头（状态徽章、`目标语言 · 术语表名`、进度条、`文档：完成 · 失败 · 已取消`、`段落：共 · 已翻译 ·
  未翻译`、取消二次确认 / 新建确认 / 顶部导出）；文档状态列表（全部完成折叠）；筛选 seg-toggle 全部 / 已翻译 / 未翻译；
  按文档分组的双语段落区：每段卡片 `.translation-pair`（`data-paragraph-id`、`data-status`）：编号 + 状态徽章、两列
  （原文 / 译文；≤900px 上下堆叠），译文可切换为 textarea 编辑（保存 / 取消），每段有「重译本段」按钮（非 running；
  单段请求中禁用并显示「重译中…」）；未翻译段落用 warning 提示并可重译；导出区默认 `双语结果`、结果摘要 / 文件列表 /
  错误框 / toast。编辑与重译只更新当前段落；运行中禁用编辑 / 重译 / 导出。

## 纯逻辑（renderer translation-core.js）

- 常量：`TRANSLATION_STEPS`、`TRANSLATION_TARGET_LANGUAGES`（id/label）、`TRANSLATION_SOURCE_LANGUAGES`（auto + 7）、
  `TRANSLATION_MAX_FILES=10`、术语表上限 / 名称描述 / 词条长度 / 补充要求上限（与 daemon 同值）、
  `TRANSLATION_TYPE_FILTERS`、`TRANSLATION_PARAGRAPH_FILTERS`、`TRANSLATION_FILE_STATUS_META`。
- 函数：`translationLanguageLabel` / `filterTranslationFiles` / `formatTranslationBytes` /
  `newGlossaryDraft` / `glossaryToDraft` / `sampleToDraft` / `validateGlossaryDraft` /
  `canProceedStep1` / `selectionSummary` / `paragraphCounts` / `filterParagraphs` / `formatParagraphCounts` /
  `jobProgressPercent` / `jobSummaryText` / `applyTranslationEvent` / `exportSummary`。
- 事件归并规则与既有工作台一致（只认当前 jobId，终态不回退）。
