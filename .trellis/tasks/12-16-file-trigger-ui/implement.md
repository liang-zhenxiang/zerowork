# 执行清单 · 自动化文件触发界面

## 1. 后端预览

- [ ] `file-trigger-policy.js` 增加 `previewMatchingFiles` + 单测
- [ ] `shared/ipc.js` / `preload` / `session-files.js` 增加 `automationPreviewWatch`
- [ ] handler 校验 cwd（validateWorkspacePath）后再预览

## 2. 修 #694 缺陷

- [ ] `fileTrigger.dir` 使用 watchDir
- [ ] `draftFromTask` 支持文件任务（triggerType / watchDir / watchGlob / 无 schedule 不崩）
- [ ] watchGlob 留空 = 所有文件（校验与文案一致）
- [ ] 文件任务保存不再塞假的 daily 09:00 schedule

## 3. 补齐 #689 字段与展示

- [ ] 表单：去抖 / 冷却 / 每小时上限（默认与范围同 daemon）
- [ ] 「预览匹配」按钮与结果列表
- [ ] 卡片：目录 + 模式 + 监视不可用徽标（watchState）
- [ ] 运行记录：文件变化标签与文件列表（上限 10 + 另有 N 个）
- [ ] 新增 `file-trigger-core.js` 纯函数 + 单测

## 4. 验证

```bash
npx vitest run tests/unit/file-trigger-core.test.mjs tests/unit/file-trigger-policy.test.mjs
npm run build && npm run check:renderer-assets
node tests/e2e/ui-round52-shots.mjs   # 或对应 GUI 检查
npm run lint:all
npm run check:unicode
```

## 回滚点

UI 与预览独立；revert 后回到 #694 的简化表单（但 watchDir 缺陷会回来）。
