# PRD · 模板存储、docx 渲染与生成 IPC

子任务：`.trellis/tasks/12-24-template-studio-engine/`　父任务：`12-24-template-studio`

## 需求

- 工作区模板目录 `<工作区>/.zerowork/templates/`：模板正文 `.docx` / `.md` / `.markdown` / `.txt`，
  可选同名元数据侧车 `<id>.meta.json`；目录与路径逐层 realpath + lstat 拒绝符号链接与越界
- 模板列表：文件、类型、字段、描述、更新时间；坏占位符/越界/过大/损坏的文件进 `unloaded`
  列表带原因，不拖垮有效模板；坏元数据侧车给 `warnings` 并回退默认元数据
- 模板读取/预览：`templatesRead` 返回正文（文本）或 docx 提取文本与字段；`templatesPreview`
  用给定值渲染出纯文本预览（docx 预览为文本预览，不是版式预览），不写工作区
- 保存/导入/删除：
  - 新建/保存文本模板：写 `<id>.<ext>` + `<id>.meta.json`；编辑已有模板先 `recordVersion`
    留旧版再原子写，存不下则拒绝；重名新建自动编号不覆盖
  - 导入工作区里的 `.docx` / `.md` / `.txt` 为模板：校验边界、非符号链接、大小上限后复制
  - 删除模板：删正文与侧车（二次确认在界面），审计记录；不动生成产物与版本历史
- docx 模板渲染引擎：新增 `resources/docx-engine/render_template.py`（复用 patch_docx.py 的文本
  扫描、run 合并与写后自检思路），一次调用渲染整批：输入模板路径、输出暂存目录、每行输出路径
  与值表；占位符可跨同格式相邻 run、多处出现全部替换；跨不同格式 run 拒绝并指出字段；值做 XML
  转义，换行转为 `<w:br/>`；除目标 XML 部件外其余 zip 条目逐字节保留；输出写后自检
- 批量生成（`templatesGenerate`）：先由核心校验全部行与输出路径，再渲染到暂存目录，全部成功后
  才提交到工作区输出目录（默认 `生成/`，可指定工作区内相对目录）；任一步失败不留半成品、不改
  输出目录；已有同名文件不覆盖（核心唯一命名）；docx 需要托管 Python 运行时，未就绪给可读原因
  与指引，不产出文件
- 审计与事件：保存/导入/删除/生成写审计（只记模板名、份数、字节数，不记字段值）；不调用模型、
  不给模型工具、不执行命令
- IPC 与 preload：新增 `templatesList` / `templatesRead` / `templatesSave` / `templatesImport` /
  `templatesDelete` / `templatesPreview` / `templatesGenerate` 通道，`ipc.test.mjs` 同步

## 验收

- [x] `tests/unit/doc-template-engine.test.mjs` 覆盖存储、边界/符号链接、保存版本、导入删除、
      预览、批量生成先校验后提交、失败无半成品、重名不覆盖、审计不含字段值
- [x] docx 引擎测试：跨同格式 run、多处出现、特殊字符转义、换行、跨格式拒绝、其他条目不变
- [x] IPC 通道测试与 `npm run lint:all`、`check:unicode` 通过

## 入手位置

- 新增 `src/main/daemon/doc-templates.js`、`src/main/daemon/template-runner.js`（或合并，视复用而定）
- 新增 `resources/docx-engine/render_template.py`、`src/main/daemon/docx-template.js`（Node 封装）
- 修改 `src/main/daemon/session-files.js`、`src/shared/ipc.js`、`src/preload/index.js`
- 参考 `src/main/daemon/playbooks.js`、`batch-docs-runner.js`、`batch-docs-core.js`、`docx-patch.js`
