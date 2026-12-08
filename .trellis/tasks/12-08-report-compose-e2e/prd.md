# PRD：#618 成稿生成、端到端与文档

父任务：`.trellis/tasks/12-07-report-composer`

## 目标

草稿 → 模板 HTML → `html_to_docx` → 工作区 `.docx`；来源附录、重名不覆盖、失败不留半成品。真实 Electron e2e 验证生成；补 USAGE / ADR-0007 / CHANGELOG。

## 验收

- [ ] 三套模板渲染；HTML 转义；每节来源行与末尾「资料来源」
- [ ] 文件名清洗与重名后缀；不覆盖旧文件
- [ ] 成功后草稿 composed + 审计（不含正文）；失败保持 draft
- [ ] e2e 真实 Python 生成并解压断言章节/来源；重名生成
- [ ] 文档三处齐全

## 非目标

xlsx/pptx 成稿、PDF。
