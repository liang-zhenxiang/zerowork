# PRD · 第五十九轮十连——「速令与自动化收尾深化」

任务目录：`.trellis/tasks/12-24-ui-round59/`　分支：`feat/ui-round59`　issue：#742　日期：2026-12-24

## 主题边界

避开另一会话的批量文档里程碑（v0.43.0，#736/#737 OPEN）。本轮聚焦
58 轮遗留的冷却可视化 + 速令历史（56 轮降级项）。

## 十项清单

| # | 功能 | 层 |
| --- | --- | --- |
| 1 | cooldownRemainingMs 进 runRecord | daemon |
| 2 | 决策行「冷却剩余 X 秒」 | 渲染层 |
| 3 | cooldown 路径单测 | 单测 |
| 4 | 速令历史（sessionStorage） | 渲染层 |
| 5 | 速令历史下拉 | 渲染层 |
| 6/7/8 | 查重达标候选 | — |
| 9 | USAGE 冷却语义 | 文档 |
| 10 | e2e | e2e |

## 侦察结论（开工）

- 58 轮 decision 只带 {action, mergedPending/carryPending}——**没有冷却
  剩余**；handleRunFinished 的 defer 分支（`result.nextState.lastRunAt`）有
  remaining 计算，但那是「运行结束后」的报告，不进 runRecord
- 冷却进 runRecord 的口径：文件任务 runRecord 时算
  `cooldownRemainingMs(state, cooldownMs, now)` → decision.cooldownSeconds
- 渲染层 runDecisionSummary 已有结构，加 cooldownSeconds 分支即可

## 硬约束

- 只增字段兼容；python 逐步+立即 build；check:unicode；小步提交
