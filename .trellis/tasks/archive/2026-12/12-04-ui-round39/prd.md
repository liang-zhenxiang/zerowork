# PRD · 第三十九轮十连——「文件历史与交付物联动」

任务目录：`.trellis/tasks/12-04-ui-round39/`　分支：`feat/ui-round39`　issue：#568　日期：2026-12-04

## 十项清单（查重结论）

| # | 功能 | 查重 | 本轮落点 |
| --- | --- | --- | --- |
| 1 | 文件行→交付物 | **新做**：文件历史行操作「查交付物」（artifact 按 path 匹配，命中跳资料库并定位） | FileHistoryView |
| 2 | 交付物→查历史 | **新做**：资料库条目操作「查历史」（跳文件历史 + 文件名过滤预填） | LibraryView |
| 3 | 文件历史行菜单 | **新做**：复制路径 / 在 Finder 显示（workspaceReveal 既有） | FileHistoryView |
| 4 | 预览增强 | 查重达标（readArtifact 预览已有） | — |
| 5 | 文件类型图标 | **新做**：扩展名 → 图标字符映射（md 📝 png 🖼 json 🧾 docx 📘 兜底 📄） | 两页共用 |
| 6 | 时间分组 | 查重达标（文件历史按日分组已有） | — |
| 7 | 交付物排序 | **新做**：大小/时间排序切换 chips | LibraryView |
| 8 | 数量徽标 | 查重达标（侧栏徽标已有） | — |
| 9 | 空历史引导 | **新做**：无记录 EmptyState 说明 | FileHistoryView |
| 10 | 文件名搜索 | **新做**：文件历史顶部搜索框（子串过滤） | FileHistoryView |

## 硬约束

- 零新依赖；app.css §66；文件历史/资料库均为独立页（不动首页预算）
- 页面跳转走 view state（App 已有 openFileHistory/openLibrary 模式则复用；
  否则用 zw: 自定义事件桥接——35 轮 shortcut-sheet-open 同款）
- python 替换逐段+立即 build；check:unicode；小步提交
