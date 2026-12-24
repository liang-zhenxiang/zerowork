# 设计 · 模板核心纯逻辑

## 模块边界

`src/main/daemon/doc-template-core.js` 只做纯函数：不 import Electron、不读盘、不写盘。
docx 的 XML 提取与渲染不在核心：核心只接收从模板里扫出的占位符 key 列表或文本。

## 数据形态

- `normalizeTemplateMeta(input)` → `{ ok:true, meta } | fail(reason, message)`
  - `meta = { name, description, fields:[{key,label,required,default,placeholder}], outputPattern }`
  - `required` 缺省 `true`；`label` 缺省 key；`default`/`placeholder` 缺省空串；`outputPattern` 缺省空串
- `scanPlaceholders(text)` → `{ ok:true, keys:[...] } | fail("invalid-placeholder", message)`
  - 正则 `\{\{([^{}]*)\}\}`；key 按首见顺序去重；空白两侧剥离；非法 key 报出原文片段
  - 禁止 `_index` / `_template` 作为模板字段；扫描输出文件名模式时允许这两个内置键
- `resolveTemplateFields({ placeholderKeys, metaFields })` → `{ ok:true, fields, warnings }`
  - 以占位符顺序为准；合并元数据里的 label/required/default/placeholder；元数据里多出的字段
    进 `warnings`（不致命），占位符缺失的字段缺省 required=true
- `parseCsv(text, limits)` → `{ ok:true, headers, rows } | fail("csv-*", message)`
  - 手写状态机（不用第三方 CSV 依赖）；引号内 `""` 表示一个 `"`；引号内可含换行
- `mapCsvRows({ csvText, fields, maxRows })` → `{ ok:true, rows:[{ rowNumber, values }] }`
  - 表头去首尾空白；缺字段列 → `csv-missing-column` 指出字段；多余列忽略；全空行跳过；
    逐行调用 `validateTemplateValues`，失败消息带上 `第 N 行` 与字段标签
- `validateTemplateValues(fields, rawValues)` → `{ ok:true, values } | fail(reason, message)`
  - 按字段顺序：提供值 trim 后非空用之 → 否则 default → 否则 required 拒绝；超过 4000 字拒绝
  - 返回值保留原始非首尾空白的内部换行（只 trim 两端）
- `renderTextTemplate(templateText, values)` → `{ ok:true, text }`
  - 单趟正则替换；`values` 没有的 key 视为空串（调用方已校验）；不递归展开
- `validateOutputPattern(pattern, fieldKeys)` → `{ ok:true, keys } | fail("invalid-pattern", ...)`
  - 模式里的占位符必须合法且引用的字段存在于模板；路径分隔符 / 换行 / NUL 直接拒绝
- `buildOutputFileName({ pattern, templateName, ext, values, index, batch, taken })` → 文件名
  - 插值字段与内置键：`_index`（1 起）、`_template`；空模式时手动用 `<模板名>`、批量
    （`batch:true`）用 `<模板名>-<序号>`
  - 清理 `/ \ : * ? " < > |` 与控制字符、合并空白、去首尾点与空格、避开 Windows 保留名、
    最长 100 字符（超长截断且保留扩展名）；空结果回落 `文档`
  - `taken` 为已存在/已占用文件名集合（Set / 数组 / 判定函数均可，大小写不敏感），重名追加
    `（2）`、`（3）`…；自动补全模板扩展名、不重复追加
- 常量：`TEMPLATE_MAX_FIELDS=40`、`TEMPLATE_MAX_KEY_LENGTH=24`、`TEMPLATE_MAX_VALUE_CHARS=4000`、
  `TEMPLATE_MAX_ROWS=100`、`TEMPLATE_MAX_NAME=60`、`TEMPLATE_MAX_DESCRIPTION=200`、
  `TEMPLATE_MAX_FILE_BYTES=5 MiB`、`TEMPLATE_MAX_CSV_BYTES=2 MiB`
- `TEMPLATE_REASONS` 闭集：`invalid-meta` / `invalid-field` / `duplicate-field` /
  `invalid-placeholder` / `invalid-pattern` / `missing-value` / `value-too-long` /
  `csv-empty` / `csv-too-large` / `csv-rows-limit` / `csv-unterminated-quote` /
  `csv-missing-column` / `csv-empty-header` / `csv-duplicate-header` / `row-invalid`

## 不变量

1. 单趟替换：值里的 `{{x}}` 不会再被展开（与剧本同语义，避免输入拼接出额外字段）。
2. 先校验后写盘：CSV 任一行失败时整批不开始渲染，错误带行号与字段。
3. 生成文件名永远不含路径分隔符与相对路径片段；重名不覆盖。
