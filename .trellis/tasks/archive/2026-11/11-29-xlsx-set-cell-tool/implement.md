# 执行清单：#515

- [x] `doc-edits.js`：kind:xlsx 常量、build/parse/summarize、applyXlsxProposal
- [x] `xlsx-set-cell-tool.js`：参数校验、建议生成（旧值可选）、直接写回三道闸、回执
- [x] `session-files.js`：用户 / run 两会话注册（含 getPythonStatus 缓存）
- [x] `command-exec.js`：MUTATING + 子代理扩展注册
- [x] `resources/modes/craft.md`：工具清单
- [x] 单测：参数、建议、旧值降级、直接写回顺序与失败中止、接受与哈希守卫
- [x] 反向验证：去掉哈希守卫 → 原文变过用例红
- [x] `npm test`、`lint:all`、`check:unicode`
- [x] PR（Closes #515）
