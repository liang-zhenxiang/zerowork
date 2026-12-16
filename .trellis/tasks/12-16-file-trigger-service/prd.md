# PRD · 目录监视服务与运行编排

子任务：`.trellis/tasks/12-16-file-trigger-service/`　父任务：`12-16-file-trigger`　Issue：#688

## 需求

- 新增 `file-watcher.js`：按任务装载/卸载 `fs.watch(recursive)`，只在 win32/darwin 可用
- daemon 启动恢复所有启用的文件任务；停用/删除/改目录时卸载
- 事件交给策略层；触发时走现有串行队列，附 `triggerContext {type:"file", files}` 
- 同一任务同时最多一个 run；运行中的事件合并成一次待跑
- 冷却/上限/自触发抑制写运行记录或审计，带原因
- watcher 错误、目录被删、平台不支持 → 任务状态 `watch-unavailable` + 原因
- 保存参数校验：dir 在 task.cwd 内、realpath、符号链接拒绝

## 验收

- [ ] 启用→写匹配文件→运行一次；不匹配不触发
- [ ] 运行中多次写入只产生一次待跑；冷却期不重复
- [ ] 停用卸载、重启恢复；目录被删状态可见
- [ ] 运行记录区分定时/手动/文件，含文件列表（上限 50）
- [ ] 注入假 watcher 的单测 + 真实临时目录 fs.watch 冒烟

## 入手位置

`src/main/daemon/file-watcher.js`、`session-files.js` 的调度器与 automation handlers、
`shared/ipc.js` / `preload`（如需新字段）、`tests/unit/file-watcher.test.mjs`。
