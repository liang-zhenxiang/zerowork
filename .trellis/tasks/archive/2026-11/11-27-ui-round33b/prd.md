# PRD · 第三十三轮 B（#520）——「空间快速操作与工作区信息」

任务目录：`.trellis/tasks/11-27-ui-round33b/`　分支：`feat/ui-round33b`　issue：#520　日期：2026-11-27

## 背景

#503（审计增强）已合并。本分支接续同日第二批：空间组操作与工作区信息。

## 十项清单（查重结论）

| # | 功能 | 查重 | 本轮落点 |
| --- | --- | --- | --- |
| 1 | 在 Finder 显示 | revealWorkspace 已有 IPC | 空间组操作区接入 |
| 2 | 打开终端 | Linux/Windows 才有完整终端支持 | 降级（macOS 受限） |
| 3 | 计数+时间 | sub-row 已有计数 | 补最近活动时间 |
| 4 | 置顶空间 | spaceOrder 头插 | 组操作「置顶」 |
| 5 | 只读标识 | 无此概念 | 降级 |
| 6 | 未读标记 | unread 已有 | 查重达标 |
| 7 | 磁盘占用 | **新做**：daemon du 统计 handler | daemon + 组操作 |
| 8 | 新建任务 | newTaskInSpace 已有 | 查重达标 |
| 9 | 颜色标识 | spaceColors 已有 | 查重达标 |
| 10 | 折叠记忆 | collapsedCwds 已有 | 查重达标 |

## 硬约束

- 零新依赖；app.css §62（b33b 分支独立段号，合并时查重）
- du 统计走 daemon IPC（渲染层无 fs），异步不阻塞 UI
- python 替换逐段+立即 build；check:unicode；小步提交
