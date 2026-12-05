# PRD · 第四十一轮十连——「设置页与自动化微优化」

任务目录：`.trellis/tasks/12-06-ui-round41/`　分支：`feat/ui-round41`　issue：#597　日期：2026-12-06

## 十项清单（查重结论）

| # | 功能 | 查重 | 本轮落点 |
| --- | --- | --- | --- |
| 1 | 上次运行时间 | **查后定**（automationsStore 有 lastRunAt 则显示） | AutomationsView |
| 2 | 手动触发 | **查后定**（runNow IPC 已有则接行内按钮） | AutomationsView |
| 3 | 运行状态徽标 | 查重达标（26 轮完成/失败通知已有） | — |
| 4 | 提示词预览 | **新做**：行展开显示 prompt 前 100 字 | AutomationsView |
| 5 | 设置搜索 | 查重达标（32 轮已有） | — |
| 6 | 启用开关行内化 | **查后定** | AutomationsView |
| 7 | 自动化导出 | **新做**：全部导出 JSON（Blob 下载，39 轮同款） | AutomationsView |
| 8 | 自动化导入 | **新做**：JSON 导入 + 校验（name/prompt 必填） | AutomationsView |
| 9 | 设置分组折叠 | **降级**（39 轮设置搜索直达已弱化折叠需求；折叠记忆列后续） | — |
| 10 | 空态优化 | 查重达标 | — |

## 硬约束

- 零新依赖；app.css §68；automations 走既有 IPC（automationStore 通道）
- 导出/导入 Blob 下载 + file input 读取（39/33 轮同款）
- python 替换逐段+立即 build；check:unicode；小步提交
- 40 轮教训：新增 state 一次性放组件头部；同名 state 定向替换按行号
