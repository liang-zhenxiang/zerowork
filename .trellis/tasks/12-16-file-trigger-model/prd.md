# PRD · 文件触发器模型与匹配策略

子任务：`.trellis/tasks/12-16-file-trigger-model/`　父任务：`12-16-file-trigger`　Issue：#687

## 需求

- `task.trigger: "schedule" | "file"`，缺省按 schedule（老任务零迁移）
- `task.fileTrigger`：dir / events / extensions / debounceMs / cooldownMs / maxRunsPerHour
- `parseTask` 在 load 阶段校验；非法配置报错并说明原因
- 新增 `file-trigger-policy.js`：`matchEvent` 纯函数，返回 run / defer / drop + reason + files + nextState
- 匹配顺序：平台支持 → 路径边界与符号链接 → 事件类型 → 扩展名 → 忽略规则 → 去抖 → 运行中合并 → 冷却/小时上限
- 忽略：`.git` / `node_modules` / `.zerowork` / `out` / `release` / `artifacts`；`~$*` / `*.tmp` / `*.swp` / 点开头
- 自触发：运行中 defer 并合并成一次待跑；冷却后最多执行一次；每小时上限硬约束

## 验收

- [ ] 老任务（无 trigger）阅读为 schedule，调度行为不变
- [ ] 文件任务的 `nextRunAt` 为空，不参与定时调度
- [ ] 越界目录、符号链接、空扩展名、非法数值在保存与 load 双处拒绝
- [ ] 去抖/冷却/上限/自触发均有单测，且 drop 带可读 reason
- [ ] 无新增依赖

## 入手位置

`src/main/daemon/automation.js`、新增 `file-trigger-policy.js`、
`tests/unit/file-trigger-policy.test.mjs`、`tests/unit/automation.test.mjs`。
