# PRD：pptx_replace 工具与修订模式（#560）

## 背景

#559 给了受控的 pptx 单页替换引擎。要成为产品路径，还需要工具与修订模式：
模型能调用、用户能在接受前看到「哪一页、替换前后」，并保留回退能力。

## 目标

1. 新工具 `pptx_replace`：`{ path, slide, find, replace }`
   - 工作区内 `.pptx`、普通文件、≤20 MiB；
   - 修订模式：生成 `kind:"pptx"` 建议（页码 / 原文 / 新文），不写盘、不启动运行时；
   - 直接写回：哈希守卫 → 一次二进制版本 → 引擎 → 一条审计（记文件、页码，不记正文）。
2. `doc-edits.js` 支持 `DOC_EDIT_KIND_PPTX`：build / parse / summarize / checkFreshness / apply。
3. `applyDocEdit` IPC 按 kind 路由到 `applyPptxProposal`（运行时检查与 docx/xlsx 同形）。
4. 注册进用户会话、run 会话与子代理；`MUTATING` 与 craft 白名单同步。

## 非目标

- 工作台 UI（#561）。
- 跨 run / 多处替换。

## 验收

- [ ] 参数 / 路径 / 体积拒绝可读
- [ ] 修订模式文件不变、建议带页码与前后文字
- [ ] 直接写回顺序 ensure → 版本 → 引擎；失败不改文件；审计不含正文
- [ ] 接受建议：哈希守卫 → 版本 → 引擎；过期 / 引擎拒绝时建议保留
- [ ] 旧 kind 不回归
- [ ] `npm test`、`lint:all`、`check:unicode`
