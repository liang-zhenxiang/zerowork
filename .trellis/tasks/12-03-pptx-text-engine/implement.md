# 执行清单：#559

- [x] `tests/fixtures/pptx/make_fixtures.py`：生成基本 / 跨 run / 重复文字 / 打乱页码的 pptx
- [x] `resources/pptx-engine/replace_text.py`：页码解析 + 单 `a:t` 定位 + 写回自检
- [x] `src/main/daemon/pptx-patch.js`：请求翻译、契约解析、错误映射
- [x] `tests/unit/pptx-patch.test.mjs`：契约 + 真跑 + 拒绝
- [x] 反向验证：去掉唯一性检查 → multiple-matches 用例红
- [x] `npm test`、`lint:all`、`check:unicode`
- [ ] PR（Closes #559）
