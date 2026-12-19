# 执行清单 · 速令端到端、入口与文档

## 1. 入口

- [x] `paletteActionEntries` 增加「打开速令浮窗」（调用 `quickToggle`）
- [x] `DesktopSection` 展示速令热键状态行（已就绪 / 不可用 + 原因）
- [x] `app.css` 增加 `.desktop-status-row` 样式（沿用桌面行为行布局）

## 2. E2E 扩展

- [x] 执行检查补「请求不带 tools」「不进会话列表」
- [x] 保存检查后补审计记录（有记录且不含正文）
- [x] 新增无模型/失败状态可读文案检查
- [x] 新增命令面板与设置入口检查
- [x] 更新测试文件头覆盖说明

## 3. 文档

- [x] `docs/USAGE.md` 新增「速令浮窗」一节；命令面板动作表补入口
- [x] `docs/adr/ADR-0011-quick-command.md`
- [x] `CHANGELOG.md` `[Unreleased]` 新增条目

## 4. 验证

```bash
npm run test:gui:quick-command
npm run test:gui:palette
npm run test:gui:tray
npm run build && npm run check:renderer-assets
npm run check:unicode
npm run lint:all
```

## 回滚点

入口与文档为增量改动；revert 后不影响热键唤起、界面与 daemon 行为。
