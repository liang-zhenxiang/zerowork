# 技术设计 · Playbook 模型、存储与示例

## 文件格式

位置：`<工作区>/.zerowork/playbooks/<id>.md`（`id` 为文件名去 `.md`）。

```markdown
---
name: "周报汇总"
description: "把本周的若干条工作记录整理成一份周报"
quick: false
inputs:
  - key: "source"
    label: "本周记录"
    placeholder: "粘贴或概述本周完成的工作"
    required: true
---
正文步骤，支持 {{source}} 变量占位。
```

- `id`：`.` 与路径分隔符一律禁止；允许 Unicode 字母/数字与 `-`，长度 ≤ 64。
  新建时由 `name` 派生（空白与标点折叠为 `-`，中文保留；重名追加 `-2`、`-3`…）。
- `name`：非空，≤ 60 字。
- `description`：≤ 200 字，可空字符串。
- `quick`：布尔，默认 false。
- `inputs`：最多 12 项，每项对象：
  - `key`：`[A-Za-z_][A-Za-z0-9_]*`，同名去重校验；≤ 24 字符。
  - `label`：非空，≤ 40 字。
  - `placeholder`：可选字符串，≤ 120 字。
  - `required`：布尔，缺省 true。
  - `default`：可选字符串，≤ 4000 字。
- 正文：非空，≤ 20000 字符。
- `quick: true` 时不允许存在必填输入（无 `required === true` 的项）——否则拒绝并说明。

## 纯逻辑 `playbook-core.js`

- 常量：`PLAYBOOK_INPUT_MAX`、`PLAYBOOK_BODY_MAX_CHARS`、`PLAYBOOK_NAME_MAX`、
  `PLAYBOOK_DESCRIPTION_MAX`、限长常量、`PLAYBOOK_ID_RE`、`PLAYBOOK_INPUT_KEY_RE`。
- `parsePlaybook(raw, label?)` → `{ playbook }` 或 throw / 返回诊断？
  统一用 `{ ok:true, playbook } | { ok:false, reason, message }` 便于列表逐文件诊断；
  fail 原因：`invalid-frontmatter`、`missing-name`、`invalid-inputs`、`invalid-key`、
  `duplicate-key`、`unknown-placeholder`、`body-empty`、`body-too-long`、`too-long`、
  `quick-with-required-inputs` 等（具体常量集中在 `PLAYBOOK_REASONS`）。
- `serializePlaybook(playbook)` → frontmatter + 正文的规范文本（字符串用 JSON 双引号写法，
  保证 `parseFrontmatter` 可往返）。
- `derivePlaybookId(name, existingIds = [])` → 合法且不冲突的 id。
- `interpolatePlaybook(body, values)`：单趟替换 `{{key}}`（不递归替换输入值里的 `{{`）；
  返回 `{ ok, text }` 或错误。
- `validatePlaybookInputs(playbook, values)` → `{ ok:true, values: { key: trimmedValue } } |
  { ok:false, reason, message }`；必填缺失、无默认值空值、单值超长、未知 key（多余输入
  忽略还是拒绝？选择：忽略未声明的 key，不报错，避免表单残留字段阻塞）。
- `composePlaybookPrompt(playbook, values)` → 完整提示词（剧本名、描述、已填输入、
  插值后的步骤正文；输入值里不再次插值）。返回 `{ ok:true, prompt } | { ok:false,... }`。
- 所有中文错误文案可诊断（说明哪个字段/哪个占位符）。

## 存储 `playbooks.js`

- `playbooksDir(cwd)`、`samplePlaybooks()`（3 个内置示例：周报汇总、会议纪要整理、合同要点审阅；
  返回深拷贝，不自动写盘）。
- `listPlaybooks({ cwd })` → `{ ok:true, playbooks, skipped }`；
  `playbooks` 每项 `{ id, name, description, inputs, quick, body, updatedAt }`。
  目录不存在 → `playbooks: []`；解析失败文件进入 `skipped: [{ file, message }]` 不拖垮列表。
- `readPlaybook({ cwd, id })`、`savePlaybook({ cwd, id?, ...fields })`、`deletePlaybook({ cwd, id })`
  → `{ ok:true, ... } | { ok:false, reason, message }`，不 throw。
- 路径边界：
  - `cwd` 必须是非空目录；
  - `.zerowork`、`playbooks` 目录、目标文件在读写前做 realpath 检查，不在工作区内一律拒绝
    （`outside-workspace`），与 `hooks.js` 的符号链接防线同口径；
  - 目标文件若本身是符号链接拒绝；
  - 保存：`mkdirSync(..., { recursive: true })` → 同目录临时文件 + `renameSync`，失败清理临时文件；
  - 读取文件大小上限（如 64 KiB）防异常大文件。
- `samples` 的 `id`/`name` 与 `savePlaybook` 的参数可直接对接（从示例创建走 UI 调 save）。

## 测试

- `tests/unit/playbook-core.test.mjs`：解析合法/各类非法、往返序列化、插值（单趟、不递归、
  未知占位符、空值）、输入校验（必填/默认/超长/多余 key）、compose 输出、id 派生与重名、
  quick 校验。
- `tests/unit/playbooks.test.mjs`：临时目录列表/读/写/删、目录不存在、解析失败 skipped、
  越界路径、符号链接逃逸、原子写失败清理、示例完整性。
- 不启动 Electron、不调用真实模型。

## 回滚点

新增模块与单测，无既有代码路径改动；revert 后不影响现有功能。
