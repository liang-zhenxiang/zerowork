# PRD · 第四十二轮十连——「诊断页深度与健康档案」

任务目录：`.trellis/tasks/12-07-ui-round42/`　分支：`feat/ui-round42`　issue：#608　日期：2026-12-07

## 十项清单（查重结论）

| # | 功能 | 查重 | 本轮落点 |
| --- | --- | --- | --- |
| 1 | 健康检查历史 | **新做**：检查结果 localStorage 落盘（最近 50 条） | DiagnosticsView |
| 2 | 健康趋势 | **新做**：近 20 次成功率 mini 条形（33 轮趋势同款画法） | DiagnosticsView |
| 3 | 最近失败详情 | **新做**：上次失败时间+原因行 | DiagnosticsView |
| 4 | 复制诊断报告 | **新做**：汇总文本（版本/平台/检查结果/最近失败）进剪贴板 | DiagnosticsView |
| 5 | 环境信息 | 查重达标（诊断页已有版本/平台信息区） | — |
| 6 | 日志级别筛选 | 查重达标（日志页已有筛选——33 轮三档筛选） | — |
| 7 | 日志导出 | 查重达标（导出入口已有） | — |
| 8 | 诊断项分组 | **新做**：检查项按 网络/存储/运行时 分组渲染 | DiagnosticsView |
| 9 | 检查频率说明 | **新做**：分组头说明文案 | DiagnosticsView |
| 10 | 重试失败项 | 查重达标（ErrorState onRetry 已有） | — |

## 硬约束

- 零新依赖；app.css §69；诊断页独立（不动首页预算）
- localStorage 键 zw:health-history（39 轮通知持久化同款模式）
- python 替换逐段+立即 build；check:unicode；小步提交
- 41 轮教训：类名跨组件复用时文本锚点必须 grep 唯一性；新 state 一次性放组件头部
