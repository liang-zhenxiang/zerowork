# PRD：pptx 修订端到端与文档（#562）

## 背景

引擎、工具、工作台都已就位，但还缺真实 Electron 链路的证明与用户文档：
模型调用 → 建议 → 接受 → 只有目标页变化 → 版本还原；跨 run 拒绝且文件不变。

## 目标

1. e2e（`gui-doc-edit-base.mjs`）：
   - mock 调用 `pptx_replace` → `kind:"pptx"` 建议出现、原文件不变；
   - 工作台显示页码与前后对照；接受后目标页文字变化、其它幻灯片与 zip 条目不变；
   - 文件历史可逐字节还原；
   - 跨 run 目标直接写回被拒绝，原文件不变。
2. 夹具：`tests/fixtures/pptx/inspect_pptx.py`（保真清单：zip sha + 每页 a:t 文本）。
3. 文档：`docs/USAGE.md` 的修订模式补 pptx 小节；删除「pptx 仍未支持」的旧说明；
   ADR-0004 的验收段与实际测试对齐。

## 非目标

- 引擎 / 工具 / UI 的实现改动。

## 验收

- [ ] e2e 新用例在真实 Electron 下通过并留截图
- [ ] 保真清单证明只有目标 slide 变
- [ ] 版本还原字节一致
- [ ] 跨 run 拒绝且文件不变
- [ ] `npm test`、`lint:all`、`check:unicode`、`npm run build`
