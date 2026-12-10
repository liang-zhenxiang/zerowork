# 设计：本地资料问答

## 一、边界

- **只索引工作区**：路径经 `resolveInsideWorkspace` 同口径校验；不跟随符号链接逃逸。
- **只在本地**：不联网、不上传；索引与回答都在配置目录，页面只回片段与状态。
- **不承诺语义检索**：v1 是词法检索（CJK 二元组 + ASCII 词 + BM25）。模型负责在片段上作答；检索不到就明确说没有。
- **引用是快照**：回答记录保存引用时的文件路径、片段文本与偏移；重建索引后旧回答仍可读，不随新索引变化。

## 二、索引

### 存储

```jsonc
// <config>/knowledge/<workspaceKey>.json
{
  "schemaVersion": 1,
  "workspace": "/ws",
  "builtAt": 176...,
  "files": [
    { "path": "报告.docx", "mtimeMs": 176..., "sha256": "…", "status": "indexed", "chunkCount": 12, "chars": 9000 }
  ],
  "chunks": [
    { "id": "k1", "path": "报告.docx", "start": 0, "end": 800, "text": "…" }
  ]
}
```

- `workspaceKey` = `sha256(resolve(workspace))` 前 16 位；不同工作区互不覆盖。
- 原子写（tmp + rename）；坏 JSON 读取返回空索引 + `needsRebuild: true`，不抛。
- 索引上限 20 MiB；超过拒绝重建并提示减少文件。

### 扫描与提取

- 递归扫描，跳过 `.git` / `node_modules` / 隐藏目录 / 隐藏文件。
- 支持 `.docx` `.xlsx` `.pptx` `.pdf` `.md` `.markdown` `.txt`。
- 文件上限 50、单文件 20 MiB、提取文本 200k 字符；超限 `status:"skipped"` + `reason`，不阻塞其它文件。
- 提取：复用 `extractDocument`（Office/PDF）；md/txt 直接读；失败记录原因。

### 分块

- 目标 800 字符、10% 重叠；优先在段落/换行边界切，找不到再硬切。
- `start/end` 是提取文本的字符偏移（0-based，end 不含）。
- `id` = `k<序号>`（同一索引内唯一）；回答快照不依赖 id 跨重建。

### 增量

- 按相对路径匹配旧文件：`mtimeMs` 与 `sha256` 都没变 → 复用旧 chunks（重新编号）；否则重新提取与分块。
- 删除的文件从索引移除；新增文件加入。
- v1 每次重建仍要哈希全部候选文件（读取字节），但不重复解析未变文件。

### 检索

- 分词：CJK 连续串取二元组（单字查询取单字）；ASCII/数字按 `[a-z0-9_]+` 小写，长度 ≥2；去重后作为词项。
- 打分：BM25（k1=1.2，b=0.75），`idf` 按 chunk 级文档频率；多个词项求和。
- 返回 top N（默认 8），带 `score`；0 分不返回。
- 查询为空 / 无索引 → 空结果 + 原因。

## 三、工具

### `knowledge_search`

- 入参 `{ query, limit? }`；limit clamp 1–12。
- 调 `searchKnowledge`；把本次结果（chunkId → 快照）登记到**本会话**的最近检索表（模块级 Map，key = sessionId，只保留最后一次）；返回片段文本、文件名、分数。
- 不写文件；登记表不落盘。

### `knowledge_answer`

- 入参 `{ question, answer, citations:[{chunkId}] }`。
- 校验：非空、answer ≤ 8k、citations 1–12、每个 chunkId 都在**本会话最近一次检索**里；否则逐项拒绝。
- 保存回答记录 `<config>/knowledge-answers/<id>.json`：`{ id, question, answer, citations:[{chunkId,path,snippet,start,end}], sessionId, createdAt }`；最多 50 条。
- 返回 `{ type:"knowledge_answer_result", id, citationCount }`，文案提示工作台查看。

### 权限与白名单

- 两个工具只读工作区、只写配置目录：与 `report_draft` 同档，登记为只读工具（不逐次审批）。
- 加入 `resources/modes/craft.md` 的 tools；否则模型看不到。

## 四、界面

- 路由 `knowledge`，侧栏「资料问答」+ 命令面板。
- 三栏：
  - 左：索引状态（文件/片段/建立时间）、建立/重建按钮、进度/错误、跳过文件清单（可展开）。
  - 中：提问框 + 回答流（问题、答案正文、引用 chips、时间）；生成中状态可停止。
  - 右：引用详情（文件名、片段全文、偏移、复制片段）；无选中时显示使用提示。
- 交互：
  - 「建立索引」调 IPC，等待返回；失败可重试。
  - 提问：发结构化提示给当前会话，轮询 `knowledge:answers` 找本次新增回答；超时提示去对话查看。
  - 引用 chip：点击选中，右侧展示；空引用/无结果有说明。
- 状态：无索引、索引中、索引失败、无资料、提问中、无回答、历史回答。
- 响应式：>1120 三栏；900–1120 右侧折叠为抽屉；<900 单列。

## 五、IPC

- `knowledge:status` → `{ builtAt, fileCount, chunkCount, skipped:[...], needsRebuild }`
- `knowledge:build` → 同 status（同步等待，UI 显示进行中）
- `knowledge:answers` → 最近回答摘要（id/question/createdAt/citationCount）
- `knowledge:read-answer` → 完整回答（含引用快照）
- 不向渲染层回索引全文；片段只通过回答的引用快照或检索工具回给模型。

## 六、失败面

| 情况 | 行为 |
| --- | --- |
| 空/坏索引 | status 标 `needsRebuild`；提问提示先建立 |
| 文件超限/解析失败 | 跳过并列出原因，其余继续 |
| 查询无命中 | 工具返回空 + 建议换词；回答说「资料里没有」 |
| 引用 id 不在本次检索 | `knowledge_answer` 拒绝 |
| 索引写盘失败 | 报错并保留旧索引（原子写） |
| 模型未调用工具 | 工作台超时提示，可重试 |

## 七、测试

- 单测：分块边界与重叠、分词（中英混合）、BM25 排序、增量复用、坏索引、上限、引用校验、回答存储上限。
- e2e：真实 Electron + mock 模型（search → answer）；建索引 → 提问 → 回答 → 点引用；重建后新文件可检索。
- 反向验证：去掉引用校验 → 未知 chunkId 用例变红；去掉增量复用 → 重建标记用例变红。
