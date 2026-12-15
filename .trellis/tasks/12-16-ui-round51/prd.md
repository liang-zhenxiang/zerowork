# PRD · 第五十一轮十连——「会话导出与归档体验」

任务目录：`.trellis/tasks/12-16-ui-round51/`　分支：`feat/ui-round51`　issue：#684　日期：2026-12-16

## 十项清单（查重结论）

1/2/3/7/8/10 查重达标（23/29/38 轮覆盖：Markdown/HTML 导出、复制全文、
导出元信息头、格式子菜单、清理空会话）。真缺口 grep 核实：

| # | 功能 | 查重 | 本轮落点 |
| --- | --- | --- | --- |
| 4 | 批量导出 | 38 轮检索批量已有 | 查重达标（若行菜单无批量入口则补） |
| 5 | 归档视图筛选 | 数据管理页归档列表状态 | **查后定 → 渲染归档列表** |
| 6 | 归档恢复 | archiveSession(path,false) 已有 | 归档列表行内「恢复」 |
| 9 | 归档空间分组 | 归档列表按 cwd 分组 | 随 F5 一并实现 |

## 硬约束

- 零新依赖；app.css §76；归档列表复用 snippet-manage-* 样式语言（43 轮）
- 归档数据源：listSessions({includeArchived:true}) 或 archiveSession 撤销链路
- python 替换逐段+立即 build；check:unicode；小步提交
