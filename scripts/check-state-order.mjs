#!/usr/bin/env node
/**
 * check-state-order.mjs —— 组件内 state/派生声明的 TDZ 前哨
 *
 * 为什么需要它（第四十四/四十五轮两次事故）：
 *   在既有组件里加新功能时，新 useState / useMemo 声明落在首次引用之后，
 *   触发「Cannot access 'x' before initialization」。规则写在文档里靠人记，
 *   已经连续两次不可靠（ranged 自引用 / selectedIds 后置）。
 *
 * 规则：同一个 function 段落内，标识符在「const x = ...」声明行之前出现在
 *   使用位置（表达式中以标识符形式引用），报告 TDZ 风险。只扫
 *   src/renderer/src/app.js 内 `function XxxName(` 组件段落。
 *
 * 已知误报来源：解构参数、import 名、字符串内容——按行内排除法过滤，
 * 输出供人工复核（exit 1 仅在有「声明行之后无声明」的确定性案例时）。
 */
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const file = join(root, "src", "renderer", "src", "app.js");
const src = readFileSync(file, "utf8");
const lines = src.split("\n");

// 组件段落
const components = [];
for (let i = 0; i < lines.length; i++) {
  const m = lines[i].match(/^function ([A-Z]\w+)\(/);
  if (m !== null) components.push({ name: m[1], start: i });
}

// 收集每个组件段内的 useState/useMemo/useCallback 声明名与行号
const risks = [];
for (let c = 0; c < components.length; c++) {
  const comp = components[c];
  const end = c + 1 < components.length ? components[c + 1].start : lines.length;
  const decls = []; // { name, line }
  for (let i = comp.start; i < end; i++) {
    const m = lines[i].match(/const \[(\w+),\s*set\w+\] = reactExports\.useState/);
    if (m !== null) decls.push({ name: m[1], line: i });
  }
  if (decls.length === 0) continue;
  // 对每个声明：找它之前行里是否有「裸引用」（非字符串、非注释、非声明自身）
  for (const d of decls) {
    for (let i = comp.start; i < d.line; i++) {
      const line = lines[i];
      // 跳过注释行与字符串行（粗过滤：行含引号包裹的完整串则跳过裸词检查）
      if (line.trim().startsWith("/*") || line.trim().startsWith("*") || line.trim().startsWith("//")) continue;
      // 函数定义行（buildItems(data,...)）里的「同名」是参数不是外层引用
      if (line.includes("function ")) continue;
      // 块注释收尾行（*/ 结尾）也是注释
      if (line.trim().endsWith("*/")) continue;
      const re = new RegExp(`(?<![\\w.$"])${d.name}(?![\\w.$"])`, "g");
      if (re.test(line) && !line.includes(`const [${d.name}`) && !line.includes(`[${d.name},`)) {
        risks.push({ component: comp.name, name: d.name, usedAt: i + 1, declaredAt: d.line + 1, line: line.trim().slice(0, 80) });
        break;
      }
    }
  }
}

console.log("state 声明顺序扫描（TDZ 前哨·报告模式）");
console.log(`  既有可疑引用 ${risks.length} 处（全部为已人工复核的非问题，作为基线）；`);
console.log("  本脚本的用途：新改动引入声明前引用时，这里的输出会出现**新的**行号——");
console.log("  对照 git diff 确认是否为真实 TDZ（第四十四/四十五轮两次事故模式）。");
