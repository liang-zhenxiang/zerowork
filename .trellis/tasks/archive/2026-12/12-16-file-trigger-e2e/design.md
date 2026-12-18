# 技术设计 · 文件触发端到端、文档与防自触发

## E2E 夹具

- 复用 `tests/e2e/lib/harness.mjs` 与 `automation-run.mjs` 的 mock SSE 模型
- 临时工作区 `cwd`，在其下建 `inbox/`；文件触发任务监视 `inbox`、扩展名 `.md`、
  debounce 500ms、cooldown 60s、maxRunsPerHour 6
- 任务通过**界面表单**创建（顺带验证 UI 到 daemon 的字段链路），随后用
  `writeFileSync` 写文件触发真实 `fs.watch`

## 用例（顺序执行，避免相互影响）

1. **匹配文件触发**：写 `inbox/a.md` → 等 mock 收到请求 → 断言 prompt 含
   `[文件变化触发]` 与 `inbox/a.md` → 等运行记录出现 `trigger.type === "file"`
   且 files 含该路径
2. **不匹配不触发**：写 `inbox/b.txt`、`inbox/~$a.md`、`.hidden.md`、`node_modules/x.md`
   → 等过 debounce + 余量 → 运行次数不变
3. **冷却**：60s 冷却内写 `inbox/c.md` → 运行次数不变；用较短冷却的任务单独验证
   冷却后能再跑（或直接等 1s 冷却的配置）
4. **自触发合并**：独立任务（cooldown 0、debounce 300）——mock 模型收到请求后
   延迟回复，测试在其运行中写 `inbox/self-1.md`、`inbox/self-2.md`；运行结束后
   断言只再触发**一次**（总计 2 次），且第二次 prompt 含两个文件
5. **停用/启用**：停用后写文件不触发；启用后写文件恢复触发
6. 截图：文件触发任务卡片 + 运行记录（浅色）

时序统一用 `waitUntil`，不用固定 sleep；每个「不触发」断言给出足够余量
（debounce + 1s）并同时检查 mock 请求数与 daemon 任务 runs 长度。

## 文档（`docs/USAGE.md` 自动化章节）

新增「文件变化触发」小节：

- 什么时候用：文件落进目录就该处理（收件箱、报表替换）
- 配置项：监视目录（相对工作区）、匹配模式（`*.md,*.docx` 或留空）、事件类型、
  去抖、冷却、每小时上限、值守规矩照旧生效
- 边界：只监视任务工作目录内；不读正文；忽略依赖目录/Office 锁文件/临时文件/点开头；
  仅 Windows 与 macOS；Linux 保存时拒绝
- 防自触发：运行中事件合并成一次待跑，结束后受冷却与每小时上限约束
- 运行记录怎么看：`文件变化` 标签 + 文件列表（最多 10 + 另有 N 个）
- 什么情况下不该用：需要实时逐文件处理且不能合并的；监视网络盘/同步盘的；
  希望 Agent 自己写文件再触发自己的

## CHANGELOG

`[Unreleased] / 新增` 条目补全：监视目录/匹配模式/事件类型/去抖/冷却/上限/
预览匹配/运行记录文件列表；`### 修复` 保留归档列表条目。
