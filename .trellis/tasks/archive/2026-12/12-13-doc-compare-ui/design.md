# 技术设计 · 对照台界面

## 路由与入口

- 新视图 `view === "doc-compare"`，状态 `docCompareSeed = { left?, right? }`
- 入口一：命令面板动作「打开文档对照」
- 入口二：文件历史详情操作区「和当前文件对照」→ seed 左 = 选中版本快照，右 = 当前文件
- 不占侧栏主位（与模型对比同口径：按需打开的一屏）

## 渲染层数据模型

```js
source = { kind:"file", path, name }
       | { kind:"version", key, versionId, name, at }
```

来源选择器两个 tab：

1. **工作区文件**：`listCompareFiles()` 返回 `{ files:[{path,name,dir,size,mtime}], truncated }`
2. **版本历史**：`listFileHistory()` → 文件列表 → 选中文件后 `readFileHistory({key})` 取 versions

选择器只负责选；「开始对照」调用 `compareDocuments({ left, right })`，
daemon 用**当前 bucket 的 cwd** 作为文件边界，不信任渲染层传入的 cwd。

## 组件结构

```
DocCompareView
├─ CompareHeader（返回 / 交换 / 开始对照）
├─ SourcePicker ×2（Popover：工作区文件 / 版本历史）
├─ CompareToolbar（统计、上一处/下一处、同步滚动开关）
├─ CompareBanner（identical / truncated / 错误）
└─ CompareRows（虚拟化不做；>400 行先折叠相同段）
```

## 纯函数模块 `doc-compare-core.js`

- `sourceLabel(source)` / `sourceKey(source)`
- `filterFiles(files, keyword)`（大小写不敏感子串，path 也参与）
- `changeRows(rows)` / `nextChangeIndex(rows, current, delta)`
- `statsText(stats)` → `+N −M ~K`
- `collapseEqualRuns(rows, { keep })` → `[{type:"rows"|"collapsed", rows, hidden}]`
- `compareFailureText(reason, message)`（闭集 → 中文可诊断文案）

单测直接 import。

## 视觉与交互

- 双栏用 CSS grid；每行左右两格，行高取两格最大；行号弱化
- `change` 行左/右分别用浅色底 + `del/ins` 内联标记；**颜色全部走现有 token**（`--danger` / `--ok` 的 mix 或既有 diff token）
- 同步滚动：按 `scrollTop / (scrollHeight - clientHeight)` 同步；开关关闭时各自独立
- 变更导航：↑/↓ 按钮 + `Alt+↑/↓`；跳到行时滚入视口并加一次短暂高亮
- 窄窗口（<900px）上下堆叠；工具栏横向可滚
- 键盘：来源选择器、tab、列表项、导航按钮全部可 Tab/Enter；焦点环用现有样式

## IPC

`src/shared/ipc.js`：

```js
docCompare: "doc-compare:compare",
docCompareListFiles: "doc-compare:list-files",
```

daemon handler（`session-files.js`）：

```js
[INVOKE.docCompareListFiles]: async () => listComparableFiles(currentBucket.cwd),
[INVOKE.docCompare]: async ([input]) =>
  compareDocuments({ left: input.left, right: input.right, workspaceDir: currentBucket.cwd }),
```

## 新 daemon 模块 `doc-compare-sources.js`

`listComparableFiles(workspaceDir, { maxFiles=200, maxDepth=4 })`：

- 递归列 `.docx/.md/.markdown/.txt`；不跟随符号链接
- 跳过 `.git`、`node_modules`、`out`、`release`、`artifacts`、`.zerowork`
- 返回相对路径；按 mtime 降序；超上限 `truncated:true`
- 不读文件内容，只 stat；失败目录跳过并计数

## 风险

| 风险 | 处置 |
| --- | --- |
| 大结果卡界面 | 相同段折叠 + 变更导航；不做逐行虚拟化（先测实际规模） |
| 两栏高度不齐导致错位 | 以「行」为单位渲染，左右同属一个 grid row |
| 深色下 diff 色不可读 | 只复用 token + 截图验证，不新增硬编码色 |
| 工作区文件列表过大 | 200 条上限 + `truncated` 文案 |
| 入口改动碰坏文件历史 | 只加一个 mini-btn 与回调，不改既有选中/还原逻辑 |
