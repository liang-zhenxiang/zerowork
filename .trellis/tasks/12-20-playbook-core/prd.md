# PRD · Playbook 模型、存储与示例

子任务：`.trellis/tasks/12-20-playbook-core/`　父任务：`12-20-playbook`　Issue：#718

## 需求

- 剧本存放 `<工作区>/.zerowork/playbooks/*.md`：YAML frontmatter 声明 `name`、`description`、
  `inputs`（`key` / `label` / `placeholder` / `required` / `default`）、`quick`（默认 false）；
  正文是步骤与指令，支持 `{{key}}` 变量占位
- 纯逻辑 `playbook-core.js`：解析、校验、变量插值、组装运行提示词、文件名 slug 派生；
  错误可诊断（缺 name、非法 input key、未知占位符、超长等），不静默丢弃问题
- 存储 `playbooks.js`：列目录、读、保存（临时文件 + rename）、删除；工作区路径边界与
  符号链接防线与 hooks / 文件触发器同口径；列表里解析失败的文件不拖垮整个列表并带出诊断
- 3 个内置示例剧本（周报汇总、会议纪要整理、合同要点审阅）经 IPC 返回，不自动写工作区；
  用户可一键「从示例创建」
- 单测覆盖解析 / 插值 / 校验 / 保存 / 删除 / 越界 / 符号链接 / 示例

## 验收

- [ ] 单测覆盖上述全部分支（含失败路径文案）
- [ ] 不依赖 Electron / 真实文件系统之外的环境（临时目录夹具）
- [ ] `npm run check:unicode` 与 `lint:all` 通过

## 入手位置

- 新增 `src/main/daemon/playbook-core.js`、`src/main/daemon/playbooks.js`
- 参考 `src/main/daemon/hooks.js`（工作区路径与符号链接防线）、`src/main/daemon/experts.js`（frontmatter 解析）
- 新增 `tests/unit/playbook-core.test.mjs`、`tests/unit/playbooks.test.mjs`
