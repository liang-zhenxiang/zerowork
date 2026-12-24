# PRD · 模板模型、占位符与数据源纯逻辑

子任务：`.trellis/tasks/12-24-template-studio-core/`　父任务：`12-24-template-studio`

## 需求

- 模板元数据：`name`、`description`、`fields`（key / label / required / default / placeholder）、
  `outputPattern`；缺省值与长度上限；字段须与模板里出现的占位符对齐（多出的元数据给警告不致命）
- 占位符扫描与校验：`{{key}}`（允许两侧空白），key 为 ASCII 标识符（首字符非数字，最长 24），
  模板最多 40 个字段；非法占位符给出可诊断原因；保留字 `_index` / `_template` 供输出文件名使用
- 值校验：必填非空（去首尾空白后），默认值回填，单值最长 4000 字符；返回规整后的值表
- 文本模板渲染：`.md` / `.markdown` / `.txt` 单趟替换，替换进去的值里自带 `{{...}}` 不二次展开；
  输出可选的占位符残留检查（未声明占位符在扫描阶段已拒绝）
- CSV 解析：UTF-8 / 带 BOM、CRLF/LF、RFC 4180 引号转义与引号内换行；空行跳过；表头即字段名；
  缺列指出字段名；多余列忽略；数据行最多 100 行、文件大小上限 2 MiB；逐行校验必填与长度，
  任一行失败整批拒绝并指明第几行与字段
- 输出文件名：按 `outputPattern` 插值（字段 + `{{_index}}` + `{{_template}}`），清理路径分隔符与
  非法字符、控制长度，空结果回落默认名；重名追加 `（2）` 编号；默认手动 `<模板名>`、批量
  `<模板名>-{{_index}}`
- 全部判断用 `{ ok, reason, message }` 返回，reason 闭集；导出 `TEMPLATE_REASONS` 与界面同口径

## 验收

- [x] `tests/unit/doc-template-core.test.mjs` 覆盖上述所有规则与边界
- [x] 不启动 Electron、不读真实工作区、不调模型
- [x] `npm run check:unicode`、`npm run lint:all` 通过

## 入手位置

- 新增 `src/main/daemon/doc-template-core.js`
- 新增 `tests/unit/doc-template-core.test.mjs`
- 参考 `src/main/daemon/playbook-core.js`（占位符与校验口径）、`src/main/daemon/batch-docs-core.js`
  （reason 闭集、唯一命名、文件限制）
