# 技术设计 · CHANGELOG 已发布段落守卫

## 数据流

```
git diff --unified=0 <base>...HEAD -- CHANGELOG.md
        │
        ├─ parseAddedLines(diff) → HEAD 侧新增行号集合
        └─ readFileSync(HEAD 的 CHANGELOG.md)
                 │
                 └─ parseSections(text) → [{ start, end, label, released }]
                          │
                          └─ 每个新增行号 → 所属段落
                               ├─ [Unreleased] → 放行
                               ├─ 已发布段落，标题行未新增 → 违规
                               └─ 已发布段落，标题行也是新增 → 放行（发布提交）
```

## 关键判定

### 段落识别

- 标题正则：`/^## \[([^\]]+)\](?:\s+-\s+(\d{4}-\d{2}-\d{2}))?\s*$/`
- 有日期 → `released: true`（已发布）
- `Unreleased` 或无日期 → `released: false`
- 段落范围：标题行到下一个 `## [` 前一行（或文件末尾）

### 新增行解析

`--unified=0` 的 hunk 头形如 `@@ -10,2 +10,3 @@`。只跟踪 `+` 开头的
新行（排除 `+++` 文件头），`+` 侧行号从 `+c` 起递增；`-` 行不占新行号。
上下文行（` ` 开头）也递增新行号（防御性处理，虽然 `-U0` 通常没有）。

### 「新引入段落」放行

若某已发布段落的**标题行本身在新增行集合里**，说明这是发布提交新建的
版本段（`[Unreleased]` → `[X.Y.Z] - 日期`），整段放行。这是唯一允许在
已发布段落新增内容的场景。

### base 解析与跳过

优先级：`--base <ref>` → 环境变量 `CHANGELOG_BASE` → `origin/main`。

以下情况输出 `SKIP` 并退出 0，但文案必须说明「未验证」：
- 不在 git 仓库内
- base ref 不存在
- `git merge-base` 失败

不用 `git diff base...HEAD` 的对称差，显式先算 merge-base，便于诊断。

## 退出码与输出

- 通过：`OK`，退出 0
- 违规：逐条列出 `CHANGELOG.md:<行号> <段落> :: <内容>`，附修复指引，退出 1
- 跳过：`SKIP: <原因>`，退出 0

## 集成点

- `scripts/lint.mjs`：在其他项目检查之后、工作流检查之前加一项，
  用 `process.execPath` 调用；需要把「跳过」如实计入 skipped 而不是 passed。
  由于脚本自身以退出码 0 表示 SKIP，`runCheck` 会误记为通过 ——
  因此 lint.mjs 里用 `spawnSync` 捕获 stdout，看到 `SKIP:` 前缀时改记跳过。
- `.github/workflows/ci.yml` 静态检查 job 的 checkout 加 `fetch-depth: 0`，
  保证 `origin/main` 可解析。

## 取舍与被否方案

- **在 CHANGELOG 里加机器可读标记**：改动历史文件格式，且发布流程要同步，
  成本大于收益。
- **只检查「已发布段落是否被改动」而不区分新增/删除**：会把发布提交的
  段落搬移误判为违规，需要复杂豁免。
- **用 git blame 判断行是否属于已发布版本**：依赖历史重写与 squash 合并后
  的提交形态，不稳定。
