# PRD：批量建议工作台与原子接受（#589）

## 背景

批量建议如果只显示成一个文件名，用户看不出会影响哪些文件、哪个已过期。批量操作尤其需要「改之前先看清楚」。

## 目标

1. 工作台识别 `kind:"office-batch"`：操作摘要 + 文件清单（每个文件一行，标出过期 / 缺失）；任一文件变化即整条过期，接受禁用并指出是哪个文件。
2. 接受调用批量服务原子提交；成功后 toast 报「已修改 N 个文件」，可在文件历史里逐个还原；拒绝整条不碰任何文件。
3. `applyDocEdit` 路由到批量服务（用建议里保存的绝对路径，不重新按 cwd 解析）。
4. 左列统计报「N 个文件」；单测覆盖纯函数与路由。

## 入手位置

- `src/main/daemon/session-files.js`（applyDocEdit 路由）
- `src/main/daemon/office-batch.js`（trustedPaths）
- `src/renderer/src/app.js`、`doc-edit-core.js`

## 难度

中等。
