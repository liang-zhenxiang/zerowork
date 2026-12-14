# e2e 种子形态契约（SEEDS）

> 所有会话种子的磁盘形态取自真实 `.jsonl`（research/feasibility.md §1.4 与
> tests/e2e/library.mjs 的可运行样本）。**写种子前先抄这里的形状，不要凭记忆**。

## 会话文件（sessions/<name>.jsonl）

### 最小会话（无交付物）

```jsonl
{"type":"session","version":3,"id":"<uuid>","timestamp":"<ISO>","cwd":"<绝对路径>","title":"<标题>"}
{"type":"message","id":"<uuid>-m0","parentId":null,"timestamp":"<ISO>","message":{"role":"user","content":[{"type":"text","text":"首条提问"}]}}
{"type":"message","id":"<uuid>-m1","parentId":"<uuid>-m0","timestamp":"<ISO>","message":{"role":"assistant","content":[{"type":"text","text":"回复"}],"model":"<model>","usage":{...}}}
```

要点：

- **`parentId` 链**：首条 `parentId: null`；后续指向前一条的 `id`。
  不要 `parentId: <sessionId>`（部分消费方按链定位轮次）。
- **user message 必须有**：没有 user 行的会话在资料库标题派生
  （`deriveSessionTitle → splitSkillBlocks(undefined)`）会崩——
  「Cannot read properties of undefined (reading 'startsWith')」，干净 main 也崩。
- **session 行可以不带 title**：标题由 firstUserText 派生。
- **assistant 带 usage 才计入统计**：`usage: {input,output,cacheRead,cacheWrite,totalTokens,cost}`。
  mock server 默认不发 usage chunk（全 0 用量）——`startMockModelServer({ usage: { prompt_tokens, completion_tokens, total_tokens } })`。
- **多轮**：`uN.parentId = aN-1`、`aN.parentId = uN`。

### 交付物（artifacts_presented）

`artifacts_presented` 是**行顶层**的 custom 条目（不在 message 里）：

```jsonl
{"type":"custom","customType":"artifacts_presented","data":{"files":[{"path":"<绝对路径>","size":2048,"html":false,"kind":"local"}],"focusFile":"<path>"},"id":"<uuid>-a0","parentId":"<uuid>-m0","timestamp":"<ISO>"}
```

- `kind` 只有 `"local"` 与 `"url"`（present_files 的分类）。
- 磁盘上要有对应文件（资料库 `artifactExists` 会 statSync 标「文件已不在」）。
- `library.mjs` 的可运行样本：tests/e2e/library.mjs §seedSessions。

### 长会话（触发 turn-window 窗口化）

120 轮：`uN.parentId = aN-1`（首轮 `u0.parentId = id`）、`aN.parentId = uN`。
可运行样本：tests/e2e/ui-round45-shots.mjs。
注意 task 行标题是 **firstUserText 派生**（「第 1 轮提问」），不是 session title——
行匹配用派生文本。

### 双工作区（空间组 ≥2）

两个 `proj-a` / `proj-b` 目录各一份会话（cwd 分别指向），空间组才会出 2 个组头。
可运行样本：tests/e2e/ui-round46-shots.mjs。

### 文件历史（versions/<key>/）

`CONFIG_DIR/versions/<16位hex key>/`：
`meta.json`（`{path, skipped, versions:[{id,at,size,sessionId,tool,added,removed}]}`）
+ `<id>.txt` 正文。`KEY_RE = /^[0-9a-f]{16}$/`。
可运行样本：tests/e2e/ui-round39-shots.mjs。

## 陷阱清单（踩过的）

| 陷阱 | 后果 | 出处 |
| --- | --- | --- |
| 无 user message 行 | 资料库标题派生崩溃（干净 main 也崩） | 43 轮 |
| custom 行塞进 message | 资料库解析不到（行顶层才是契约） | 43 轮 |
| parentId 指向 sessionId | 轮次链定位异常 | 45 轮 |
| 种子 cwd 用「临时任务」路径 | 空间组 0 组（isTempTask 排除） | 43 轮 B |
| mock 不发 usage | 统计全 0 | 44 轮 |
