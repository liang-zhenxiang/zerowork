# PRD：CI runner 分配失败的可诊断与重试（#550）

## 背景

macOS hosted runner 偶尔分配失败：GUI job 在约 15 分钟整被取消，`runner_name`
为空，日志接口返回 `BlobNotFound`。`CI 总览` 只能看到 `cancelled`，与真实测试
失败长得一样，维护者要逐次排除。2026-12-02 的归档 PR #548 因此连续重试 3 次。

## 目标

1. `CI 总览` 在 GUI job 结果为 `cancelled` 时输出一条提示：先看 runner 是否分配，
   并指向维护指南的判据。
2. `docs/MAINTAINER_GUIDE.md` 的「CI 突然全红」补一条可执行判据：
   - `gh api repos/.../actions/jobs/<id>` 的 `runner_name` 为空 + 约 15 分钟 + `BlobNotFound` ⇒ runner 未分配；
   - 用 `gh run rerun <run-id> --failed` 重试；
   - runner_name 非空或日志里有断言失败 ⇒ 真实回归，重试无效。
3. 明确「不要用管理员合并绕过门禁」。

## 非目标

- workflow 级自动重试（需要 `workflow_run` + 写 token，先评估；本次用可诊断 + 手动重试）。
- 修改 `gui-tests` 的超时或平台。

## 验收

- [ ] `CI 总览` 对 `cancelled` 给出可操作提示（本地脚本可读）
- [ ] 维护指南有判据、命令与「什么情况下重试无效」
- [ ] `lint:all` / `check:unicode` 通过
