# 执行清单 · 对照引擎

## 1. 模块骨架

- [ ] 新建 `src/main/daemon/doc-compare.js`
- [ ] 常量与失败闭集；`compareDocuments` 编排
- [ ] 取文：文本文件、docx（offset 循环）、版本快照临时文件
- [ ] 路径边界：realpath 包含判定 + lstat 符号链接拒绝
- [ ] 段落切分、LCS、内联 diff、统计、截断标记

## 2. 测试

- [ ] 新建 `tests/unit/doc-compare.test.mjs`
- [ ] 文本：中英文、CRLF、空文档、纯增/纯删/整段替换、相同内容
- [ ] docx：用最小 docx 夹具（或注入 extract）覆盖正常与损坏
- [ ] 边界：工作区外、符号链接、缺失、格式不支持、超段落/超预算
- [ ] 版本快照：成功与失败路径都清理临时目录

验证：
```bash
npx vitest run tests/unit/doc-compare.test.mjs
npx eslint src/main/daemon/doc-compare.js tests/unit/doc-compare.test.mjs
```

## 3. 交付

- [ ] 不接入 IPC/界面（下一子任务）
- [ ] 不新增依赖
- [ ] 中文注释与错误文案过 `check:unicode`
- [ ] 提交（实现者不自行 commit；由主会话按小步提交）

## 回滚点

模块独立，删除文件即回滚；无 schema/迁移。
