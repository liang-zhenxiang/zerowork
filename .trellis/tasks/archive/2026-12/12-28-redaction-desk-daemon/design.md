# 设计 · 脱敏 daemon 层

## 方案存储（redaction-profiles.js）

- 目录 `<工作区>/.zerowork/redaction-profiles/`；文件名 `<id>.json`；id 校验 / 派生 / 重名编号 / 坏文件
  `unloaded` 与 `review-rulesets.js` 完全同口径；写盘同目录临时文件 + rename 原子写；保存 / 删除写审计只记
  `脱敏方案保存：<id>.json[（更新）]` / `脱敏方案删除：<id>.json`。
- 示例只读返回深拷贝、不自动写盘：
  - `general_privacy`「通用隐私清理」：6 类全开，`description`「邮箱、手机号、身份证、银行卡、IP 与网址全开」
  - `contract_outbound`「合同外发脱敏」：`email/phone/id_card/bank_card`，`description`「隐藏联系方式与账号，保留正文结构」
- 返回的 profile 带 `updatedAt`（mtime）；`customTerms` 不进入审计。

## 文件与文本读取

- 白名单扩展名 `.docx` / `.md` / `.markdown` / `.txt`；列表 / 解析复用 `listComparableFiles` 与
  `resolveReviewFiles` 同款路径边界（1–20 份、≤20 MiB、非空、逐层 lstat 拒绝符号链接、realpath 复核）。
- `.md/.markdown/.txt`：`readFileSync(aggressive, "utf8").replace(/^﻿/, "")`；原样保留换行（`\r\n` 不改写，
  命中基于原始字符串下标）；纯空白文件拒绝（empty-file）。
- `.docx`：`JSZip.loadAsync(buffer)` 读取 `word/document.xml`；解析正文段落 `w:p` 与其中 `<w:t>` 文本节点
  （XML 实体解码 / 重新转义），得到 `{ paragraphs: [{ text, runs: [{ nodeIndex, start, end }] }], text }`。
  - 段落之间用 `\n` 连接；正文超过 `REDACTION_MAX_TEXT_CHARS` 返回单份失败 `too-long`（不静默截断）。
  - 只处理 `word/document.xml` 的正文文本；页眉页脚 / 批注 / 文本框 / 嵌入对象原样保留，文档与界面明确说明。
  - 导出：重新读取并校验源文件 sha256 与扫描时一致；对每个命中按记录下标映射到 run，把 `redact` 命中替换为
    token（跨 run 命中 token 写入首个参与 run，后续 run 移除对应片段），XML 转义后序列化回 `document.xml`；
    其余 zip 条目与 XML 除 `<w:t>` 文本外不改写。无法定位 / 解析自检失败 → 该份失败（不写半成品）。
  - 输出 `zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" })`；保留原包的 `[Content_Types].xml`
    等全部条目（除 `word/document.xml` 内容替换）。
- 扫描时保存每份文件 `sha256`（私有），导出前重算并比对；源文件在扫描后被修改 → 导出失败并提示重新扫描。

## 作业、决策与事件

- 作业 `{ id: "redact-N", workspaceDir(私有), profile, createdAt, status: "running"|"done"|"cancelled",
  files: [...], profiles }`；公开 `job`：
  - `{ id, profile: { name, description, categories, customTermsCount }, createdAt, status, counts, files }`
  - 每份文件公开 `{ index, relPath, name, ext, size, status, hits, error?, truncated? }`
  - 每条命中公开 `{ index, category, label, token, start, end, text, before, after, action }`；
    `before/after` 来自 `buildHitContext`（半径 24、空白折叠）
  - `counts = { total, queued, running, done, failed, cancelled, hits: { total, redacted, kept, byCategory } }`
- `start`：校验方案（core）→ 单 running 限制（`busy`）→ 文件解析 → 建作业 → 后台 `runJob` 顺序处理。
  无模型依赖、不做 model 检查。`runJob` 每份 `await Promise.resolve()` 让出事件循环，取消后剩余标 `cancelled`。
- `setHitAction({ jobId, fileIndex, hitIndex, action })`：仅非 running；`action` 只接受 `redact` / `keep`；返回
  `{ ok:true, job }`；`setAllHits({ jobId, fileIndex?, action })` 批量修改（不传 `fileIndex` 为全局）并 emit
  file/job 事件。
- `export`：仅非 running：`pending`（仍有 queued/running）→ busy；无成功文档 → `nothing-to-export`；逐份重读并校验
  sha256，`applyRedaction` 后渲染输出字节（docx 改写 / 文本 UTF-8）；全部准备成功后再解析输出目录（`脱敏结果` 默认，
  逐段拒绝符号链接 / 越界 / 根 / `..`），按 `buildRedactionFileName` 取名（同批时间戳一致，taken 含目录已有 + 本批
  已命名），`writeFileSync(..., { flag:"wx" })`；任一份写失败/已存在：删除本次已写文件（不删预先存在的），返回
  `io-error` / `already-exists`；成功返回 `{ ok:true, files:[{ fileName, relPath, bytes }], documents, redacted, kept, bytes }`。
- 审计：`脱敏导出：<relDir>，<documents> 份文档，<redacted> 处已脱敏，<bytes> 字节`；规则包保存 / 删除只记文件名；
  事件日志 start 只记 `jobId/profileName/total`，终态记计数；**任何日志都不记命中值 / 自定义词 / 正文**。
- 公开状态 / 事件不含 `workspaceDir`、`absPath`、`text`、`sha256`；作业按工作区隔离、最多保留 10 个已完成作业。

## IPC 与错误

- `safeRedactionCall` 封装：no workspace → `{ ok:false, reason:"no-workspace", message }`；所有失败返回可读
  `message` 与闭集 `reason`。
- `session-files.js` 新增 `redactionRunner = createRedactionRunner({ pushEvent, ... })`、`pushRedactionEvent`、
  `eventLog.append`；`reviewWorkspaceRoot` 可复用或独立 `redactionWorkspaceRoot`（按现有模式实现）。
- 单元测试注入：`createRedactionRunner({ deps })` 可注入 `now` / `audit` / `reportError` / `pushEvent`；假 docx fixture
  用 JSZip 生成最小包。
