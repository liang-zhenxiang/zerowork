# 技术设计 · 速令浮窗界面与交互

## 入口分支

`app.js` 底部挂载处：`new URLSearchParams(location.search).get("mode") === "quick"` 时渲染
`QuickCommandView`（不渲染 `App`、侧栏、主界面），并跳过启动预热与主界面 splash 处理。
浮窗视图复用全局 `app.css`（新增 `.quick-*` 段，只用现有 token）。

## 状态与事件

- 挂载：`quickShortcutStatus()` → 顶部显示热键状态（不可用时的原因）；`quickClipboardRead()` 预填一次
- 订阅 `onQuickClipboard(({text}) => ...)`：每次唤起由 main 推送；新文本覆盖输入并清空上次结果/错误
- 执行：`quickRun({ text, action, instruction })` → `{ok, runId}`；失败直接显示 message
- 订阅 `onQuickEvent`：按 `runId` 过滤
  - `delta`：追加到结果
  - `done`：用事件 `text` 覆盖（权威值），running=false
  - `error`：显示可诊断错误，保留已生成文本
  - `cancelled`：running=false，保留已生成文本并提示已停止
- 停止：`quickCancel({ runId })`
- 存入速记：`quickSaveNote({ text, result, action })`；成功显示「已存入 速记/<文件名>」，失败显示原因
- 在对话里继续：新 main IPC `quickContinue({ text })` —— 主进程 `showWindow()` + `send(PUSH.appLaunch,{kind:"new-task", text})` + 隐藏浮窗；主界面切到首页并预填（复用既有 appLaunch 通道）
- Esc：`quickToggle()` 隐藏（仅当不在输入法组合态）；执行中 Esc 先停止？——不：Esc 一律隐藏，停止用按钮/`Ctrl+.`

## 交互与视觉

- 顶部：小标题「速令」+ 热键状态（`Shift+Alt+Q` 已就绪 / 不可用原因）
- 输入卡：textarea（自动带入剪贴板、可编辑、字数 `N / 20000`，超限提示）；动作 chips（总结/翻译/改写/自定义）；自定义时出现指令输入
- 结果卡：流式文本、滚动；底部动作：停止（运行中）/ 复制 / 存入速记 / 在对话里继续
- 键盘：Enter 执行（非组合态、非 Shift）、Shift+Enter 换行、Esc 隐藏；Tab 顺序合理
- 状态：空文本禁用执行；无模型/失败/超长/保存失败有明确文案；运行中显示脉冲指示
- 浅色/深色都成立；窗口 560×420 内不横向溢出，内容超出时结果区滚动

## 纯函数 `quick-command-core.js`

- `QUICK_ACTION_CHOICES`（id/label/placeholder）
- `quickReadiness({ text, action, instruction, running })` → `{ ok, reason? }`
- `formatCharCount(n)`、`resultStats(result)`、`noteFileNameFromPath(path)`
- `buildContinuePrompt({ action, text, result })`
- `applyQuickEvent(state, event)`（delta/done/error/cancelled 归约，单测直接钉）
- 单测 `tests/unit/quick-command-core.test.mjs`

## 测试

- 单测：就绪判断、事件归约（done 覆盖 delta、error 保留文本、runId 过滤）、继续提示词
- GUI：`tests/e2e/quick-command.mjs`（#709 扩展）至少验证浮窗视图挂载与主链路；#708 先保证
  `npm run build` + `check:renderer-assets`，并新增最小 GUI 检查（窗口打开、预填、执行、保存）
- 截图：浅色 / 深色
