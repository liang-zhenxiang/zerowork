# PRD · 第四十轮十连——「专家与技能管理增强」

任务目录：`.trellis/tasks/12-05-ui-round40/`　分支：`feat/ui-round40`　issue：#584　日期：2026-12-05

## 十项清单（查重结论）

| # | 功能 | 查重 | 本轮落点 |
| --- | --- | --- | --- |
| 1 | 专家使用计数 | 降级（无使用计数数据源，不做假数据） | — |
| 2 | 专家卡片直达 | **查重达标**（useExpert 链路已有——确认卡片可达性） | — |
| 3 | 专家描述截断 | **新做**：长描述 line-clamp + 展开 | ExpertsView |
| 7 | 专家详情弹层 | **新做**：卡片「详情」展开完整描述 + 元信息（profession/source） | ExpertsView |
| 6 | 多标签筛选 | **新做**：多标签 AND（selectedTags Set） | ExpertsView |
| 9 | 空标签组提示 | **新做**：筛选无结果 EmptyState | ExpertsView |
| 8 | 禁用专家标识 | 查重达标（experts filter disabled 已有；确认显示层标识） | — |
| 4/5/10 | 技能搜索/排序/版本 | 查重达标或降级 | — |

## 硬约束

- 零新依赖；app.css §67；ExpertsView 上轮刚出过 TDZ 事故——**所有新 state
  放组件头部一次性声明**，渲染块放声明之后（39 轮教训）
- 多标签筛选是纯前端 filter，不动数据源
- python 替换逐段+立即 build；check:unicode；小步提交
