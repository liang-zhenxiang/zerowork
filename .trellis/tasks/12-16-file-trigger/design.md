# 技术设计 · 目录触发器

## 任务模型（兼容优先）

**不把 `schedule` 嵌套进触发器对象**——调度器、工具、界面与既有 `tasks.json`
都在用 `task.schedule`，整体迁移的风险远大于收益。采用增量字段：

```js
{
  id, name, prompt, status,
  schedule,                    // 定时任务保留；文件任务可缺省
  trigger: "schedule" | "file", // 缺省 = "schedule"（老任务）
  fileTrigger: {                // trigger === "file" 时必填
    dir: ".",                   // 相对 task.cwd
    events: ["create", "modify"], // 子集；delete 可选
    extensions: [".docx"],      // 空数组 = 所有非忽略文件
    debounceMs: 2000,           // 500–60000
    cooldownMs: 60000,          // 0–86400000
    maxRunsPerHour: 6           // 1–60
  },
  watch,                        // 既有值守规矩，原样复用
  runs: [...]
}
```

- `parseTask`：`trigger` 缺省按 `schedule`；`trigger === "file"` 时校验
  `fileTrigger`，`schedule` 可选（不参与调度）
- 调度器：文件任务 `nextRunAt = null`，只由事件或手动运行驱动
- 工具 `automation_create` 增加可选参数；不传时行为与今天一致

## 匹配策略（`file-trigger-policy.js`）

纯函数，状态显式传入，便于单测：

```js
matchEvent({ task, event, now, state }) -> {
  action: "run" | "defer" | "drop",
  reason?, files?, nextState
}
```

顺序：

1. 任务启用、`trigger === "file"`、平台支持（win32/darwin）
2. 路径 boundary：realpath 后必须在 `task.cwd` 内；符号链接直接 drop
3. 事件类型在 `events` 内
4. 扩展名命中（空数组 = 全放行）
5. 忽略规则：目录 `.git/node_modules/.zerowork/out/release/artifacts`；
   文件名 `~$*`、`*.tmp`、`*.swp`、`.` 开头
6. 去抖：同一批事件在 `debounceMs` 内合并，`files` 去重、上限 50
7. 运行中：`defer`，合并成一次待跑（不排队 N 次）
8. 冷却期 / 每小时上限：`drop`，带 `reason`（写运行记录，不静默）
9. 否则 `run`

状态：`{ lastRunAt, runStartedAt, pendingFiles, windowStart, windowCount }`；
持久化到运行记录即可，不需要单独状态文件（daemon 重启后从 runs 恢复冷却）。

## 监视服务（`file-watcher.js`）

- `fs.watch(dir, { recursive: true, persistent: false })`
- Windows/macOS 支持；其他平台保存时拒绝并给出原因
- 任务启用 → 装载；停用/删除/改目录 → 卸载；daemon 启动 → 恢复
- watcher `error` / 目录被删 → 任务状态 `watch-unavailable` + 原因；
  不静默重试风暴（最多按既有重试策略）
- 事件只带路径与时间，不读内容；交给策略层
- 触发时调用现有 `AutomationScheduler.runNow` 的同一串行队列路径，
  并附 `triggerContext: { type:"file", files:[...] }`

## 运行上下文

会话提示词前追加一段自包含说明：

```
[文件变化触发] 以下文件在监视目录中发生变化：
- reports/2026-Q4.docx（修改）
...
任务指令：<原 prompt>
```

文件列表上限 50；超出时写「另有 N 个文件未列出」，不静默截断。

## 界面

- 触发方式二选一；文件表单只显示相关字段
- 目录选择限制在任务 cwd；扩展名用逗号分隔的输入 + 常见格式快捷 chip
- 保存前「预览匹配」调 IPC 列出当前会触发的文件（上限 20）
- 卡片：触发方式、目录、监视状态、最近触发文件数
- 运行记录：`定时 / 手动 / 文件变化` + 文件列表

## 风险

| 风险 | 处置 |
| --- | --- |
| Agent 写文件触发自己 | 运行中合并为一次待跑 + 冷却 + 每小时上限 + 硬上限 |
| 事件风暴 | 去抖、文件去重、上限 50、超出计数 |
| 目录被删 / 权限 | 任务标记不可用 + 原因，不静默 |
| 路径越界/符号链接 | realpath + lstat，保存与运行双重校验 |
| 平台差异 | 保存时检查平台；非 win/mac 明确拒绝 |
| 运行记录膨胀 | 沿用最多 50 条 runs，文件列表有上限 |
