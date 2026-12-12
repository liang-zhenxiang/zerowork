# PRD · CHANGELOG 已发布段落守卫

任务目录：`.trellis/tasks/12-12-changelog-section-guard/`　Issue：#659　日期：2026-12-12

## 背景

同一类错误已连续发生两次：

- #654 把「空间组双击切换工作区」插进已发布的 `[0.36.0]`
- #657 把「空间管理快捷入口」再次插进 `[0.36.0]`，导致 `v0.38.0-beta.2`
  的发布说明漏掉这条用户可感知改动

根因固定：版本发布后 `[Unreleased]` 是空壳，按「第一个 `### 新增`」定位会命中
上一个已发布版本。现有规则只写在文档里，靠人记，已被证明不可靠。

## 目标

在 PR 阶段自动拦截「在带日期的已发布版本段落里新增内容」的改动，
并给出可诊断的修复指引。

## 需求

1. 新增 `scripts/check-changelog-sections.mjs`：
   - 取 `git diff --unified=0 <merge-base(base, HEAD)> HEAD -- CHANGELOG.md`
   - 解析新增行在 **HEAD 版本 CHANGELOG** 中的行号
   - 映射到所属 `## [...]` 段落
2. 判定规则：
   - 新增行属于**带日期**的版本段落（`## [X.Y.Z] - YYYY-MM-DD`）→ 失败
   - 新增行属于 `[Unreleased]` → 通过
   - 该版本段落的**标题行本身也是新增的**（发布提交把 Unreleased 归档为
     `[X.Y.Z] - 日期`）→ 放行，不误伤发布流程
   - 无 CHANGELOG diff / 非 CHANGELOG 改动 → 通过
3. base 解析顺序：`--base` 参数 → `CHANGELOG_BASE` 环境变量 → `origin/main`；
   base 不存在或仓库不可用时**跳过并说明**（不算通过，也不制造假红）。
4. 失败输出包含：行号、段落名、该行内容、修复指引（移到 `[Unreleased]`）。
5. 接入 `scripts/lint.mjs`（本地 `npm run lint:all`）与 CI 静态检查 job；
   CI 的 checkout 需要完整历史（`fetch-depth: 0`）。
6. 文档同步：`AGENTS.md` 与 `docs/MAINTAINER_GUIDE.md` 标注「已由脚本守」。

## 非目标

- 不检查 CHANGELOG 内容质量（分类是否正确、措辞是否清楚）
- 不检查已发布段落的**删除/修改**（本次只堵「新增错位」这一真实事故形态）
- 不改变发布流程本身

## 验收标准

- [ ] 未发布段落新增条目 → 退出 0
- [ ] 已发布日期段落新增条目 → 退出 1，文案含行号/段落/该行内容/修复指引
- [ ] 发布提交（新增 `## [X.Y.Z] - 日期]` 标题及其内容）→ 退出 0
- [ ] 多个段落、多个插入点同时存在时全部列出
- [ ] 找不到 base / 非 git 目录 → 明确跳过，不报假成功
- [ ] 单元测试覆盖上述分支
- [ ] `npm run lint:all` 包含该项；CI 静态检查 job 跑它
- [ ] 在真实分支上自测：故意把条目插进已发布段落时被拦下

## 约束

- 零新依赖（只用 Node 内置模块）
- 不改 `resources/**`
- 改动提交信息符合约定式提交；PR 正文带 `Closes #659`
