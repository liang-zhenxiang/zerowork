# 执行清单 · 文件触发器模型与匹配策略

## 1. 策略模块

- [ ] 新建 `src/main/daemon/file-trigger-policy.js`
- [ ] `validateFileTrigger` / `matchFileEvent` / `completeRun` / 默认值常量
- [ ] 路径边界与符号链接检查（realpath + lstat，缺失删除事件按父目录）
- [ ] 忽略规则、冷却、小时窗口、运行中合并、上限 reason
- [ ] 平台检查（win32/darwin；其余返回 platform-unsupported）

## 2. automation.js schema

- [ ] `parseTask` 支持 `trigger` 缺省 schedule；`trigger === "file"` 校验 fileTrigger
- [ ] 文件任务允许缺省 schedule；非法配置 load 阶段报错
- [ ] 导出常量/校验函数（供工具与界面复用）

## 3. 测试

- [ ] `tests/unit/file-trigger-policy.test.mjs`：匹配/忽略/边界/符号链接/冷却/上限/运行中合并/完成运行
- [ ] `tests/unit/automation.test.mjs`：老任务、文件任务、非法配置
- [ ] 运行 `npx vitest run ...` 与 `npm run check:daemon-graph`

## 回滚点

新增纯模块与可选字段；不接 watcher、不改现有调度，revert 无迁移风险。
