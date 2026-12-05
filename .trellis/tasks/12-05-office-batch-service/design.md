# 技术设计：跨文件批量服务（#587）

## 1. 原子性：暂存 + 统一提交

```
for each file: copy original -> temp (同目录)
for each temp: 执行引擎（失败 -> 删除全部 temp，抛错）
for each original: recordBinaryVersion（失败 -> 删除全部 temp，抛错）
for each temp: rename(temp -> original)
```

- 引擎失败时原文件从未被写过；版本也未记录，文件历史不会多出空版本。
- rename 阶段理论上仍可能中途失败（例如磁盘权限突变）。此阶段逐文件 rename，
  若失败：已替换的文件保持新内容、其余保持旧内容；错误里列出已提交与未提交的
  文件，并保留失败文件的 temp 以便人工恢复。文档与单测都写明这一点。

## 2. 为什么每文件单独 copy，而不是在原文件上直接改

引擎都支持 `--in a --out b`。用 `out = 同目录 temp` 让每个引擎在独立副本上
工作，原文件只读；这样即使第 3 个文件失败，前 2 个的原文件也完全没动。

## 3. 版本记录时机

所有文件都执行成功后才记版本：版本是「可回退的原内容」，失败批次不应留下
无意义的版本记录。记版本时用原始字节（不是 temp 后的）。

## 4. 错误形状

`OfficeBatchError { code, message, fileIndex (0 基), path }`：
- `bad-request` / `bad-input`：参数或 operation 不合法；
- `file-failed`：第 N 个文件的引擎失败，message 带上引擎原因；
- `version-failed`：第 N 个文件留版本失败；
- `commit-failed`：rename 阶段失败，携带已提交列表。

## 5. 测试注入

服务接受 `patchDocx` / `setXlsxCells` / `patchPptx` / `recordBinaryVersion` 的替身，
单测不需要真实 Python；每个替身可按键路径写字节或抛错，用于验证暂存清理与
「失败时原文件不变」。
