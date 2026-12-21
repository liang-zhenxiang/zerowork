# PRD · Playbook IPC、运行与自动化绑定

子任务：`.trellis/tasks/12-20-playbook-runner/`　父任务：`12-20-playbook`　Issue：#719

## 需求

- IPC：`playbook:list`（当前工作区）、`playbook:save`、`playbook:delete`、`playbook:samples`、
  `playbook:compose`（校验输入并返回组装后的提示词）；失败用 `{ ok:false, reason, message }`
  表达；`shared/ipc.js`、`preload/index.js` 同步接线
- 手动运行：创建当前工作区新任务并自动发送组装后的首条消息；会话写入 `playbook_run`
  自定义条目（只记 id / name 等溯源信息，不重复写输入正文）；走正常工具、权限与值守边界
- 自动化绑定：任务可带 `playbook: { id, inputs }`（可选）；保存时校验剧本存在与必填输入；
  定时 / 文件触发时组装剧本提示词并执行；运行记录带剧本标识
- 运行时剧本被删 / 无效：该次自动化运行失败并在运行记录里写可诊断原因，
  不静默改用空提示词或旧文本
- 保存 / 删除剧本与自动化绑定变化写既有审计或事件日志（不写正文）
- 单测覆盖 IPC 校验、compose、自动化触发组装、缺失剧本失败、不绕过权限

## 验收

- [ ] 与 core 任务的 `playbook-core.js` / `playbooks.js` 共用同一套解析与插值口径，不复制第二份
- [ ] 自动化调度与文件触发两条路径都覆盖（单测或既有策略测试扩展）
- [ ] `npm run check:daemon-graph`、`lint:all`、`check:unicode` 通过

## 入手位置

- `src/main/daemon/session-files.js`（IPC handler、运行入口、自动化保存与触发）
- `src/main/daemon/automation.js`（调度器 / 文件触发器运行时组装）
- `src/shared/ipc.js`、`src/preload/index.js`
- 新增 / 扩展 `tests/unit/playbook-ipc.test.mjs` 等
