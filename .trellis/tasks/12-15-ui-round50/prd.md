# PRD · 第五十轮十连——「五十轮里程碑：稳定性加固与回归护栏」

任务目录：`.trellis/tasks/12-15-ui-round50/`　分支：`feat/ui-round50`　issue：#680　日期：2026-12-15

## 十项清单（文档与护栏为主，代码轻量）

1. **F1 类名冲突扫描** `scripts/check-class-collisions.mjs`：扫 renderer 内
   `className: "xxx"` 字面量，报告跨组件重复的复合类名（白名单豁免
   task-op-btn 等有意复用的原子类）。
2. **F2 TDZ 前哨** `scripts/check-state-order.mjs`：扫描组件内
   `useState` 声明与后续引用的行号顺序（同一函数内引用先于声明即报错）。
3. **F3 种子规范** `tests/e2e/SEEDS.md`：session/message/custom 三种行的
   形态契约（parentId 链、artifacts_presented 顶层行、user message 必带）。
4. **F4 guard 心跳自动化** `scripts/night-guard.sh`：acquire GO 后自动
   后台心跳循环（30 分钟间隔），release 时 kill。
5. **F5 CI 重试指引** TROUBLESHOOTING 补「BlobNotFound 两连红」节。
6. **F6 changelog 快捷** package.json 加 `check:changelog` script。
7. **F7 种子 helper** `tests/e2e/lib/seeds.mjs`：seedLongSession /
   seedDualWorkspaces / seedLibraryArtifacts 公共函数。
8. **F8 回归套件清单** `tests/e2e/README.md`。
9. **F9 TROUBLESHOOTING 更新**：43-49 轮踩坑补录。
10. **F10 里程碑报告** `docs/MILESTONE-50.md`。

## 验收

护栏脚本对真实仓库跑通（exit 0）；文档就位；全 gates 绿。
