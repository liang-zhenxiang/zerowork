# 技术设计：pptx v2 跨 run 与批量引擎（#571）

## 1. 跨 run 定位

输入：`a:p` 段落内的 `a:r` 列表（ET 顺序）。步骤：

1. 拼接同一段落内所有 `a:t` 的文本，记录每个 run 的起止偏移；
2. 在拼接串里找 `find` 的出现次数；≥2 → `multiple-matches`；0 → 继续下一段；
3. 命中恰好一处时，确定跨到的 run 下标 `[i..j]`：
   - 要求 `i..j` 在段落的**直接子元素**序列里连续且都是 `a:r`（中间夹
     `a:br` / `a:fld` → `cross-run`）；
   - 要求这些 run 的 `a:rPr` 序列化结果完全相同（缺失视为不同）→ 否则
     `cross-run` 并说明「格式不同」；
4. 替换文本分配：
   - run i 的 `a:t` = `text_i[:start] + replace`
   - run i+1 .. j-1 的 `a:t` = `""`
   - run j 的 `a:t` = `text_j[end:]`
   - i == j 时退化为普通替换；
5. 只替换这些 `a:t` 的文本内容，`a:rPr`、标签、属性与节点数不变。

全文档先按单 `a:t` 唯一命中优先；没有单 run 命中时才走段落合并，避免把
只是恰好相邻的两段不同格式文字误合并。

## 2. 批量

- `--edits-file` 指向 JSON 数组；每条 `{slide, find, replace}`，1–20 条。
- 在内存中的工作副本上**按顺序**应用：每条的 `find` 必须在应用后的当前内容里
  唯一命中；前面替换消耗掉的文字不会被后面的条目再找到（失败即整次中止）。
- 任何一条失败：输出文件不创建 / 不覆盖；stderr 带 `edit_index`（0 基）与原因。
- 全部成功：一次重打包；写后自检覆盖最终 XML 与全部条目。

## 3. 兼容

- 单条 `--slide/--find/--replace` 仍可用；内部转成一条 edits。
- 成功回执：
  - 单条：保留 v1 字段（`slide` / `part` / `changed` / `bytes_before` / ...）；
  - 批量：`{ok, edits, slides, entries, changed, other_entries_unchanged}`。

## 4. 测试

- 夹具新增「同格式跨 run」「格式不同跨 run」「批量两条」场景；
- 单测覆盖：跨 run 合并、格式不同拒绝、批量全有或全无、第 2 条失败指明序号、
  单条兼容、其余条目 sha 不变。
