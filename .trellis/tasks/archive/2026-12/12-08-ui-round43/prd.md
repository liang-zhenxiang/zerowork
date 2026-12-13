# PRD · 第四十三轮十连——「资料库与片段库操作补全」

任务目录：`.trellis/tasks/12-08-ui-round43/`　分支：`feat/ui-round43`　issue：#623　日期：2026-12-08

## 十项清单（查重结论）

| # | 功能 | 查重 | 本轮落点 |
| --- | --- | --- | --- |
| 1 | 片段复制 | 查重达标（⌘K 片段取用已有） | — |
| 2 | 片段删除 | **查后定**（snippets 存储在 zw: localStorage → 可删） | LibraryView 片段区 |
| 3 | 片段编辑 | **查后定**（同上，编辑回填） | LibraryView 片段区 |
| 4 | 资料库多选 | **新做**：网格 checkbox 多选 + 批量删除 | LibraryView |
| 5 | 交付物删除 | **新做**：daemon deleteArtifact IPC + 确认 | daemon+View |
| 6 | 交付物重命名 | **新做**：daemon renameArtifact IPC + 行内重命名 | daemon+View |
| 7 | 空筛选提示 | **查后定**（39 轮 F9 同款 EmptyState） | LibraryView |
| 8 | 资料库统计行 | **新做**：总数/总大小（33 轮 ss-stats 同款） | LibraryView |
| 9 | 片段标签 | 查重达标（{text,tag} 已有） | — |
| 10 | 大文件标记 | **新做**：>1MB 角标（LibraryCard） | LibraryCard |

## 硬约束

- 零新依赖；app.css §70；daemon 新 IPC 三处同步（42 轮 INVOKE 三件套教训）
- 删除/重命名走确认（删除要 fs.unlink 的安全边界——daemon 校验路径在
  交付物目录内，防穿越）
- python 替换逐段+立即 build；check:unicode；小步提交
