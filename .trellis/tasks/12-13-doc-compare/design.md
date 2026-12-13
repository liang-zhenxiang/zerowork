# 技术设计 · 文档对照台

## 模块边界

```
renderer（对照台 UI）
   │ IPC：docCompare:compare / docCompare:explainList / docCompare:export
   ▼
daemon
   ├─ doc-compare.js          纯逻辑：取文、切段、对齐、内联差异、统计、上限
   ├─ doc-compare-store.js    对照记录 + 解释记录（config/doc-compares/）
   ├─ doc-compare-tools.js    doc_compare_read / doc_compare_explain（模型侧）
   └─ doc-compare-export.js   docx 审阅单（复用 report-compose 的渲染与命名）
        │
        ├─ doc-extract.js     docx/md/txt 正文提取
        ├─ version-store.js   版本快照（二进制）
        └─ report-compose.js  docx 生成
```

## 关键契约

### 来源描述

```js
{ kind: "file", path }                       // 工作区内文件，走既有白名单
{ kind: "version", key, versionId }          // 文件历史快照
```

两侧来源分别解析为 `{ name, sha256, size, text }`；版本快照先写临时文件再
`extractDocument`，`finally` 清理。**不新增任意路径读取**。

### 差异结果

```js
{
  id,                       // 记录 id（engine 生成，store 持久化）
  identical, truncated, truncatedReason,
  left:  { name, sha256, size, unitCount },
  right: { name, sha256, size, unitCount },
  stats: { added, removed, changed },
  rows: [
    { kind: "equal|insert|delete|change", leftNo, rightNo,
      left: [{ text, kind: "same|del|ins" }], right: [...] }
  ]
}
```

段落切分：优先空行；docx 提取文本按 `\n` 段落化。对齐用 LCS；
变更块内再用字符/词级 LCS 生成内联片段。行号仅用于导航，不作为稳定 id；
hunk id 由记录 id + 序号构成。

### 上限（默认值，实现时以常量为准）

- 单侧正文 2 MiB / 4000 段；DP 单元 4,000,000；超出返回 `truncated: true`
- 对照记录最多 20 条；解释每条最多 20 条引用、5 条解释
- 版本快照读取沿用 256 KiB + 二进制 sniff 的既有边界；docx 版本允许更大，
  但受 2 MiB 提取上限

### AI 解释

`doc_compare_explain(id, summary, citations[])`：

- `summary` 非空、≤ 2000 字
- 每条 citation `{ hunkId, side: "left|right", quote }`，quote 8–300 字
- 用 `report-evidence` 同款归一化（CRLF、零宽字符、NFKC、空白折叠）后，
  必须在对应 hunk 的该侧原文中**逐字出现**；否则整体拒绝，不保存
- 保存 `{ id, at, model?, summary, citations }`；正文不写审计

## 风险与取舍

| 风险 | 处置 |
| --- | --- |
| 大文档 DP 爆炸 | 单元预算 + `truncated`，界面明确说「只对照了前 N 段」 |
| docx 提取顺序与表格文本 | 以 `extractDocument` 输出为准；测试覆盖表格；不承诺格式级位置 |
| 模型编造引用 | 工具侧逐字核验；拒绝而非降级 |
| 版本快照临时文件泄漏 | try/finally + 固定临时目录 + 文件名随机 |
| 对照台成为读任意路径跳板 | 来源只接受工作区白名单与版本存储；版本 key 必须存在 |
| 审阅单确定性 | 除生成时间外不使用当前时间/随机数；按记录顺序渲染 |

## 被否方案

- **直接在 renderer 做 diff**：无法复用 docx 提取，且大文档会阻塞界面
- **把 AI 解释做成一次性模型调用**：绕过会话与工具边界，无法核验引用
- **支持所有 Office 格式再上线**：xlsx/pptx 的差异语义不同，会拖垮本轮
