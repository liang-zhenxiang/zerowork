# 执行清单 · CHANGELOG 已发布段落守卫

## 1. 脚本（纯函数 + CLI）

- [ ] 新建 `scripts/check-changelog-sections.mjs`
- [ ] 导出纯函数：`parseSections`、`parseAddedLines`、`findViolations`
- [ ] CLI：`--base` / `CHANGELOG_BASE` / `origin/main`；SKIP 语义；违规文案
- [ ] 验证：`node scripts/check-changelog-sections.mjs`（当前分支应为 OK）

## 2. 单元测试

- [ ] 新建 `tests/unit/check-changelog-sections.test.mjs`
- [ ] 纯函数测试：
  - Unreleased 新增 → 无违规
  - 已发布日期段落新增 → 违规，含行号
  - 已发布段落标题也新增 → 放行
  - 多段落多插入点 → 全部列出
  - hunk 行号偏移（删除行不占新行号）
- [ ] CLI 测试（临时 git 仓库夹具）：
  - 违规 diff → 退出 1，文案含修复指引
  - 无 diff → 退出 0
  - base 不存在 → 输出 SKIP，退出 0

验证：`npx vitest run tests/unit/check-changelog-sections.test.mjs`

## 3. 接入 lint 与 CI

- [ ] `scripts/lint.mjs` 增加检查项，SKIP 计入 skipped
- [ ] `.github/workflows/ci.yml` 静态检查 checkout 加 `fetch-depth: 0`
- [ ] 验证：`npm run lint:all`

## 4. 真实分支自测

- [ ] 在分支上故意把一行插进已发布段落，确认脚本退出 1
- [ ] 撤回该行，确认退出 0

## 5. 文档

- [ ] `AGENTS.md`「中文内容质量」段补一句：CHANGELOG 错位已由脚本守
- [ ] `docs/MAINTAINER_GUIDE.md` 同步（含脚本名与跳过条件）
- [ ] CHANGELOG `[Unreleased]` 新增条目（这是用户可感知的维护机制变化）

## 6. 提交与 PR

- [ ] 小步提交：脚本 + 测试；接入 lint/CI；文档
- [ ] 推分支 → PR（正文含 `Closes #659`）→ `CI 总览` 绿 → squash 合并
- [ ] 合并后归档 Trellis 任务

## 回滚点

- 单独 revert lint/CI 接入提交即可关闭检查，脚本与测试可保留
