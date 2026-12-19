# 技术设计 · 速令一次性调用与存入速记

## 模块 `src/main/daemon/quick-command.js`

### 纯逻辑（可单测，不 import Electron）

- `QUICK_ACTIONS = ["summarize", "translate", "rewrite", "custom"]`
- `QUICK_INPUT_MAX_CHARS = 20000`、`QUICK_OUTPUT_MAX_CHARS = 20000`
- `buildQuickPrompt({ action, text, instruction })` → `{ ok:true, prompt } | { ok:false, reason, message }`
  - text trim 后为空 → 拒绝；长度 > 上限 → 拒绝并给出实际字数
  - custom 必须有非空 instruction；其余动作忽略 instruction
  - 动作模板：
    - summarize：简洁总结，保留关键事实与数字
    - translate：中文译英文、其他语言译中文，保持语气与格式
    - rewrite：改写得更清晰简洁，保持原意
    - custom：`instruction` + 原文
- `deriveQuickNoteName({ action, text, now })` → 安全文件名（不含扩展名）：
  `YYYY-MM-DD HHmm <动作标签>-<首行清洗>`；首行取前 24 字、非法字符替换、空白折叠
- `renderQuickNote({ action, text, result, at, modelKey? })` → Markdown 正文

### 编排 `createQuickRunner(deps)`

依赖注入（与 compare 同款）：

```js
{
  getModelKey, getCatalog, getCwd, getThinkingLevel,
  createHost,            // SessionHost.create 的包装
  resources, isTempCwd,
  now, pushEvent,        // pushEvent({runId, type, text?, message?})
  reportError,
  timeoutMs?
}
```

- `start({ text, action, instruction })`：
  1. `buildQuickPrompt` 校验 → 返回 `{ ok:true, runId }` 或 `{ ok:false, reason, message }`
  2. 校验模型可用（与 compare 同口径）
  3. 创建临时宿主：`toolsOverride: []`、`extensions: []`、`markCompareRun`（不进侧栏/统计/台账）
  4. 把宿主 `assistant_delta`（或等价增量事件）转成 `{runId,type:"delta",text}`；
     终态 `{type:"done", text}` / `{type:"error", message}` / `{type:"cancelled"}`
  5. 超时保护（默认 60s）；结束后 dispose 宿主并从活动表移除
- `cancel(runId)`：调用宿主 abort；不存在则 no-op
- 同一时刻允许多个 runId（各自独立）；活动表上限保护（如 8 个）

### 存入速记

`saveQuickNote({ cwd, action, text, result, modelKey? }, options)`：

- 校验 cwd（调用方 handler 先 `validateWorkspacePath`）
- 目录 `<cwd>/速记/`（mkdir recursive）
- 文件名 `deriveQuickNoteName` + `.md`，重名追加 `（2）`、`（3）`… 不覆盖
- 内容用 `renderQuickNote`；写盘用临时文件 + rename
- 写一条审计：`生成速记（<动作>）：<文件名>，原文 N 字 / 结果 M 字`（不写正文）
- 返回 `{ ok:true, path, bytes }`；失败返回 `{ ok:false, reason, message }`

## IPC

- `INVOKE.quickRun`：入参 `{ text, action, instruction? }` → `{ ok:true, runId }` / `{ ok:false, reason, message }`
- `INVOKE.quickCancel`：`{ runId }` → `{ ok:true }`
- `INVOKE.quickSaveNote`：`{ text, result, action, modelKey? }` → `{ ok:true, path, bytes }` / `{ ok:false, ... }`
- `PUSH.quickEvent`：`{ runId, type:"delta"|"done"|"error"|"cancelled", text?, message? }`

handler 在 `session-files.js` 注册；`getCwd` 取 `currentBucket.cwd`；`quickSaveNote` 先校验 cwd。
preload 增加 `quickRun`、`quickCancel`、`quickSaveNote`、`onQuickEvent(cb)`。

## 测试

- `tests/unit/quick-command.test.mjs`：
  - prompt 构造四动作 / 空文本 / 超长 / custom 缺指令
  - 文件名派生（中文、非法字符、超长、首行空）
  - 保存：内容含原文与结果、重名不覆盖、审计不含正文、写盘失败清理
  - runner（假 createHost）：delta 拼接、done、error、cancel、超时、模型不可用、宿主 dispose
- 不调用真实模型、不启动 Electron
