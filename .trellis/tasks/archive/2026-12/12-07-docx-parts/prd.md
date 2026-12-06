# PRD：docx 部件发现与页眉页脚路由（#600）

## 背景

真实合同与报表里，公司名、项目编号、页码常在页眉 / 页脚；`docx_replace` 只改正文。引擎已支持 `--part`，缺的是部件发现与路由。

## 目标

1. 从 `word/_rels/document.xml.rels` 发现 `Type` 以 `/header`、`/footer` 结尾的关系；
   target 相对 `word/` 解析；按发现顺序返回，不猜文件名。
2. 引擎新增 `--location body|header|footer`（默认 body）：
   - header / footer 在**全部该类部件**里找原文，要求全局唯一；
   - 0 处 → `not-found`；≥2 处 → `multiple-matches`，说明在哪个部件里；
   - 成功回执带实际 `part` 与 `location`。
3. Node 封装透传 location，成功解析与新错误可读。
4. 单测：部件发现、header 唯一命中、跨页眉多处拒绝、没有页眉、关系指向缺失部件。

## 非目标

- 页眉页脚结构编辑；图片 / 域代码 / 页码字段。

## 验收

- [ ] `b-table-header-footer.docx` 的页眉文字可替换，正文/页脚逐字节不变
- [ ] 没有页眉时 `missing-part` 可读
- [ ] 两份页眉都命中同一文字 → `multiple-matches`
- [ ] 正文行为不回归
- [ ] `npm test`、`lint:all`、`check:unicode`
