# PRD · 第三十七轮十连——「统计页深度与导出」

任务目录：`.trellis/tasks/12-02-ui-round37/`　分支：`feat/ui-round37`　issue：#549　日期：2026-12-02

## 十项清单（查重结论）

| # | 功能 | 查重 | 本轮落点 |
| --- | --- | --- | --- |
| 1 | 周趋势图 | 统计页已有日柱状（statsBadge） | 增强为近 7 天趋势（含零天空档） |
| 2 | 模型用量占比 | **新做**：按模型分组环图（usage.model 已有则增强） | 统计页 |
| 3 | 会话时长分布 | **新做**：直方图（buckets：/<5min、5-15、15-60、>60） | 统计页 |
| 4 | 高产时段 | hour-histogram 已有 | 查重达标 |
| 5 | 数据导出 JSON | **新做**：统计数据导出 | 统计页 |
| 6 | 数据导出 CSV | **新做**：同源 CSV | 统计页 |
| 7 | 时间范围切换 | **新做**：今天/本周/本月/全部 | 统计页 |
| 8 | 空态优化 | EmptyState 已有 | 查重达标 |
| 9 | 数字动画 | **新做**：数字滚动（prefers-reduced-motion 兼容） | 关键数字 |
| 10 | 键盘导航 | **新做**：统计区块可聚焦 | 统计页 |

## 硬约束

- 零新依赖；app.css §64；统计页独立（不动首页预算契约）
- 数据源：usageStats 既有结构（25 轮「今日 N tok」的 token-meter 同源）
- python 替换逐段+立即 build；check:unicode；小步提交
- CI note：dependabot #539 的 e2e 红与 wheels 环境相关（cross-spawn 升级不触 UI），
  与本分支无关；PR 前需 rebase origin/main
