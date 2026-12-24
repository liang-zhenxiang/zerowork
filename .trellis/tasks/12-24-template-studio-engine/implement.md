# 执行清单 · 模板存储、docx 渲染与生成 IPC

## 1. docx 模板引擎

- [x] 新增 `resources/docx-engine/render_template.py`：多占位符、多处出现、跨同格式 run、XML 转义、
      换行 → `<w:br/>`、跨格式拒绝、其他条目逐字节保留、写后自检
- [x] 新增 `src/main/daemon/docx-template.js`：Node 封装与错误码映射

## 2. 存储与生成

- [x] 新增 `src/main/daemon/doc-templates.js`：路径边界/符号链接、列表与未加载、字段提取、
      读取/预览、保存/版本、导入、删除
- [x] 新增 `src/main/daemon/template-runner.js`：校验 → staging 渲染 → 排他提交 → 失败清理 → 审计
- [x] 修改 `src/main/daemon/session-files.js` 注册 7 个 handler
- [x] 修改 `src/shared/ipc.js`、`src/preload/index.js` 与 `tests/unit/ipc.test.mjs`

## 3. 测试与验证

- [x] `tests/unit/doc-template-engine.test.mjs`、`tests/unit/doc-template-docx.test.mjs`
- [x] `npm run test -- tests/unit/doc-template-engine.test.mjs tests/unit/doc-template-docx.test.mjs`
- [x] `npm run check:unicode`、`npm run lint:all`、`node scripts/check-daemon-graph.mjs`（若在 lint:all）

## 回滚点

新增模块与 IPC 通道；revert 后渲染层不会调用（UI 单独提交），既有功能不受影响。
