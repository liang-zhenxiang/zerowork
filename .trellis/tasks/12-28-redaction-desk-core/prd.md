# PRD · 脱敏核心：规则检测、方案校验与脱敏替换纯逻辑

子任务：`.trellis/tasks/12-28-redaction-desk-core/`　Issue：#797

## 需求

- 新增 `src/main/daemon/redaction-core.js`（不 import Electron / fs / 模型）：
  - 常量：`REDACTION_MIN_FILES=1`、`REDACTION_MAX_FILES=20`、`REDACTION_MAX_FILE_BYTES=20*1024*1024`、
    `REDACTION_MAX_TEXT_CHARS=500_000`、`REDACTION_MAX_HITS_PER_FILE=500`、`REDACTION_MAX_CUSTOM_TERMS=50`、
    `REDACTION_MIN_CUSTOM_TERM_CHARS=2`、`REDACTION_MAX_CUSTOM_TERM_CHARS=50`、
    `REDACTION_MAX_PROFILE_NAME=60`、`REDACTION_MAX_PROFILE_DESCRIPTION=200`、
    `REDACTION_MAX_FILE_NAME_CHARS=100`；`REDACTION_CATEGORIES`（id / label / token / description，顺序固定：
    email 邮箱 `[邮箱]`、phone 手机号 `[手机号]`、id_card 身份证号 `[身份证号]`、bank_card 银行卡号 `[银行卡号]`、
    ip IP地址 `[IP地址]`、url 网址 `[网址]`；custom 自定义词 token `[自定义词]`）；`REDACTION_REASONS` 闭集
  - `normalizeRedactionProfile(input)`：name（必填 ≤60）、description（≤200）、categories（0–6 个合法且去重）、
    customTerms（≤50 条、逐项 trim 后 2–50 字、去重、按大小写不敏感判重）；categories 与 customTerms 至少一项非空；
    返回 `{ ok:true, profile }` 或 `{ ok:false, reason, message }`
  - `findRedactionHits(text, profile)`：返回 `{ hits, truncated }`；每项 `{ index, category, label, token, start, end,
    text }`（index 从 0 连续编号）；检测细节：
    - `email`：ASCII 邮箱格式 + 边界（不与前后字母数字 `._%+-` 相连）
    - `phone`：中国大陆 11 位手机号 `1[3-9]\d{9}`（可带可选 `+86` / `86` 前缀），前后不能是数字
    - `id_card`：18 位 `\d{17}[\dXx]`，按 GB 11643 权重与校验码映射验证；前后不能是数字 / 字母
    - `bank_card`：去空格 / 连字符后的 16–19 位数字，Luhn 校验通过；前后不能是数字；与身份证同区间时按重叠规则
      保留更长 / 优先级更高的命中
    - `ip`：IPv4 四段 0–255，前后不能是数字或点
    - `url`：`http://` / `https://` 开头到空白或中英文引号 / 括号 / 句读之前；不吞后续中文标点
    - `custom`：自定义词字面匹配、大小写不敏感、非重叠全部出现
    - 重叠合并：按 start 升序、end 降序（更长优先），同长度按类别顺序；跳过与已选区间重叠的命中；
      同一区间不重复；超过 500 条截断并置 `truncated:true`
  - `applyRedaction(text, hits, resolveAction?)`：`resolveAction(hit)` 返回 `"redact"` 或 `"keep"`（默认全部脱敏）；
    按 start 顺序把脱敏命中替换为 `hit.token`，保留命中原文不动；返回 `{ text, redactedCount, keptCount }`；
    空文本 / 无命中原样返回
  - `buildHitContext(text, hit, radius=24)`：返回前后片段（换行折叠、边界裁剪）用于界面展示
  - `buildRedactionFileName({ originalName, now, taken })`：`脱敏-<原主名>-YYYYMMDD-HHmm.<原扩展名>`；
    清理非法字符 / 控制字符、Windows 保留名加 `_`、空主名回落「文件」、总长 ≤100、保留合法扩展名，
    重名大小写不敏感追加 `（2）`…（上限兜底防死循环）
- 新增 `tests/unit/redaction-desk-core.test.mjs` 覆盖全部类别、校验码与边界、重叠、自定义词、方案校验、
  替换、上下文、文件名清理与重名

## 验收

- [ ] `npx vitest run tests/unit/redaction-desk-core.test.mjs`、`npm run check:unicode`、
      `npm run lint:all`（本机 Docker 不可用导致的 zizmor 除外）通过
- [ ] 模块无 Electron / fs / 模型依赖

## 入手位置

- 新增 `src/main/daemon/redaction-core.js`、`tests/unit/redaction-desk-core.test.mjs`
- 参考 `extract-core.js` / `review-core.js` 的 reason 闭集与文件名清理；空白处理可复用 `extract-core.js`

## 难度

中等（适合首次贡献）
