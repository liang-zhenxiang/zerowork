# 执行清单 · 模板核心纯逻辑

- [x] 新建 `src/main/daemon/doc-template-core.js`：常量、`TEMPLATE_REASONS`、元数据规整、占位符扫描、
      字段合并、值校验、文本渲染、CSV 状态机与行映射、输出文件名
- [x] 新建 `tests/unit/doc-template-core.test.mjs`：合法/非法占位符、保留字、字段合并警告、默认值、
      长度上限、单趟替换、CSV 引号/换行/BOM/缺列/超限、输出命名清理与重名编号
- [x] `npm run test -- tests/unit/doc-template-core.test.mjs`、`npm run check:unicode`、`npm run lint:all`

## 回滚点

只新增独立模块与单测，无调用方；revert 不影响现有功能。
