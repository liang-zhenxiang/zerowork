# PRD：batch_edit 工具与批量建议（#588）

## 背景

批量服务只解决「怎么安全地改多个文件」。要让模型能用，还需要工具与修订模式：
生成一条可审的批量建议，而不是直接动 20 个文件。

## 目标

1. 新工具 `batch_edit`：`{ paths, operation }`
   - `operation.type`：`docx-replace` / `xlsx-set-cell` / `pptx-replace`；
   - 修订模式：不写盘，生成一条 `kind:"office-batch"` 建议（files + operation）；
   - 直接写回：哈希守卫（全部文件）→ 批量服务（服务内部逐文件留版本）→ 汇总回执；
   - 失败说明第几个文件与原因，所有文件未修改。
2. `doc-edits.js` 支持 `DOC_EDIT_KIND_OFFICE_BATCH`：build / parse / summarize /
   checkFreshness（任一文件变化即过期）/ 拒绝。
3. 注册进用户会话、run 会话与子代理；`MUTATING` 与 craft 白名单同步。
4. 单测：参数、建议、新鲜度、直接写回与失败。

## 非目标

- 工作台与接受通道（#589）。

## 验收

- [ ] 参数 / 类型 / 数量拒绝可读
- [ ] 修订模式：文件都不变、建议带 files 与 operation
- [ ] 任一文件原文变化 → 建议过期
- [ ] 直接写回：全部成功、失败整批不写
- [ ] `npm test`、`lint:all`、`check:unicode`
