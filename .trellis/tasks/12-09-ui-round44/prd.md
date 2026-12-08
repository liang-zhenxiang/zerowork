# PRD · 第四十四轮十连——「首屏性能与启动体验」

任务目录：`.trellis/tasks/12-09-ui-round44/`　分支：`feat/ui-round44`　issue：#636　日期：2026-12-09

## 十项清单（查重结论）

| # | 功能 | 查重 | 本轮落点 |
| --- | --- | --- | --- |
| 1 | 首屏骨架 | 查重达标（TASK_SKELETON_* 尺寸同真行） | — |
| 2 | 资料库懒加载 | **查后定**（LibraryView 打开才 load ✓ 已是按需）→ 确认后查重达标 | — |
| 3 | 片段库截断 | **新做**：片段管理列表 >50 条截断 + 提示 | DataOpsCard |
| 4 | 设置快照预取 | **查后定**（SettingsView 打开才拉，32 轮已有 → 查重达标） | — |
| 5 | 启动淡入 | **新做**：.app 首屏 fade-in（reduced-motion 兼容） | app.css |
| 6 | 首键聚焦 | **查重达标**（composer autofocus 链路已有） | — |
| 7 | 图片懒解码 | 查重达标（封面无位图，全部 CSS 绘制） | — |
| 8 | 健康缓存 | **新做**：zw:health-history 之外，缓存上次 health 快照，1 分钟 TTL 复用 | DiagnosticsView |
| 9 | 标题派生缓存 | **新做**：daemon deriveSessionTitle 结果 Map memo（每文件只派生一次） | library.js |
| 10 | 启动打点 | **新做**：DOMContentLoaded→首行任务列表渲染耗时 console.info（perf 同族） | App |

## 硬约束

- 零新依赖；app.css §71；不引入虚拟列表（超范围）
- daemon memo 是 Map 按 firstUserText 键，模块级、跨文件复用
- 打点用 console.info（perf-overlay 既有出口），不新增 IPC
- python 替换逐段+立即 build；check:unicode；小步提交
