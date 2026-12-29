# 设计 · 脱敏核心纯逻辑

## 类别与替换 token

| id | 标签 | token | 校验 / 边界 |
| --- | --- | --- | --- |
| `email` | 邮箱 | `[邮箱]` | ASCII 本地段@域名.tld；前后不为 `A-Za-z0-9._%+-` |
| `phone` | 手机号 | `[手机号]` | `1[3-9]\d{9}`（可选 `+86` / `86` 前缀）；前后不为数字 |
| `id_card` | 身份证号 | `[身份证号]` | `\d{17}[\dXx]` + GB 11643 校验码；前后不为数字 / 字母 |
| `bank_card` | 银行卡号 | `[银行卡号]` | 去分隔后 16–19 位 + Luhn；前后不为数字 |
| `ip` | IP 地址 | `[IP地址]` | 四段 0–255；前后不为数字或点 |
| `url` | 网址 | `[网址]` | `https?://` 起，到空白 / 引号 / 括号 / 中英文句读止；不匹配末尾标点 |
| `custom` | 自定义词 | `[自定义词]` | 字面匹配、大小写不敏感、非重叠；2–50 字、最多 50 条 |

- 所有正则都做边界检查，避免命中更长数字串中间（如 18 位身份证里的手机号片段、日期里的数字）。
- 命中的 `start` / `end` 是 JS 字符串 UTF-16 下标；`text` 为原始命中子串。
- 重叠合并：先按 `start` 升序、`end` 降序、类别顺序收集所有候选，再贪心取不重叠区间；因此 URL 整体命中会
  盖住其中的 IP / 邮箱（替换后同样不可见），身份证不会被误标成银行卡。`index` 在合并后从 0 连续编号。
- 单份最多 500 条命中（先到先留），超出 `truncated:true`。

## 方案规范化

- 输入 `{ name, description?, categories?, customTerms? }`；name trim 后必填 ≤60；description trim ≤200；
  categories 为合法 id 数组（去重，顺序按内置顺序或输入顺序规范化）；customTerms 数组每项 trim、
  长度 2–50、去重（大小写不敏感）、最多 50 条。
- categories 与 customTerms 至少一项非空（只有自定义词也可用）。
- 失败 reason：`invalid-profile` / `too-few-categories`? 统一用 `invalid-profile`（字段级 message 说明）
  或细分 `invalid-category` / `invalid-custom-term` / `too-many-custom-terms` / `too-many-categories`，
  由实现保持闭集并写进单测。

## 替换与上下文

- `applyRedaction(text, hits, resolveAction)`：按命中顺序切片拼接；`resolveAction` 缺省返回 `"redact"`；
  非 `"redact"` 一律当 `"keep"`；不修改 `hits`。
- `buildHitContext(text, hit, radius=24)`：取 `hit.start - radius .. hit.end + radius`，把换行 / 连续空白折成
  单空格、trim 后返回 `{ before, match, after }`；越界自动裁剪。
- 文件名：`脱敏-<stem>-YYYYMMDD-HHmm.<ext>`；`ext` 取原扩展名（小写 `.docx/.md/.markdown/.txt`，其它回落 `.txt`）；
  stem 清理 `\\/:*?"<>|` 与控制字符、合并空白、去首尾点 / 空格、Windows 保留名前缀 `_`、空泛回落「文件」；
  总长 ≤100；重名大小写不敏感追加 `（2）`…（taken 支持 Set / 数组 / 函数）。
