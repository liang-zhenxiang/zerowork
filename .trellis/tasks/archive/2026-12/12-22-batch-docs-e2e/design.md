# 技术设计 · 批量文档端到端、文档与 CHANGELOG

## E2E 扩展（`tests/e2e/batch-docs.mjs`）

在 #737 最小链路（选文档 → report 运行 → 结果/差异 → 导出 → 截图）上补跨层验收：

1. **rewrite 接受/拒绝**（`.md` / `.txt` 两份）：
   - 运行后两份 `done` 且有差异；
   - 接受其中一份 → 磁盘文件内容变为模型输出、与界面一致；文件历史（`h.CONFIG_DIR/versions` 或
     `window.kami.listVersions/listFileHistory` 视现有桥）留下旧版快照；尝试还原可找回原文；
   - 拒绝另一份 → 磁盘保持原文；
   - 事件/状态更新为 `accepted` / `rejected`。
2. **过期拒写**：运行完成后（未接受前）在 Node 侧改写磁盘上某份文档，点接受 → 该份变 `stale`
   且显示可读原因，磁盘保持被改写后的内容（批量不覆盖）；mock 不重跑。
3. **report 模式导出**：`batchDocsExport` 写出 `批量审阅-YYYYMMDD-HHmm.md`，内容含各文件结果；
   原文件字节不变；再次导出重名带 `（2）`。
4. **来源与入口**：
   - 工作区剧本作为指令来源（选剧本 + 输入项）运行成功，mock 收到剧本提示词与文档原文；
   - 命令面板「打开批量文档」可见可点；
   - 剧本页卡片「批量运行」进入批量文档页并预选该剧本（第 2 步）。
5. **错误与取消**：无模型时开始显示可读错误；运行中取消不再产生新的模型请求（mock 计数不增）
   且状态为已取消；busy / 校验失败可读（至少覆盖一种）。
6. 既有 #737 检查与浅/深截图保留；文件取用临时工作区目录（`h.WORKSPACE_DIR`）。

## 文档

- `docs/USAGE.md` 新增「批量文档工作台」一节（放在「工作区剧本（Playbook）」之后或「会话检索」之前）：
  - 文件范围：工作区 `.docx` / `.md` / `.markdown` / `.txt`，2–30 份，单文件 ≤ 2 MiB，路径不跟随符号链接
  - 两种模式：**改写**（`.md/.txt` 接受时存版本 + 原子写回；`.docx` 生成 `<名>（改写）.docx`
    不覆盖原版）与**审阅报告**（只读，可导出 `批量审阅-YYYYMMDD-HHmm.md`）
  - 两种来源：自定义指令 / 工作区剧本（含输入项）
  - 逐份接受/拒绝与全部接受/拒绝；哈希过期拒绝写回；文件历史可还原；审计只记文件名与字节数
  - 边界表：不改写原 `.docx` 版式；无工具一次性调用不进会话/统计；单文件超时 120s、大文档按
    24k 字截断并明确标注；不绕过权限/沙箱/值守边界
  - 与「跨文件批量修改」（确定性固定替换）、「文档对照台」（两份文档对比）、「工作区剧本」、
    「文件历史」的分工
- 命令面板动作表补「打开批量文档」；剧本页章节补「批量运行」一句。
- `docs/adr/ADR-0013-batch-docs.md`：为什么一次性无工具调用、逐份接受/拒绝（不自动应用）、
  md/txt 覆盖+版本 vs docx 新文件、哈希过期语义、与固定批量替换的边界。
- `CHANGELOG.md` `[Unreleased]` 的「新增」写批量文档工作台（分类固定六类）。

## 验证

```bash
npm run test:gui:batch-docs
npm run build && npm run check:renderer-assets
npm run check:unicode
npm run lint:all
node scripts/check-changelog-sections.mjs
```
