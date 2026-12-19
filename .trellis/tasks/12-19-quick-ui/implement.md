# 执行清单 · 速令浮窗界面与交互

## 1. 纯逻辑

- [x] 新建 `src/renderer/src/quick-command-core.js`：动作选项、就绪判断、事件归约、继续提示词、字数/统计
- [x] `tests/unit/quick-command-core.test.mjs`

## 2. 主进程补充

- [x] `INVOKE.quickContinue`（main）：`showWindow()` + `send(PUSH.appLaunch,{kind:"new-task", text})` + 隐藏浮窗
- [x] shared/preload/MAIN_HANDLED 接线

## 3. 浮窗视图

- [x] `app.js` 按 `?mode=quick` 挂载 `QuickCommandView`
- [x] 输入/动作 chips/自定义指令/流式结果/停止/复制/存入速记/在对话里继续
- [x] 热键状态、剪贴板预填与订阅、Esc/Enter/Shift+Enter
- [x] `app.css` `.quick-*` 样式（浅深色、560×420 不溢出）

## 4. 验证

```bash
npx vitest run tests/unit/quick-command-core.test.mjs
npm run build && npm run check:renderer-assets
npm run test:gui:quick-command   # 若在 #709 新建，则先做最小检查
npm run lint:all
npm run check:unicode
```

## 回滚点

按 query 分支挂载；revert 后浮窗壳仍在但显示主界面，主窗口不受影响。
