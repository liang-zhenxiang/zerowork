# 技术设计 · 剧本页、运行表单与入口

## 页面与导航

- 新 view `playbooks`（独立页面，`onClose` 返回 `returnView`）；侧栏在「自动化」之后加
  常驻入口「剧本」（图标用既有图标组件，不新增图标库）；`openPlaybooks` 走 `setView("playbooks")`；
  `paletteActionEntries` 增加「打开剧本」动作。
- 侧栏加一行后要跑 `tests/e2e/session-pin.mjs` ⑬（600px 高度可点性）——若挤坏，优先
  调整顺序/紧凑样式，而不是放宽断言。
- 页面结构：
  - 页头：标题「剧本」、说明、`workspaceRoot`（来自 `playbookList` 的 root，长路径中间省略/title 全文）、
    「新建剧本」「示例」按钮、搜索框。
  - 空态（无工作区）：说明「先选择一个工作空间」；无剧本：卡片引导「从示例开始」与「新建剧本」。
  - 画廊：卡片网格（响应式，窄屏单列），每张显示名称、描述、输入项数量、`速令`徽标（quick）、
    更新时间、按钮「运行 / 编辑 / 删除」；删除二次确认（inline 或既有 modal 模式）。
  - 解析失败文件（`skipped`）：页面顶部一条可折叠提示「有 N 个剧本文件未加载」并列出文件名与原因。
  - 纯逻辑：`src/renderer/src/playbook-core.js`（slug/输入校验/表单草稿 ↔ 提交字段转换/搜索过滤/
    摘要格式化），单测 `tests/unit/playbook-ui-core.test.mjs`。
- 编辑表单（页内抽屉/弹层，或与既有 modal 样式一致）：
  - 字段：name、description、quick 开关（旁注「仅无必填输入可用」）、inputs 动态列表
    （key / label / placeholder / required / default，上下移/删除/新增）、body Markdown textarea。
  - 客户端校验（必填、key 规则、重复 key、quick+必填冲突）与 daemon 返回错误都就地显示，不丢草稿。
  - 保存调 `window.kami.playbookSave({ id?, name, description, quick, inputs, body })`；
    成功刷新列表并关闭表单。删除调 `playbookDelete({ id })`。
- 运行表单：
  - 点击「运行」打开（或页内弹层）：显示剧本名/描述，为每个 input 渲染输入（必填 *、default 回填、
    placeholder）；**预览**按钮调 `playbookCompose({ id, inputs })` 显示组装后的提示词（只读 pre）；
    点「运行」调 `playbookRun({ id, inputs })`，成功后 `resyncSnapshot()` + `setView("chat")`；
    失败显示可读文案（含 no-model / no-workspace / 校验错误）。
  - 无输入项的剧本：可直接运行（仍可预览）。
- 示例：`playbookSamples()` 得到 3 个示例，点「从示例创建」调 `playbookSave` 写入当前工作区
  （重名自动派生 id，不覆盖），成功后刷新；示例区可展示描述。示例不自动写盘。

## 命令面板

- `App` 里加载当前工作区剧本列表（`playbookList`，失败静默为空；工作区变化时刷新）。
- `paletteEntries` 动态加入 `kind:"action"` 条目：id `playbook:<id>`，标题 `运行剧本 · <name>`，
  subtitle 描述/输入项提示，keywords 含 name / 剧本 / playbook；run 打开运行表单（无输入项时直接运行）。
- 要保证 `paletteActionEntries` 允许动态扩展（可传 `playbooks` + `onRunPlaybook` 回调进 ctx）。

## 自动化表单

- `AutomationsView` / `AutomationForm`：
  - 加载当前工作区剧本列表（按表单 cwd 或当前工作区；切换 cwd 后刷新）并传给表单。
  - 表单加「内容来源」二选一：「手写提示词」/「运行剧本」。
    - 选剧本：下拉选当前工作区剧本；按剧本 inputs 渲染输入（default 回填、必填校验）；
      prompt 变为可选「补充说明」（label 说明会追加在剧本后）。
    - 切回手写：prompt 恢复必填。
  - `draftFromTask` 读取 `task.playbook` 回填（若剧本已不存在，显示 id + 「已不存在」提示，允许切回手写或重选）；
  - `save()` 构造 `playbook: 无 ? null : { id, inputs }`（显式三态：清除要发 `null`），
    未绑定剧本时保留既有 prompt 必填校验；`draftFromTemplate` 默认无绑定。
  - 任务行/详情：绑定了剧本时显示「剧本：<name>」（由列表解析，找不到显示「剧本 <id>（已不存在）」）。
  - 运行记录/摘要若能取到 `run.playbook`，显示所用剧本（可选）。

## 速令浮窗 `quick` 剧本

- daemon `quick-command.js` 增加内部动作 `"playbook"`：`QUICK_ACTION_LABELS.playbook = "剧本"`；
  `buildQuickPrompt` 对 `action:"playbook"` 要求非空 `instruction`（剧本组装后的提示词），模板为
  `${instruction}\n\n待处理文本：\n${text}`；单测补一条。
- `quick-command-core.js`：`QUICK_ACTION_CHOICES` 保持四个可见动作，但就绪判断/动作标签接受
  `"playbook"`（内部动作）；`buildContinuePrompt` 的 action 标签显示「剧本」。
- `QuickCommandView`：挂载/唤起时调 `playbookList`（失败静默为空），筛选 `quick === true` 且无
  `required === true` 输入项的剧本；有则显示一行「剧本」入口（小按钮/下拉列出剧本名）。
  选中后：记录 `selectedPlaybook`，动作切到 `"playbook"`；执行时调 `playbookCompose({ id, inputs: {} })`
  取得 prompt，再 `quickRun({ text, action: "playbook", instruction: prompt })`；失败显示可读错误。
  保存速记 / 在对话里继续的 action 用 `"playbook"`；切换回普通动作或新唤起时清空 selectedPlaybook。
- 若没有可用 quick 剧本则不渲染该入口（不占位）。

## 样式与测试

- `app.css` 新增 `.playbook-*` 段，只用现有 token，浅/深色成立；窄窗口不横向溢出。
- `tests/e2e/playbook.mjs` 最小真实 Electron 链路：打开剧本页、从示例创建、编辑保存、运行带输入剧本
  进入会话、命令面板入口、自动化表单绑定 / 速令剧本 chip（若实现）、浅/深截图。
- 资深 UI/UX 设计师 subagent 评审截图后迭代，记录落地/取舍。
- 单测：`playbook-ui-core.test.mjs`；`quick-command-core.test.mjs` 补 playbook 动作。
