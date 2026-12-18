# 技术设计 · 自动化文件触发界面

## 先修 #694 的三个缺陷

1. **watchDir 被忽略**：保存时 `fileTrigger.dir` 必须用表单的 `watchDir`（相对任务 cwd），
   不能写死 `"."`
2. **编辑回填**：`draftFromTask` 必须识别 `task.trigger === "file"`：
   - `triggerType: "file"`
   - `watchDir: task.fileTrigger.dir`
   - `watchGlob` 由 `extensions` 反向拼成 `*.md,*.docx`（空数组 → `*`）
   - `schedule` 缺失时用安全默认（`daily 09:00`）且不读取 `s.type` 崩溃
3. **模式留空语义**：留空/`*` = 所有非忽略文件，校验不再强制必填

## 补齐 #689 剩余字段

表单新增（文件触发时显示）：
- 去抖（秒，默认 2，范围 0.5–60 → 提交 `debounceMs` 整数）
- 冷却（分钟，默认 1，范围 0–1440 → `cooldownMs`）
- 每小时上限（默认 6，范围 1–60）

前端校验与 daemon 范围一致，错误就地显示在字段下方（不靠后端报错回传）。

## 预览匹配

- 策略层新增纯函数 `previewMatchingFiles({ cwd, fileTrigger, platform, limit=20 })`：
  - 复用 `validateFileTrigger` / `ignoredPath` / 扩展名规则，**不调用 matchFileEvent**
    （预览与冷却/限流无关）
  - 遍历监视目录（不跟随符号链接、跳过忽略目录、深度上限 8），最多返回 20 个
  - 返回 `{ ok:true, files:[相对 cwd 路径], scanned, truncated }` 或 `{ok:false, reason, message}`
- IPC `automationPreviewWatch`：入参 `{ cwd, fileTrigger }`；handler 先
  `validateWorkspacePath(cwd)`，再调纯函数
- 表单按钮「预览匹配」：显示文件列表（最多 20）与「还有更多」提示；错误显示原因

## 卡片与运行记录

- 卡片 meta：文件任务显示「目录监视 · <dir> · <模式>」；`watchState.status === "unavailable"`
  时显示「监视不可用」徽标，展开/悬浮显示原因
- 运行记录：`run.trigger?.type === "file"` 时显示「文件变化」徽标与本次文件列表
  （最多 10 个 + 「另有 N 个」）；`manual` / `schedule` 也应有可读标签（老记录无字段按定时）

## 测试

- `tests/unit/file-trigger-core.test.mjs`：glob 解析（`*.md,*.docx` → extensions）、
  反向拼 glob、数值校验、摘要文案
- `tests/unit/file-trigger-policy.test.mjs`：previewMatchingFiles 匹配/忽略/符号链接/截断
- `tests/e2e/ui-round52-shots.mjs`（或新增轻量 GUI 检查）：新建文件任务填子目录 +
  去抖 → 保存后 IPC 列表里 `fileTrigger.dir` 正确；再次打开编辑能回填；预览匹配可用
- 截图：浅色/深色自动化页（含文件任务卡片与表单）
