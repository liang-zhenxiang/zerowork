# 执行清单 · 对照台界面

## 1. 数据通路

- [ ] `src/shared/ipc.js` 增加两个通道与说明
- [ ] `src/preload/index.js` 增加 `listCompareFiles` / `compareDocuments`
- [ ] 新增 `src/main/daemon/doc-compare-sources.js`（列表 + 上限 + 跳过目录）
- [ ] `session-files.js` 注册两个 handler，cwd 取 `currentBucket.cwd`
- [ ] 单测 `tests/unit/doc-compare-sources.test.mjs`

## 2. 渲染层

- [ ] 新增 `src/renderer/src/doc-compare-core.js` + 单测
- [ ] `app.js` 新增 `DocCompareView`、路由 `doc-compare`、命令面板动作
- [ ] `FileHistoryView` 详情加「和当前文件对照」按钮与 `onCompare` 回调
- [ ] `app.css` 新增对照台样式（只用 token；深浅色）
- [ ] 错误、空态、identical、truncated 文案齐全

## 3. 验证

```bash
npx vitest run tests/unit/doc-compare-core.test.mjs tests/unit/doc-compare-sources.test.mjs
npm run build && npm run check:renderer-assets
npm run test:gui:doc-compare
```

- [ ] GUI 真实启动 app：命令面板打开 → 选两个工作区文件 → 对照 → 统计/导航
- [ ] 文件历史入口：选一版 → 和当前文件对照 → 结果正确
- [ ] 浅色/深色截图各一张
- [ ] 窄窗口（<900px）上下布局可用

## 回滚点

独立新视图与新增按钮；revert 本 PR 即回到无入口状态，引擎与既有页面不受影响。
