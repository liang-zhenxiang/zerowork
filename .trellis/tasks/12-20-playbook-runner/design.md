# 技术设计 · Playbook IPC、运行与自动化绑定

## 工作区根

统一用「当前工作区的剧本根」：`currentBucket.cwd` 为空或是临时任务目录 → 无工作区；
否则若存在 worktree 的源仓库则取源仓库（与 `hooksRootFor` 同口径，worktree 的剧本
存在源仓库），其余取 `currentBucket.cwd`。无工作区时 IPC 返回
`{ ok:false, reason:"no-workspace", message:"还没有选择工作空间，请先选择一个工作区目录后再试。" }`。

## 新增模块 `playbook-run.js`（薄编排，reader 可注入）

- `composePlaybookRun({ cwd, id, inputs, readPlaybook })`：
  - `readPlaybook({ cwd, id })` → 失败原样返回（`not-found` / 无效等 + 可读 message）
  - `validatePlaybookInputs` / `composePlaybookPrompt` → `{ ok:true, prompt, playbook:{id,name} }`
- `composeAutomationPlaybookPrompt(task, { readPlaybook, fileTriggerPrompt? })`：
  - 无 `task.playbook` → `{ ok:true, prompt: task.prompt ?? "", playbook: undefined }`
  - 有 `task.playbook`：
    - 读剧本失败 → `{ ok:false, reason, message: "剧本不可用：…" }`（**不回落空 prompt**）
    - `composePlaybookPrompt(playbook, task.playbook.inputs)` → 组装 prompt
    - `task.prompt` 非空时追加 `\n\n## 补充说明\n<task.prompt>`；为空则只用剧本 prompt
    - 返回 `{ ok:true, prompt, playbook:{id,name} }`
- 单测 `tests/unit/playbook-run.test.mjs` 覆盖上述全部分支。

## IPC（`shared/ipc.js` / `preload/index.js` / `session-files.js`）

- `playbook:list` → `listPlaybooks({ cwd: root })`，附 `root` 与 `hasWorkspace`（无工作区给
  `no-workspace` 失败，不静默读默认目录）
- `playbook:samples` → `{ ok:true, samples: samplePlaybooks() }`
- `playbook:save` → 入参 `{ id?, name, description, quick, inputs, body }`；调
  `savePlaybook({ cwd: root, ...input })`；成功后 `eventLog.append({ kind:"playbook_saved", id, name })`
- `playbook:delete` → 入参 `{ id }`；成功后 `eventLog.append({ kind:"playbook_deleted", id })`
- `playbook:compose` → 入参 `{ id, inputs }`；返回 `{ ok:true, prompt, playbook:{id,name} }`
- `playbook:run` → 入参 `{ id, inputs }`：
  1. `composePlaybookRun`（校验输入并组装 prompt）
  2. 校验当前模型可用（与 quick / automation 同口径：缺模型 / `!catalog.isUsable` 返回可诊断
     `{ ok:false, reason, message }`，**在创建新任务之前**，不留空会话）
  3. `await newTask(root)`（当前工作区；旧运行任务后台保活）
  4. `const host = await getHost(currentBucket)`；`host.markPlaybookRun({ id, name })`
     （`SessionHost` 新增方法，写 `playbook_run` custom 条目，只记 id/name，不写输入正文）
  5. 走既有 prompt 路径发送 prompt（复用 `INVOKE.prompt` 的逻辑/helper：`expandSkillInvocation`、
     排队、`accepted` 等待 run_started），返回 `{ ok:true, sessionId, playbook:{id,name} }`
  6. 失败一律 `{ ok:false, reason, message }`，不抛到渲染层

## 自动化绑定

- `task.playbook?: { id: string, inputs: Record<string,string> }`（可选）
- `saveAutomation`：
  - `playbook` 三态：`undefined` 沿用（新建 = 无）、`null` 清除、对象 = 校验后设置
  - 校验：`isValidPlaybookId(id)` → `readPlaybook({ cwd, id })` → `validatePlaybookInputs`；
    失败 `throw new Error(...)`（与现有保存校验同风格）
  - 绑定剧本时 `task.prompt` 可空（作为可选补充说明）；未绑定时仍必须非空
  - 落盘 `task.playbook = { id, inputs: 校验后的值 }`
  - 事件日志：绑定变化写 `eventLog.append({ kind:"automation_playbook_saved", taskId, playbookId })`
- `parseTask`（`automation.js`）：读取时校验 `playbook` 形状（对象、合法 id、inputs 为字符串
  值对象），非法即 `bad(...)` 响亮报错；不做磁盘读取
- `createAutomationRunExecutor`：
  - 用 `composeAutomationPlaybookPrompt` 得到 prompt / playbookMeta；失败时在创建宿主前
    抛出（由外层 catch 转成 `{ sessionId:"", success:false, error }`），因此不会静默发空 prompt
  - 文件触发的 `buildFileTriggerPrompt` 仍拼在最终 prompt 前
  - `outcome` 带 `playbook: { id, name? }`（读取成功时带 name；失败时至少带 id）
- 调度器 `execute` 把 `outcome.playbook` 写入 runRecord（只增字段，老记录无该字段）
- 权限 / 沙箱：完全沿用 run 会话既有的 `buildRunExtensions` 与值守边界，不改任何权限逻辑

## 测试

- `tests/unit/playbook-run.test.mjs`：composePlaybookRun（成功/缺剧本/缺必填）、
  composeAutomationPlaybookPrompt（无绑定/有绑定/补充说明/缺剧本失败不改空 prompt）、
  automation `parseTask` 接受合法 playbook、拒绝非法形状
- 需要时扩展 `tests/unit/automation*.test.mjs`（scheduler runRecord 带 playbook 字段）
- 不启动 Electron；不调真实模型
