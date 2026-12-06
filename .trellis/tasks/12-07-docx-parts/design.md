# 技术设计：docx 部件发现与页眉页脚路由（#600）

## 1. 发现规则

- 关系文件：`word/_rels/document.xml.rels`，命名空间
  `http://schemas.openxmlformats.org/package/2006/relationships`。
- 只认 `Type` 以 `/header` 或 `/footer` 结尾的关系；`Target` 相对 `word/` 解析
  （以 `/` 开头则去掉后按包根解析）。
- 顺序 = rels 中出现顺序；去重；不按文件名猜。
- 没有关系文件 / 没有该类关系 → 空列表（调用方给 `missing-part`）。

## 2. 定位：跨部件全局唯一

- 对每个候选部件调用现有的 `inspect_part`（它内部复用 `_locate_paragraph_hit`，
  支持单 run 与同格式跨 run）；
- `not-found` → 继续下一个；`multiple-matches` → 立即以「在该部件里多处命中」
  拒绝；其它错误原样上抛；
- 收集到 0 个命中 → `not-found`；≥2 个部件各有一处 → `multiple-matches`；
- 恰好一个 → 写回该部件（写回仍走 `patch_part` + `write_patched` 的原子纪律）。

## 3. CLI 兼容

- `--location` 默认 `body`；body 时行为完全不变（`--part` 仍可用）。
- header/footer 时不允许再指定非默认 `--part`（避免两个来源打架）。
- 回执新增 `location`；body 也返回 `"location":"body"`，Node 解析可选。

## 4. 测试

- 夹具 `b-table-header-footer.docx`：页眉「内部资料 · 仅供评审」、页脚 PAGE 域。
- 单测覆盖页眉替换、正文/页脚不变、缺页眉、跨页眉重复、Node 契约与参数。
