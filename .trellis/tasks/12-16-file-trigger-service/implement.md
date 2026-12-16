# 执行清单 · 目录监视服务与运行编排

## 1. 监视服务

- [ ] 新建 `src/main/daemon/file-watcher.js`（FileTriggerService，依赖可注入）
- [ ] fs.watch recursive；事件映射 create/modify/delete；debounce 缓冲
- [ ] 批处理 → matchFileEvent → scheduler.triggerFileTask 一次
- [ ] state 持久化到 task.fileTriggerState；重启恢复；运行中标记清零
- [ ] watcher 错误/目录被删 → watchState unavailable + reason，推 changed

## 2. 调度器与保存

- [ ] dueTasks/recoverTasks 跳过文件任务；execute 不调 nextRunAfter
- [ ] triggerFileTask + 运行记录 trigger + 提示词拼接
- [ ] saveAutomation/toggle/delete 接入 syncTask/removeTask
- [ ] daemon 启动/停止接入 start/stop

## 3. 测试

- [ ] `tests/unit/file-watcher.test.mjs`（假 watcher 驱动）
- [ ] `tests/unit/automation-scheduler.test.mjs` 补文件任务：不进 due、触发上下文、结束不调 nextRunAfter
- [ ] 真实临时目录 fs.watch 冒烟（允许平台跳过）

## 验证

```bash
npx vitest run tests/unit/file-watcher.test.mjs tests/unit/automation-scheduler.test.mjs
npm run check:daemon-graph
npm run check:unicode
npm run lint:all
```

## 回滚点

服务独立；revert 后文件任务不会被装载，老定时任务与手动运行不变。
