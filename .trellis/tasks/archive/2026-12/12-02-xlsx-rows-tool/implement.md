# 执行清单：#541

- [x] `doc-edits.js`：xlsx 建议支持 op 形态（build/parse/summarize/apply 路由）
- [x] `xlsx-edit-rows-tool.js`：参数校验、建议生成、直接写回三道闸、回执
- [x] `session-files.js`：两会话注册 + applyDocEdit 已按 kind 路由（xlsx 内部再按形态）
- [x] `command-exec.js`：MUTATING + 子代理注册
- [x] `resources/modes/craft.md`：工具清单
- [x] 单测：参数、建议、直接写回、接受、旧建议兼容
- [ ] 反向验证：去掉哈希守卫 → 原文变过用例红
- [ ] `npm test`、`lint:all`、`check:unicode`、`check:renderer-assets`
- [ ] PR（Closes #541）
