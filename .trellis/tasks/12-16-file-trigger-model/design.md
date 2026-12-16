# 技术设计 · 文件触发器模型与匹配策略

## Schema（兼容优先）

```js
task.trigger = "schedule" | "file"   // 缺省视为 "schedule"
task.fileTrigger = {
  dir: ".",                    // 相对 task.cwd；默认 "."
  events: ["create", "modify"],// 子集，至少一项
  extensions: [".docx"],       // 空数组 = 所有非忽略文件；小写、带点
  debounceMs: 2000,            // 500–60000
  cooldownMs: 60000,           // 0–86400000
  maxRunsPerHour: 6            // 1–60
}
```

- `trigger` 缺省 = `schedule`，老任务零迁移
- `trigger === "file"` 时 `fileTrigger` 必填，`schedule` 可缺省
- `parseTask` 的校验在 **load 阶段**执行（与 watch 规矩同口径）；
  非法配置要报出「第几个任务、哪个字段、为什么」

## 纯函数 API（`file-trigger-policy.js`）

```js
validateFileTrigger({ cwd, fileTrigger }) -> { ok:true, value } | { ok:false, reason, message }
matchFileEvent({ cwd, fileTrigger, event, state, now }) -> {
  action: "run" | "defer" | "drop",
  reason?,            // drop/defer 必带
  files?: [{ path, event }], // 去重后、上限 50
  nextState
}
```

状态（调用方持久化在运行记录/内存，可序列化）：

```js
{
  lastRunAt: 0,
  runStartedAt: 0,      // 运行中 > 0
  pendingFiles: [],     // 运行中合并
  windowStart: 0,
  windowCount: 0
}
```

## 判定顺序（固定）

1. `now` 与 state 形状合法
2. 路径安全：`event.path` 必须是相对路径；`resolve(cwd, dir, path)` 后仍在
   `resolve(cwd)` 内；`lstat`/`realpath` 不跟随符号链接（缺失的删除事件按父目录检查）
3. 事件类型在 `events` 内
4. 扩展名命中（空数组放行）
5. 忽略：目录段 `.git` / `node_modules` / `.zerowork` / `out` / `release` / `artifacts`；
   文件名 `~$*`、`*.tmp`、`*.swp`、`.` 开头
6. 运行中（`runStartedAt > 0`）→ `defer`，把文件并入 `pendingFiles`（去重、上限 50）
7. 冷却：`now - lastRunAt < cooldownMs` → `drop`，reason 带剩余秒数
8. 每小时窗口：`now - windowStart >= 3600000` 重置；`windowCount >= maxRunsPerHour` → `drop`
9. 否则 `run`，`nextState` 更新 lastRunAt/window

**去抖在 service 层**：事件先按 `debounceMs` 合并成一批，再调用策略；
策略层只负责「这一批该不该跑」，一次调用只处理一批，保持纯函数可测。

运行结束由 service 调用 `completeRun(state, { at, files })`：
清 `runStartedAt`，若有 `pendingFiles` 且过了冷却，返回一次「待跑」事件。

## 忽略规则

- 目录段精确匹配（大小写不敏感）
- 文件名：`~$` 前缀（Office 锁文件）、`.tmp` / `.swp` 后缀、点开头
- 不按内容判断大小；不读正文

## 校验

- `dir` 非空字符串，不能是绝对路径或含 `..` 越界；resolve 后仍在 cwd
- `events` 非空、只含 create/modify/delete
- `extensions` 每项以 `.` 开头、只含字母数字、≤ 16 项
- 数值范围：debounce 500–60000；cooldown 0–86400000；maxRunsPerHour 1–60
- 平台：win32/darwin 之外 `validateFileTrigger` 返回 `platform-unsupported`

## 测试

- 匹配：创建/修改/删除、扩展名、忽略目录/锁文件/临时文件
- 安全：`..` 越界、绝对路径、符号链接、缺失父目录
- 状态：运行中 defer 合并、冷却 drop、小时窗口重置、上限 drop
- 完成运行：pending 合并成一次、冷却后放行
- 老任务：无 trigger 按 schedule；文件任务 schedule 可缺省
