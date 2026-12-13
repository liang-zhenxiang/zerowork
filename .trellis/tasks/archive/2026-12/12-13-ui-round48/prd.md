# PRD · 第四十八轮十连——「数据管理页操作深化」

任务目录：`.trellis/tasks/12-13-ui-round48/`　分支：`feat/ui-round48`　issue：#662　日期：2026-12-13

## 十项清单（查重结论）

6/7/8/9/10 查重达标（43 轮 / 23 轮覆盖）。真缺口按 grep 核实：

| # | 功能 | 查重 | 本轮落点 |
| --- | --- | --- | --- |
| 1 | 备份列表展示 | listBackups 已返回 + backups state 已有但未渲染 | 渲染备份列表 UI |
| 2 | 单备份恢复 | restoreSessions 带 key 参数核验 | 行内「恢复」按钮 |
| 3 | 备份删除 | deleteBackup IPC 可能无 | daemon 新 IPC + 确认 |
| 4 | 备份下载 | openArtifact 已有 → 查重达标或补「导出副本」 | — |
| 5 | 导入预检 | importSessions 前先读文件统计 | 导入确认行显示将导入 N 条 |

## 硬约束

- 零新依赖；app.css §74
- daemon deleteBackup：备份文件必须在备份目录内（路径边界校验，防穿越——
  43 轮 artifactDelete 同款判据）
- 备份列表渲染复用 lib-summary/统计行样式语言
- python 替换逐段+立即 build；check:unicode；小步提交
