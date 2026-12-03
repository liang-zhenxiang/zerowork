# 技术设计：pptx 文本替换引擎（#559）

## 1. 页码解析：演示顺序，不是文件名

pptx 的 slide 部件文件名不保证连续，也不保证与页码一致（拖拽排序、删页后
`slide7.xml` 可能是第 2 页）。权威顺序在：

- `ppt/presentation.xml` 的 `p:sldIdLst/p:sldId`（顺序）；
- 每个 `p:sldId` 的 `r:id` 查 `ppt/_rels/presentation.xml.rels` → `Target`；
- `Target` 相对 `ppt/` 解析（`slides/slide1.xml`，也可能以 `/` 开头）。

因此 `--slide N` 先按顺序表解析成部件路径，再去 archive 里读。页数越界 →
`missing-slide`，并列出实际页数。

## 2. 定位：文本级拼接，不走 ElementTree 重序列化

与 `patch_docx.py` 同一纪律：

- 用 ElementTree **只读**解析出所有 `{a}t` 的文本与结构；
- 用正则扫描原始 XML 里的 `<a:t ...>...</a:t>`（含自闭合），按出现顺序与 ET 的
  节点一一对应；数量或文本不一致 → `bad-xml`（说明无法安全定位）；
- 在**单个 `a:t` 内**找 `find`：唯一命中 → 精确拼接替换；
- 若单 `a:t` 内都没有、但同一 `<a:p>` 的拼接文本里有 → `cross-run`；
- 命中计数 ≥2 → `multiple-matches`；0 → `not-found`。

正则只替换命中 `a:t` 的**文本段**，标签、属性、`xml:space`、run 边界都不动。
替换文本用 XML 转义写入。

## 3. 写回与自检

复用 `edit_rows.py` 的 zip 写回纪律：

- 同目录临时文件；沿用条目顺序、时间戳、压缩方式、`external_attr`（0 归一为
  `0o600<<16` 以抵消 zipfile 的改写）、`create_system`、comment；
- 写后重新打开：XML 合法、目标 `a:t` 的文本等于预期、其余条目 sha256 与原文件一致；
- 全部通过才 `os.replace`；任何失败删除临时文件，原文件与目标位置都不受影响。

## 4. 安全边界

- 只接受 `.pptx`（`not-pptx` 涵盖 `.ppt` / 非 zip / 缺 `[Content_Types].xml`）；
- 20 MiB 上限由工具层抓；引擎自身不做无界读取；
- 拒绝路径由工具层负责；引擎只做纯函数式包修补。

## 5. 与 docx 引擎的差异

| 维度 | docx v2 | pptx v1 |
| --- | --- | --- |
| 定位单位 | 段落拼接 | 单 `a:t`；跨 run 拒绝 |
| 多处命中 | 拒绝 | 拒绝 |
| 页码/部件 | 固定正文（可传 part） | 按演示顺序解析 slide 部件 |
| 只读 inspect | 有（上下文） | v1 不做（#560 之后再评估） |

## 6. 测试策略

- 契约层：注入 `run`，覆盖请求翻译、成功字段校验、错误码映射、超时/未启动/非契约输出；
- 真跑：生成 2 页 + 跨 run + 重复文字 + 打乱顺序的夹具，逐项验证替换、保真与拒绝；
- 无 Python 时整组跳过（与 xlsx/docx 引擎测试同一约定）。
