#!/usr/bin/env node
/**
 * check-class-collisions.mjs —— 扫描 renderer 内跨组件复用的「复合 UI 类名」
 *
 * 为什么需要它（第四十三轮事故）：
 *   auto-row-meta 同时是 LibraryRow 与 AutomationRow 的类名。用「类名 + 文本」
 *   做替换锚点时命中了错误的组件，产生幽灵 DOM 行为。类名是全局命名空间，
 *   语义复合类（auto-* / ex-* / lib-* 这类带组件前缀的）一旦跨组件复用就是隐患。
 *
 * 规则：className 字面量里的每个类名，如果「同时出现在两个不同的组件函数里」
 * 且类名带组件前缀（^[a-z]{2,4}-，如 auto- / ex- / lib- / ss- / fh-），
 * 报告为可疑冲突。纯原子类（active / mini-btn / task-op-btn 等白名单）豁免。
 *
 * 判定「同一组件」：以文件内 `function XxxName(` 的出现位置划分段落。
 * 只扫 src/renderer/src/app.js（当前唯一的大文件组件聚集地）。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const file = join(root, "src", "renderer", "src", "app.js");
const src = readFileSync(file, "utf8");

// 白名单：有意跨组件复用的原子类 / 状态类（不绑定某一组件语义）
const WHITELIST = new Set([
  "active", "is-active", "open", "selected", "mini-btn", "task-op-btn",
  "bar-btn", "bar-spacer", "stat-hint", "settings-foot", "help-group-title",
  "help-group", "ss-bulk-bar", "ss-bulk-count", "snippet-manage-row",
  "snippet-manage-text", "snippet-manage-input", "snippet-manage-list",
  "audit-chip", "audit-time-chips", "empty-keys",
]);

/** 组件段落划分：[start, end) 行区间 + 组件名 */
const lines = src.split("\n");
const components = [];
for (let i = 0; i < lines.length; i++) {
  const m = lines[i].match(/^function ([A-Z]\w+)\(/);
  if (m !== null) components.push({ name: m[1], start: i });
}
const ownerOf = (lineIndex) => {
  let owner = "(module)";
  for (const c of components) {
    if (c.start <= lineIndex) owner = c.name;
    else break;
  }
  return owner;
};

/** 抽取 className: "..." 字面量里的类名 */
const usage = new Map(); // class -> Set(component)
const classNameRe = /className:\s*[`"]([^`"]+)[`"]/g;
let m;
while ((m = classNameRe.exec(src)) !== null) {
  const lineIndex = src.slice(0, m.index).split("\n").length - 1;
  const owner = ownerOf(lineIndex);
  const raw = m[1];
  // 模板串里的 `${...}` 与纯串都拆成 token
  for (const token of raw.split(/\s+/)) {
    const cls = token.replace(/\$\{[^}]*\}/g, "").trim();
    if (cls === "" || cls.includes("${")) continue;
    if (WHITELIST.has(cls)) continue;
    if (!/^[a-z]{2,4}-/.test(cls)) continue; // 只看带前缀的复合类
    if (!usage.has(cls)) usage.set(cls, new Set());
    usage.get(cls).add(owner);
  }
}

const conflicts = [];
for (const [cls, owners] of usage) {
  if (owners.size >= 2) conflicts.push({ cls, owners: [...owners].sort() });
}
conflicts.sort((a, b) => a.cls.localeCompare(b.cls));

/** 基线：既有冲突是历史形态（多数是有意的样式复用），只拦**新增**冲突。
    --update 重新生成基线（审视过输出后再跑）。 */
const baselinePath = join(dirname(fileURLToPath(import.meta.url)), "class-collisions-baseline.json");
const updateMode = process.argv.includes("--update");
const current = Object.fromEntries(conflicts.map((c) => [c.cls, c.owners]));

if (updateMode) {
  writeFileSync(baselinePath, JSON.stringify(current, null, 2) + "\n", "utf8");
  console.log(`基线已更新：${conflicts.length} 个既有复合类冲突（class-collisions-baseline.json）`);
  process.exit(0);
}

let baseline = {};
try {
  baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
} catch {
  baseline = {};
}
const newConflicts = conflicts.filter((c) => !(c.cls in baseline));

console.log("类名冲突扫描（复合类跨组件复用）");
if (newConflicts.length === 0) {
  console.log(`  ✓ 无新增冲突（基线 ${Object.keys(baseline).length} 个既有复用维持不变）`);
} else {
  console.log(`  发现 ${newConflicts.length} 个**新增**的复合类冲突（第四十三轮事故模式）：`);
  for (const c of newConflicts) {
    console.log(`  - ${c.cls} → ${c.owners.join(", ")}`);
  }
  console.log("");
  console.log("处置：如果是有意复用的原子样式，跑 `node scripts/check-class-collisions.mjs --update`");
  console.log("更新基线（先人工审视输出）；如果只是碰巧同名，重命名其中一个，避免锚点替换与样式串扰。");
  process.exit(1);
}
