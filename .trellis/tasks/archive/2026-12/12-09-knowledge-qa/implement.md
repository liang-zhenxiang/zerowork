# 执行清单：本地资料问答（v0.38.0）

> 四个 Issue、四个分支、四个 PR。合并前序 PR 时不删 base 分支，避免依赖 PR 被自动关闭。

## #640 索引与检索

- [ ] 新增 `knowledge-index.js`：扫描、提取、分块、tokenize、BM25、增量、原子存储
- [ ] 单测：分块/分词/排序/增量/坏索引/上限
- [ ] 反向验证：去掉增量复用 → 标记用例变红

## #641 工具

- [ ] `knowledge-search-tool.js`（登记本会话最近检索）
- [ ] `knowledge-answer-tool.js`（引用校验 + 回答存储，最多 50 条）
- [ ] 注册到用户/子代理；craft 白名单；只读登记
- [ ] 单测：未知 chunkId、空引用、无检索记录、成功落盘

## #642 工作台

- [ ] IPC：status / build / answers / read-answer（不跨 IPC 回索引全文）
- [ ] `knowledge-core.js` 纯逻辑 + 单测
- [ ] `KnowledgeView` 三栏 + 侧栏/命令面板入口
- [ ] 提问走当前会话，轮询答案；引用 chip 打开右侧片段
- [ ] 亮/暗/窄宽；UI/UX subagent 评审；e2e 可达性 + 截图

## #643 端到端与文档

- [ ] e2e：夹具建索引 → mock 模型 search/answer → 引用 → 重建新文件可检索
- [ ] USAGE / ADR-0009 / CHANGELOG
- [ ] 全量：`npm test`、`lint:all`、`check:unicode`、`build`、`test:gui:knowledge`

## 回滚

- 索引是新增模块，不影响既有会话与文件；工具只读工作区 + 写配置目录；UI 新增路由。任一 PR 可独立回滚，前序功能不受影响。
