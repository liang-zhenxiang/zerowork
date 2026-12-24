# 设计 · 模板存储、docx 渲染与生成

## 目录与模型

- 模板根：`<workspace>/.zerowork/templates/`，不在工作区外创建任何目录。
- 模板 id：文件名 stem，规则与剧本一致（Unicode 字母/数字/连字符/下划线，1–64）；正文文件
  `<id>.<ext>`，元数据 `<id>.meta.json`。
- 列表返回：`{ ok:true, templates:[{ id, fileName, ext, name, description, fields, outputPattern,
  size, mtime, warnings? }], unloaded:[{ fileName, reason, message }], warnings:[] }`。
- 占位符提取：
  - 文本模板直接 `scanPlaceholders(text)`（核心）；
  - docx 模板用 JSZip 读取 `word/document.xml` 与 `word/header*.xml` / `word/footer*.xml`，按
    `<w:p>` 聚合 `<w:t>` 文本后 `scanPlaceholders`（JS 只做只读提取，不依赖 Python 运行时）。
- 预览：docx 用提取出的段落文本按字段替换（`renderTextTemplate`），界面注明「文本预览，
  最终版式以生成后的文档为准」；不写工作区。

## docx 渲染引擎 `render_template.py`

- 位置：`resources/docx-engine/`（与 patch_docx.py 同目录，已有项目提交历史；不改第三方内容）。
- CLI：`python3 render_template.py --in template.docx --out-dir stage/ --values values.json
  --names names.json`（或 stdin JSON），stdout 单行 JSON。
  - `values.json`: `[{"index":1,"values":{"key":"value"}}]`
  - `names.json`: `["输出1.docx","输出2.docx"]`
- 语义：
  - 对每个 XML 部件（document + header/footer）按段落聚合文本；定位每个 `{{key}}` 出现，
    支持跨同格式相邻 run 合并（与 patch_docx.py v2 同规则）；跨不同格式 run / 夹制表符换行
    拒绝该批并报字段名；未知占位符直接拒绝。
  - 值先 XML 转义；`\n` 产出 `<w:br/>`（保持段落与 run 格式）；替换是单趟的（值内不再解析
    占位符）。
  - 每个输出先写到 stage 目录；全部成功后按 names 写入目标临时文件并原子替换（目标不存在才
    写入；引擎本身只写到 stage，最终提交由 Node 侧做，避免引擎接触工作区最终路径）。
  - 写后自检：zip 可读、XML 合法、目标文本含替换值、其余条目 sha256 不变。
- Node 封装 `docx-template.js`：拼参数、解析单行 JSON、错误码映射为 `{ ok:false, code,
  message }`（继承 `docx-patch.js` 风格，可部分复用 helper）。
- 运行时：走 `ensurePythonRuntime` / `defaultPythonRuntimeOptions`；未就绪返回
  `runtime-not-ready`，消息给出设置指引入口（与批量文档 docx 接受同款）。

## 生成流程（全部先校验后提交）

1. 读取模板与元数据，得到字段与最终值（manual：单行；csv：核心 `mapCsvRows` 校验所有行）。
2. 解析输出目录：工作区内相对路径（默认 `生成`），逐层 lstat 拒绝符号链接；不存在则记待创建。
3. 计算每行输出文件名（`buildOutputFileName`，含已存在/已占用的唯一化），校验不越界。
4. 渲染到系统临时目录下的 staging 目录：
   - 文本模板：Node 用核心 `renderTextTemplate` 写出 UTF-8 文件；
   - docx 模板：一次调用引擎渲染全部行到 staging。
5. staging 全部成功 → 创建输出目录（如不存在）→ 逐个以排他方式写入最终名；任一写入失败则删除
   本次已写出的新文件并返回失败（不覆盖任何已有文件）。
6. 写审计：`模板生成：<模板名> → <输出目录>/，N 份，共 X 字节`；事件日志同口径，不含字段值。
- 返回：`{ ok:true, templateId, outputDir, files:[{ name, relPath, bytes }], count, totalBytes,
  durationMs }`；失败 `{ ok:false, reason, message }`。

## 保存与版本

- 新建文本模板：`templatesSave({ workspaceDir, id?, name, description, ext, body, meta })`；
  id 由界面/核心派生并去重（唯一化）；写 body + sidecar（原子写，`wx`）。
- 编辑已有模板：先 `recordVersion({ path, content })`，失败拒绝；再原子写；保留旧版本可还原。
- 导入：`templatesImport({ workspaceDir, sourcePath, name?, description? })`，源必须位于工作区、
  非符号链接、≤5 MiB、扩展名白名单；复制为唯一 id，写 sidecar；不改源文件。
- 删除：`templatesDelete({ workspaceDir, id })` 删正文与 sidecar；审计；不删任何输出文件。

## IPC 与契约

- `src/shared/ipc.js`: `templatesList`, `templatesRead`, `templatesSave`, `templatesImport`,
  `templatesDelete`, `templatesPreview`, `templatesGenerate`。
- `preload/index.js` 暴露 `window.kami.templates*`；`ipc.test.mjs` 增加通道断言。
- 所有失败统一 `{ ok:false, reason, message }`；reason 闭集在核心/引擎文档中同步。

## 安全与边界

- 不建立模型会话、不调用模型、不执行命令；因此不涉及沙箱，但所有文件写入都在工作区内校验。
- 审计/事件日志不写字段值；公开返回值不含绝对路径（只含工作区相对 `relPath`）。
- 输出默认不覆盖任何已有文件；模板编辑走版本历史；删除模板不影响历史版本与已生成文件。
