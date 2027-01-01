# 执行清单 · 双语翻译台端到端、文档与 CHANGELOG

- [ ] `tests/e2e/translation-desk.mjs` 覆盖入口、术语表、语言、请求体断言、双语段落、缺失标记、编辑 / 重译、
      筛选、双语 md / docx 导出、重名、越界、损坏文档、无模型、审计 / 会话 / 原文档不变、浅深截图与窄窗
- [ ] `package.json` 接入 `test:gui:translation-desk` 与 `test:gui`
- [ ] `docs/USAGE.md` 新增「双语翻译台」；命令面板动作表补入口
- [ ] 新增 `docs/adr/ADR-0018-translation-desk.md`
- [ ] `CHANGELOG.md` `[Unreleased]` 新增条目；`check:docs`、`check:unicode`、`check:changelog-sections`、`lint:all` 通过
