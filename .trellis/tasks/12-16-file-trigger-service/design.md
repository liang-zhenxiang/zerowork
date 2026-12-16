# 技术设计 · 目录监视服务与运行编排

## 新模块 `file-watcher.js`

```js
class FileTriggerService {
  constructor({ store, scheduler, now, platform, watchFactory, debounce })
  start()                       // 装载所有 active 且 trigger==="file" 的任务
  stop()                        // 关闭全部 watcher、清定时器
  syncTask(taskId)              // 新增/编辑/启停后：重建或卸载单个任务
  removeTask(taskId)            // 删除任务
  handleRunFinished(taskId, at) // scheduler 在运行结束时回调
}
```

- `watchFactory(dir, options, listener)` 默认为 `fs.watch`，测试注入假实现
- 平台非 win32/darwin：不装载，任务 `watchState = {status:"unavailable", reason}`
- `fs.watch(dir, { recursive:true, persistent:false })`
- 事件映射：
  - `change` → modify
  - `rename` → 文件仍存在则 create，否则 delete（`existsSync`/`lstat`）
  - filename 为空（某些平台）→ 忽略并计数
- 事件路径是**相对监视目录**（与策略层口径一致），统一成 `/` 分隔
- 每个任务一个 debounce 缓冲：首次事件起 `debounceMs` 后 flush；期间同路径覆盖

## 一批事件的判定

flush 时对事件按顺序调用 `matchFileEvent`（同一份 state），收集：

- `run`：记入本次运行文件
- `defer`：说明已有一次运行在进行，合并结果在 `result.files`
- `drop`：忽略

若本批出现 `run`，把 `defer` 合并进来的文件也并入本次运行，然后调用
`scheduler.triggerFileTask(taskId, files, now)` 一次；随后清空 `pendingFiles`，
把 state 持久化到 `task.fileTriggerState`。

## 调度器接入（`session-files.js`）

- `dueTasks` / `recoverTasks`：文件任务 `nextRunAt` 恒为空，跳过 `nextRunAfter`
- `AutomationScheduler` 新增 `triggerFileTask(taskId, files, at)`：
  `enqueue({ taskId, manual:false, trigger:{type:"file", files} })`
- `execute` 把 `entry` 传给 `options.execute(task, entry)`；文件任务结束后
  **不**更新 `nextRunAt`，改调 `options.onFileRunFinished(taskId, finishedAt)`
- 运行记录增加 `trigger: { type:"file", files }`（有上限），与手动/定时区分
- `runNow` 仍可用于文件任务；手动运行不推进/不清空文件触发状态

## 提示词上下文

执行器 `createAutomationRunExecutor` 在 `host.prompt(task.prompt)` 前拼接：

```
[文件变化触发] 以下文件在监视目录中发生变化：
- reports/2026-Q4.docx（修改）
...
任务指令：<原 prompt>
```

文件列表上限 50；超出写「另有 N 个文件未列出」。只在文件触发时拼接。

## 保存 / 启停 / 删除

- `saveAutomation`：接收 `trigger` / `fileTrigger`；文件任务用
  `validateFileTrigger({cwd})` 校验；`nextRunAt` 为空，状态 active（除非原 paused）
- `toggleAutomation`：文件任务只切 status；保存后 `fileTriggerService.syncTask(id)`
- 删除 handler：`fileTriggerService.removeTask(id)` 后再删
- daemon 启动：`scheduler.start()` 后 `fileTriggerService.start()`；
  退出/重置时 `stop()`

## 持久化

`task.fileTriggerState`（可选）：

```js
{ lastRunAt, runStartedAt, pendingFiles, pendingOverflow, windowStart, windowCount }
```

- 每次 state 变化后 `store.upsert({...task, fileTriggerState})`
- `parseTask` 不认识该字段也没关系（只校验已知字段）；服务读取时用
  `normalizeState` 兜底，坏状态当空并记一条诊断
- daemon 重启后从 state 恢复冷却/小时窗口；运行中的 `runStartedAt` 在
  `start()` 时清 0（进程重启后不可能还有运行）

## 失败与状态

- watcher 抛错 / 目录被删：关闭该 watcher，任务 `watchState = {status:"unavailable", reason}`，
  推 `changed` 让界面刷新；不自动无限重试
- 任务从文件切回定时：卸载 watcher，清 `fileTriggerState`
- 删除监视目录后再保存任务：校验失败，明确提示

## 测试

- 假 watcher：事件 → debounce → 一次 run；不匹配/忽略不 run
- 运行中事件 → defer 合并；运行结束 `handleRunFinished` 冷却后一次 run
- 冷却/小时上限：不重复
- 停用卸载、启用恢复、重启恢复、目录错误降级
- 调度器：文件任务不进 dueTasks；triggerFileTask 带上下文；文件任务结束不调 nextRunAfter
