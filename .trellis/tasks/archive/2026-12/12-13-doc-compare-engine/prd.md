# PRD · 对照引擎

子任务：`.trellis/tasks/12-13-doc-compare-engine/`　父任务：`12-13-doc-compare`　Issue：#666

## 目标

为对照台提供确定、可复现的差异结果：支持 `.docx` / `.md` / `.txt`，
来源可以是工作区文件或版本存储快照。

## 需求

- 来源解析：`{kind:"file", path}` 与 `{kind:"version", key, versionId}`；后者先落临时文件再 `extractDocument`，finally 清理
- 段落对齐（LCS）+ 变更块内字符/词级内联差异；返回 `equal/insert/delete/change`
- 两侧元数据：`name / sha256 / size / unitCount`
- 统计：`added / removed / changed`
- `identical` 短路；`truncated + truncatedReason`
- 上限：单侧 2 MiB / 4000 段 / DP 4,000,000 单元
- 读取自限：符号链接不跟随、二进制 sniff、格式不支持时返回可诊断原因
- 版本快照读取沿用 `version-store` 的字节上限；docx 版本允许到 2 MiB

## 验收

- [ ] 纯函数可被 vitest 直接 import，不依赖 Electron
- [ ] 中英文、CRLF、空文档、纯增/纯删、整段替换、表格文本均有测试
- [ ] 超限返回 `truncated:true`，不静默截断
- [ ] 损坏/加密 docx 返回原因，不抛未捕获异常
- [ ] 相同内容 `identical:true`，`rows` 为空或全 equal（二选一，契约固定）
- [ ] 不新增依赖

## 入手位置

`src/main/daemon/doc-compare.js`、`tests/unit/doc-compare.test.mjs`；
复用 `doc-extract.js`、`version-store.js`。
