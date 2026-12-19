# PRD · 速令浮窗界面与交互

子任务：`.trellis/tasks/12-19-quick-ui/`　父任务：`12-19-quick-command`　Issue：#708

## 需求

- 按 `?mode=quick` 挂载独立浮窗视图，不渲染侧栏/主界面壳
- 输入区：唤起时带入剪贴板文本、可编辑、字数显示；动作 chips（总结/翻译/改写/自定义）；自定义指令输入
- 结果区：流式输出、复制、存入速记、在对话里继续；执行中可停止
- 键盘：Enter 执行、Shift+Enter 换行、Esc 隐藏；Tab 顺序合理
- 状态：无剪贴板文本、无可用模型、超长输入、失败、保存成功/失败/重名提示
- 「在对话里继续」打开主窗口并带入本次提示词/结果（不丢内容）
- 纯函数 `quick-command-core.js` + 单测；浅/深截图；真实 Electron GUI 测试
- 只用现有 token；UI/UX 设计师评审后迭代

## 验收

- [ ] 浮窗在 560×420 左右窗口内布局完整、不横向溢出；深浅色可读
- [ ] 流式结果实时出现；停止后保留已生成文本
- [ ] 存入速记成功有明确反馈（含文件名）
- [ ] GUI 测试覆盖「唤起→预填→执行→保存」主链路

## 入手位置

`src/renderer/src/app.js`（按 query 分支挂载）、新增 `src/renderer/src/quick-command-core.js`、`app.css`、`tests/e2e/quick-command.mjs`。
