# PRD · 第三十八轮十连——「会话检索深度与批量操作」

任务目录：`.trellis/tasks/12-03-ui-round38/`　分支：`feat/ui-round38`　issue：#556　日期：2026-12-03

## 十项清单（查重结论）

| # | 功能 | 查重 | 本轮落点 |
| --- | --- | --- | --- |
| 1 | 批量选择模式 | **新做**：结果行 checkbox 多选 | SearchView |
| 2 | 批量归档 | **新做**：选中会话 archiveTask 循环 | SearchView |
| 3 | 批量导出 | **新做**：选中会话合并 Markdown（sessionPlainText 已有取文链路） | SearchView |
| 4 | 结果排序切换 | **新做**：相关度（matchCount）/时间（modifiedAt） | SearchView |
| 5 | 高亮命中词 | **查重达标**：28 轮 ss-hit 高亮已有 | — |
| 6 | 搜索历史 | **查重达标**：recentQueries chips 已有 | — |
| 7 | 空查询建议 | **新做**：无输入时展示最近 5 会话 | SearchView |
| 8 | 范围切换 | **新做**：全部/当前空间（cwd 过滤） | SearchView |
| 9 | 结果分页 | **查重达标**：200 上限 + 提示已有 → 补「加载更多」 | SearchView |
| 10 | 键盘导航 | **降级**（侧栏 J/K 已覆盖主流程；检索列表鼠标可达） | — |

## 硬约束

- 零新依赖；app.css §65；检索页是瞬时页（35 轮教训：数据挂载时拉一次）
- 批量操作走既有 archiveTask / sessionPlainText 链路（不新增 IPC）
- 批量导出 Blob 下载（26/33 轮同款）；选中态 id Set 管理
- python 替换逐段+立即 build；check:unicode；小步提交
