# PRD · 模板工坊页面与入口

子任务：`.trellis/tasks/12-24-template-studio-ui/`　父任务：`12-24-template-studio`

## 需求

- 侧栏常驻「模板工坊」入口（放在「批量文档」附近）；命令面板「打开模板工坊」可达
- 三步工作台（与批量文档同一套节奏与视觉语言）：
  1. **选模板**：工作区模板画廊（类型徽标、名称、描述、字段数、更新时间、警告/未加载提示；
     卡片操作：使用 / 编辑 / 删除二次确认）；「新建文本模板」编辑器（名称、描述、扩展名
     `.md/.txt`、正文、自动识别字段预览、输出文件名模式）；「从工作区导入」文档模板选择列表
     （`.docx/.md/.txt`）；内置 2 个文本示例卡「从示例创建」才写入工作区
  2. **填数据**：模板字段表单（必填标记、默认值、字数提示），切换「CSV / 粘贴表格」：文本域
     贴 CSV 或选工作区 `.csv` 文件，解析后展示表头映射与行数预览，缺列/超限错误就地说明；
     输出目录（默认 `生成`）与文件名模式可改
  3. **预览与生成**：实时/点击预览第一份渲染文本（docx 为文本预览并注明）；行清单显示将生成的
     文件名；生成按钮显示份数；生成中禁用；结果列出每份输出路径与字节数，可继续改数据再生成；
     错误（运行时未就绪、字段缺失、CSV 错误、写盘失败）给可诊断文案与下一步
- 纯逻辑抽到 `src/renderer/src/template-studio-core.js` 并单测（状态/校验/文件名预览/CSV 摘要等）
- 样式只用既有设计 token，浅/深色、窄窗不横向溢出；`tests/e2e/template-studio.mjs` 最小链路 +
  浅/深截图接入 `test:gui:template-studio`；`package.json` 更新 `test:gui`
- 资深 UI/UX 设计师评审截图并迭代

## 验收

- [ ] `tests/unit/template-studio-ui-core.test.mjs` 通过
- [ ] `npm run test:gui:template-studio` 真实 Electron 通过并产出浅/深截图
- [ ] 既有 `playbook` / `palette` / `batch-docs` 等 GUI 回归通过
- [ ] `build && check:renderer-assets`、`check:unicode`、`lint:all` 通过

## 入手位置

- 新增 `src/renderer/src/template-studio-core.js`、`tests/unit/template-studio-ui-core.test.mjs`
- 修改 `src/renderer/src/app.js`、`src/renderer/src/app.css`、`package.json`、
  `scripts/class-collisions-baseline.json`（如复用类名）
- 新增 `tests/e2e/template-studio.mjs`
