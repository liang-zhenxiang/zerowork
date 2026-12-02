# PRD · 第三十六轮十连——「通知与提醒中心增强」

任务目录：`.trellis/tasks/12-01-ui-round36/`　分支：`feat/ui-round36`　issue：#528　日期：2026-12-01

## 十项清单（查重结论）

| # | 功能 | 查重 | 本轮落点 |
| --- | --- | --- | --- |
| 1 | 未读计数徽标 | **新做**：铃铛 aria-label + 圆点徽标（unread > 0） | Sidebar footer |
| 2 | 打开即清零 | **新做**：打开面板重置未读 | NotifyHistorySheet open |
| 3 | 通知分组 | **新做**：面板内完成/失败分组渲染 | 面板 |
| 4 | 单条跳转 | **新做**：条目按钮化，点击 resumeTask 对应会话 | 面板 |
| 5 | 相对时间 | **新做**：formatRelativeTime 复用 | 面板 |
| 6 | 清空历史 | **新做**：面板「清空」按钮 | 面板 |
| 7 | 免打扰静默标记 | **新做**：quietHours 时通知带「已静默」标记（main 仍发但渲染层标记） | 面板条目 |
| 8 | 失败醒目样式 | **新做**：失败条目红边强化 | CSS |
| 9 | 通知持久化 | **新做**：落盘 notifications.json（重启保留 50 条，daemon 读写或 localStorage） | localStorage（内存态升级） |
| 10 | 键盘导航 | **新做**：面板列表 ↑↓/Enter | 面板 |

## 硬约束

- 零新依赖；app.css §63（查重：b33b 用 §62，独立分支无冲突）
- 通知数据结构 {id, title, kind, at, sessionId?}；sessionId 是跳转键
- localStorage 容量小（50 条 JSON ~10KB）——够用
- python 替换逐段+立即 build；check:unicode；小步提交
