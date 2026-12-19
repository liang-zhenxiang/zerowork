# 执行清单 · 速令浮窗壳与全局热键

## 1. 常量与纯逻辑

- [ ] `shared/ipc.js`：`DEFAULT_QUICK_SHORTCUT`、`quickToggle`、`quickShortcutStatus`、`quickClipboardRead`、`PUSH.quickClipboard`
- [ ] 新建 `src/main/quick-window.js`：尺寸、bounds 计算、toggle 决策、热键状态判定
- [ ] `tests/unit/quick-window.test.mjs`

## 2. 主进程接线

- [ ] `src/main/index.js`：懒创建浮窗、加载 `?mode=quick`、热键注册/切换/注销
- [ ] 唤起时读一次剪贴板并推送；blur 隐藏；Esc 由渲染层调 `quickToggle`
- [ ] 注册失败状态 + 事件日志，不炸启动；平台不支持状态
- [ ] `MAIN_HANDLED` 加 `quickToggle` / `quickShortcutStatus` / `quickClipboardRead` 并注册 handler
- [ ] `preload/index.js` 暴露四个方法
- [ ] 退出时注销热键与销毁窗口

## 3. 验证

```bash
npx vitest run tests/unit/quick-window.test.mjs
npm run build && npm run check:renderer-assets
npm run check:unicode
npm run lint:all
```

## 回滚点

仅新增 main 接线与常量；revert 后主窗口与既有 `Shift+Alt+W` 不受影响。
