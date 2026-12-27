# PRD · 审阅规则台页面与入口

子任务：`.trellis/tasks/12-27-review-desk-ui/`　Issue：#784

## 需求

- 侧栏常驻「审阅规则台」入口；命令面板「打开审阅规则台」
- 三步工作台（与模板工坊 / 批量文档 / 资料抽取台同一套视觉语言与 token）：
  1. **选文档与规则包**：两列布局（窄窗折单列）：
     - 左：工作区文档清单（`.pdf/.docx/.md/.markdown/.txt`，搜索、类型筛选 全部 / PDF / Word / 文本、
       多选 1–20、大小 / 类型徽标、全选可见 / 清空）
     - 右：审阅规则包——已保存规则包卡片（名称 / 描述 / 规则数与规则芯片 / 使用 / 编辑 / 删除二次
       确认）、内置 2 个示例「套用示例」；新建 / 编辑表单（名称、描述、补充说明、规则表格：
       id / 标题 / 严重级别下拉（高 / 中 / 低）/ 审阅口径 / 删除 + 添加规则），校验错误在对应行
       就地提示；底部摘要（已选 N 份文档 · 规则包名 · M 条规则）与「下一步：确认并运行」
  2. **确认并运行**：所选文档与规则清单回顾、补充说明；「开始审阅（N 份）」按钮、无模型 /
     无效规则包错误可读；开始后进入第 3 步
  3. **审阅与导出**：
     - 顶部进度条 / 状态（运行中可取消并二次确认；完成 / 取消后计数）
     - 文档状态列表（每份状态与失败原因；全部完成且无错误时可折叠展开）
     - 发现区：筛选（全部 / 已采纳 / 已忽略）+ 计数；按文档分组展示发现卡片 —— 严重级别徽章
       （高 / 中 / 低）、规则标题与 id、引文核对状态（已核对 / 待核对）、原文引文引用块、问题说明、
       建议改法、「采纳 / 忽略」切换（`aria-pressed`）；无发现 / 已忽略时的空态说明
     - 导出区：输出目录（默认 `审阅报告`）、「导出审阅报告」按钮、导出结果路径 / 文档数 / 发现数 /
       字节与 toast；错误框可读；导出后仍可修改采纳状态再导出（重名自动编号）
- 界面纯逻辑 `src/renderer/src/rules-review-core.js` 与单测（规则/发现状态文案、规则包草稿校验、
  文件筛选、发现筛选与计数、进度 / 事件归并、导出摘要等）
- `tests/e2e/rules-review.mjs` 最小链路 + 浅 / 深截图，接入 `test:gui:rules-review` 与 `test:gui`
- 样式只用既有设计 token，浅 / 深色成立、窄窗不横向溢出；资深 UI/UX 设计师评审并迭代

## 验收

- [ ] `tests/unit/rules-review-ui-core.test.mjs` 通过
- [ ] `npm run test:gui:rules-review` 真实 Electron 通过并产出浅 / 深截图
- [ ] 关联 GUI 回归（extraction-desk / template-studio / batch-docs / palette / playbook）通过
- [ ] `build && check:renderer-assets`、`check:unicode`、`lint:all` 通过

## 入手位置

- 新增 `src/renderer/src/rules-review-core.js`、`tests/unit/rules-review-ui-core.test.mjs`、`tests/e2e/rules-review.mjs`
- 修改 `src/renderer/src/app.js`、`src/renderer/src/app.css`、`package.json`

## 难度

中偏难
