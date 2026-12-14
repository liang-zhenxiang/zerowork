# e2e 测试套件总览

> 每个套件真实启动 Electron（Playwright + harness），断言 DOM 与像素。
> 种子形态契约见 [SEEDS.md](SEEDS.md)。跑法：`node tests/e2e/<name>.mjs`。

## 覆盖面速查

| 套件 | 覆盖面 | 近期守护点 |
| --- | --- | --- |
| `library.mjs` | 资料库聚合纯逻辑（跨会话去重/截断） | 交付物种子形态 |
| `gui-library-gallery.mjs` | 资料库画廊/详情/文件已不在/深色 | 43 轮卡片重构（外层 onClick） |
| `session-search.mjs` | 会话检索（角色/时间/归档过滤） | 28/38 轮 |
| `gui-ui-audit.mjs` | P1 断言合集（侧栏空间组/统计/空态/当前页） | 43 轮组名宽度；44 轮淡入冲突 |
| `command-palette.mjs` | ⌘K 面板（分组/记忆/设置直达/正文搜索） | 32 轮设置直达 |
| `focus-mode.mjs` | 专注模式（宽度/字号/底色） | — |
| `session-pin.mjs` | 侧栏键盘导航/置顶/矮窗可达性 | 27 轮任务菜单 |
| `gui-tray.mjs` | 托盘/关闭最小化 | — |
| `route-crawl.mjs` | 全路由视觉回归（九屏外壳一致性） | — |
| `dark-polish.mjs` | 深色主题打磨断言 | — |
| `export-markdown.mjs` | 会话导出 | — |
| `docx-runtime.mjs` | docx 工具链真实运行 | — |
| `ui-roundNN-shots.mjs` | 各轮功能截图 + DOM 断言（45 轮起为当轮验收主证据） | 每轮新页面/操作 |

## 跑批注意（踩过的）

- **Target crashed 偶发**（Electron 渲染进程崩溃）：重跑一次自愈，先重跑再考虑代码。
- **BlobNotFound 两连红**（CI artifact 上传竞态）：`gh run rerun <id> --failed`，
  与 daemon 无关的基建问题；两连红再 rerun。
- **长会话种子展开全部**渲染 >10s，等待放宽 20s。
- **场景依赖的视图**：资料库默认视图来自 `zw:library-view`，e2e 先点「网格」。
