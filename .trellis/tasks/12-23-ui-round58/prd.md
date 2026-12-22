# PRD · 第五十八轮十连——「文件触发决策原因与冷却可视化」

任务目录：`.trellis/tasks/12-23-ui-round58/`　分支：`feat/ui-round58`　issue：#740　日期：2026-12-23

## ⛔ 主题变更

原主题「批量文档工作台体验打磨」依赖 #737（另一会话按 #735→#736→#737
→#738 顺序推进中）。改题为 53 轮查重遗留的真缺口：文件触发决策可视化。

## 十项清单

| # | 功能 | 层 |
| --- | --- | --- |
| 1 | runRecord 带 reason 稳定码 | daemon |
| 2 | 冷却剩余秒数进记录 | daemon |
| 3 | RunRow 展示决策原因 | 渲染层 |
| 4 | 冷却中行内剩余秒数 | 渲染层 |
| 5 | defer 待跑数量可见 | 渲染层 |
| 6 | 事件日志 reason 聚合 | 查后定 |
| 7 | drop 原因统计 | 查后定 |
| 8 | 单测 | 单测 |
| 9 | 文档决策码语义 | 文档 |
| 10 | e2e | e2e |

## 关键实现路径（开工侦察结论）

- daemon：`file-watcher.js` 的 `report({action, reason, message})` 已有稳定码；
  `session-files.js:1856` runRecord 组装处加 `...(entry.trigger?.type === "file" ? { reason: … } : {})`
  ——但 reason 在 watcher 的 decision，不在调度器 entry 里，需要 watcher 把
  decision 传给 triggerFromWatch（侦察后定）
- 渲染层：`RunRow` 加 reason 行；`file-trigger-core.js` 加 `decisionReasonLabel`
- 兼容：老记录无 reason 不崩（只增字段口径）

## 硬约束

- 零新依赖；python 替换逐段+立即 build；daemon spec 先读 `.trellis/spec/daemon/`
- check:unicode；小步提交
