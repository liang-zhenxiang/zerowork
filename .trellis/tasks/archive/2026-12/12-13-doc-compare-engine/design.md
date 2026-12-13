# 技术设计 · 对照引擎

## 对外接口（纯函数，可注入依赖）

```js
export async function compareDocuments({
  left, right,               // {kind:"file", path} | {kind:"version", key, versionId}
  workspaceDir,              // 文件来源的边界
  extract = extractDocument, // 便于单测注入
  readVersion = readVersionBytes,
  limits = {},               // 覆盖默认上限（仅单测用）
})
```

成功 `{ ok:true, result }`；失败 `{ ok:false, reason, message }`，
reason 闭集：`invalid-source | outside-workspace | symlink | missing |
unsupported | too-large | encrypted | corrupt | extract-failed | version-missing`。

## 结果形状

```js
{
  identical, truncated, truncatedReason,
  left:  { name, sha256, size, paragraphs },
  right: { name, sha256, size, paragraphs },
  stats: { added, removed, changed },
  rows: [
    { kind:"equal"|"insert"|"delete"|"change",
      leftNo: number|null, rightNo: number|null,
      left:  [{ text, kind:"same"|"ins"|"del" }],
      right: [{ text, kind:"same"|"ins"|"del" }] }
  ],
  limits: { maxTextBytes, maxParagraphs, maxDpCells }
}
```

`identical:true` 时 `rows: []`、stats 全 0（契约固定）。

## 取文

| 来源 | 方式 |
| --- | --- |
| `.md` / `.txt` 文件 | 读字节，符号链接拒绝、二进制 sniff、2 MiB 上限，UTF-8 解码 |
| `.docx` 文件 | lstat 拒绝符号链接；`extractDocument` 以 offset 循环取全文，直到 `truncated:false`，累计 ≤ 2 MiB；剥掉引擎追加的续读提示行 |
| 版本快照 | `readVersion()` 取字节；写入 `mkdtempSync` 临时目录（扩展名取自 key 的 path），按扩展名走上表；`finally` 删临时目录 |

文件来源的边界：`realpath` 后必须仍在 `realpath(workspaceDir)` 内；
任一层符号链接直接拒绝（`lstat` 判定，不跟随）。

## 切段与对齐

1. 换行归一 `\r\n?` → `\n`；按行切段，去掉空段，段文本 `trim()`
2. 段落 LCS（复用 `session-view.js` 的 DP 思路，但独立实现并加预算）
3. 变更块内按「旧侧连续删除 + 新侧连续插入」配对成 `change` 行；
   对配对行做字符级 LCS 生成内联片段（单段 > 2000 字符时退化为整段 `del/ins`）
4. 预算：`m*n > maxDpCells` 时不跑 LCS，按索引配对成 `change` 行并
   `truncated:true, truncatedReason:"diff-budget"`

## 统计

- `added` = insert 行数
- `removed` = delete 行数
- `changed` = change 行数
- `paragraphs` = 每侧切段后的段数

## 上限默认值

`maxTextBytes = 2 MiB`、`maxParagraphs = 4000`、`maxDpCells = 4_000_000`、
`inlineMaxChars = 2000`。超段落数 → `truncated:true, reason:"paragraph-limit"`，
只对齐前 4000 段，并在结果里保留真实段数。

## 测试要点

- 中英文混排、CRLF、空文档、纯插入、纯删除、整段替换
- 表格文本（docx 夹具）与普通段落
- 相同内容 → `identical:true` 且 `rows:[]`
- 超预算 → `truncated:true` 且不崩
- 符号链接、工作区外路径、缺失文件、损坏 docx、加密 docx
- 版本快照临时目录在成功与失败路径都被清理（注入 readVersion 计数）
