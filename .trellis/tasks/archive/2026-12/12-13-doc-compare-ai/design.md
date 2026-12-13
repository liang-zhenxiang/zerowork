# 技术设计 · 可核验的 AI 变更解释

## 存储（`doc-compare-store.js`）

目录：`<config>/doc-compares/`，一条对照一个 JSON：

```js
{
  id: "cmp-<base36 time>-<6 hex>",
  at: 1760000000000,
  left:  { name, sha256, size },
  right: { name, sha256, size },
  stats: { added, removed, changed },
  truncated, truncatedReason,
  rows: [{ kind, hunkId: "h0", left: [seg], right: [seg] }],
  explanations: [{
    id: "exp-...",
    at,
    summary,                       // ≤ 2000 字
    citations: [{ hunkId, side, quote }],
    model?,                        // 可选，调用方传入
  }]
}
```

- 原子写（tmp + rename）；坏 JSON / 结构不对 → `undefined`（同 reports / projects）
- id 只允许 `cmp-[a-z0-9]+-[a-f0-9]{6}`，防路径穿越
- 对照记录最多 20 条，丢最旧；单条 JSON 上限 512 KiB；超限 **不保存**
  （返回 `{ok:false, reason:"too-large"}`，界面说「文档过大，AI 解释不可用」）
- 每条对照的解释最多 20 条；单条解释引用最多 20 条、quote 8–300 字

## 引用核验

复用 `report-evidence.js` 的 `normalizeQuote` 与 `isEvidenceQuoteLengthValid`：

1. `hunkId` 必须存在于该对照记录；`side ∈ {left,right}`
2. 该侧原文 = 该 hunk 该侧 segments 文本拼接
3. `normalizeQuote(quote)` 必须是 `normalizeQuote(原文)` 的**子串**
4. 任何一条失败 → **整体拒绝**，`errors` 指出第几条与原因；不保存半份解释

## 工具

`createDocCompareTools(options)` 注册两个工具：

- `doc_compare_read({ id })`：返回 `{ left, right, stats, rows: [{hunkId, kind, leftText, rightText}] }`，
  **只含非 equal 行**；id 不存在返回可诊断错误
- `doc_compare_explain({ id, summary, citations })`：
  - 校验 summary 非空 ≤ 2000 字、citations 1–20 条
  - 逐条核验；失败抛 `DocCompareExplainError`，message 列出第几条
  - 成功保存并返回 `{ ok:true, explanationId, citationCount }`

两个都声明为只读（`declareReadOnlyTools`）：不改工作区文件；`explain` 只写配置目录。

## IPC / 渲染层

- `INVOKE.docCompare` 的结果增加 `compareId`（存不下则没有）
- 新 `INVOKE.docCompareExplanations`：入参 `{ id }`，返回 `{ ok, explanations }`
- 对照台新增「AI 变更说明」区：
  - 未保存（文档过大）→ 说明原因，不显示按钮
  - 按钮「让 AI 解释」→ `window.kami.prompt({ text: buildExplainPrompt(compareId) })`，
    然后每 2 秒轮询 explanations，直到数量增加或 120 秒超时
  - 列表显示 summary、引用数、时间；引用可点击
- 引用点击：`hunkId` → 行下标，设置 `activeRow` 并滚动；该侧原文中的 quote
  用 `<mark>` 高亮（`doc-compare-core.highlightSegments`，纯函数可测）

## 提示词（`buildExplainPrompt`）

明确要求模型：先 `doc_compare_read`，再 `doc_compare_explain`；只解释有实质意义的
改动；每条结论至少一条引用；引用必须是该 hunk 该侧原文的**连续片段**，
不得改写、拼接或翻译；没有把握就少写。

## 风险

| 风险 | 处置 |
| --- | --- |
| 模型编造引用 | 工具侧逐字核验，拒绝而不是降级 |
| 对照记录过大 | 512 KiB 上限，不保存并明确告知 |
| 轮询泄漏 | 组件卸载/对照切换时清理定时器 |
| 解释面板挤占差异 | 可折叠；默认折叠，展开后位于纸面底部 |
