# PRD：本地资料问答（v0.38.0）

## 背景

成稿工作台只消费「一次任务选中的 1–5 份资料」；用户手上已有的几十份文档仍然只能一份份打开。WorkBuddy 的研究能力来自云端索引；ZeroWork 的差异应是把**工作区本身**变成可问答的知识库：本地分块索引、检索、模型先搜后答，答案的每条引用都能点开看到原文片段。

## 用户流程

1. 侧栏打开「资料问答」，点「建立索引」：扫描工作区资料，显示文件数 / 片段数。
2. 输入问题；当前会话的 Agent 先 `knowledge_search` 检索片段，再 `knowledge_answer` 作答并给出引用。
3. 回答卡显示正文与引用 chip；点 chip，右侧显示来源文件与该片段全文。
4. 资料变化后「重建索引」；旧回答保留当时的引用快照。

## 验收标准

- [ ] 索引覆盖工作区 docx/xlsx/pptx/pdf/md/txt，跳过隐藏目录/node_modules/.git，上限 50 文件 / 单文件 20 MiB / 文本 200k
- [ ] 分块约 800 字、10% 重叠；CJK 二元组 + ASCII 词；BM25 排序；空索引/坏索引可恢复
- [ ] 增量重建：mtime + sha256 未变的文件复用旧 chunks
- [ ] 回答只能引用本次检索到的 chunk；未知 id 拒绝；资料不足明确说「没有」
- [ ] 工作台可建索引、提问、查看回答与引用、点引用看原文；亮/暗/窄宽
- [ ] 单测 + e2e（真实 Electron + mock 模型）+ 截图
- [ ] USAGE / ADR-0009 / CHANGELOG

## 非目标

向量 / embedding、跨工作区索引、网页来源、PDF 页码高亮、索引加密。

## 交付拆分

| Issue | 内容 | 依赖 |
| --- | --- | --- |
| [#640](https://github.com/liang-zhenxiang/zerowork/issues/640) | 索引、分块、检索、增量 | — |
| [#641](https://github.com/liang-zhenxiang/zerowork/issues/641) | `knowledge_search` / `knowledge_answer` | #640 |
| [#642](https://github.com/liang-zhenxiang/zerowork/issues/642) | 资料问答工作台 + IPC | #641 |
| [#643](https://github.com/liang-zhenxiang/zerowork/issues/643) | 端到端、USAGE / ADR-0009 / CHANGELOG | #642 |
