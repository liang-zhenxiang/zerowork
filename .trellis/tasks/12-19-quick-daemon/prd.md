# PRD · 速令一次性调用与存入速记

子任务：`.trellis/tasks/12-19-quick-daemon/`　父任务：`12-19-quick-command`　Issue：#707

## 需求

- `quickRun`：`{ text, action, instruction? }`，当前模型做一次性回答，**不挂工具**、不进侧栏/统计
- 动作：summarize / translate / rewrite / custom（custom 必填指令）；输入上限 20,000 字符
- 流式经 `PUSH.quickEvent`（专用通道），支持 `quickCancel`
- 无模型/请求失败/超时给出可诊断错误
- `quickSaveNote`：写 `<cwd>/速记/YYYY-MM-DD HHmm <动作>-<标题>.md`，重名 `（2）` 不覆盖；
  内容含动作、时间、原文、结果；写盘前校验工作目录；审计只记文件名/动作/字数，不记正文
- 提示词构造与文件名派生为纯函数；runner 依赖可注入
- 单测：提示词、超限、保存/重名/转义、流式归约、取消、错误映射、审计不含正文

## 验收

- [ ] 调用不注册工具、不写会话文件、不计入统计
- [ ] 流式 delta 拼接结果正确；取消后停止并释放宿主
- [ ] 存入速记文件内容与命名符合契约；重名不覆盖
- [ ] 错误均带原因与下一步

## 入手位置

新增 `src/main/daemon/quick-command.js`、`session-files.js` handlers、`shared/ipc.js`、`preload`、`tests/unit/quick-command.test.mjs`。
