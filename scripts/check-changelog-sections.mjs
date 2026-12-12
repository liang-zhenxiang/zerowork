#!/usr/bin/env node
/**
 * check-changelog-sections.mjs —— 禁止向「已发布版本」的 CHANGELOG 段落新增内容
 *
 * 为什么需要它：同一类错误已经连续发生两次。
 *
 *   · #654 把「空间组双击切换工作区」插进已发布的 [0.36.0]
 *   · #657 把「空间管理快捷入口」再次插进 [0.36.0]，
 *     直接导致 v0.38.0-beta.2 的发布说明漏掉这条用户可感知改动
 *
 * 根因固定：版本刚发布时 [Unreleased] 是空壳，按「第一个 ### 新增」定位锚点，
 * 命中的是**上一个已发布版本**的同名分类。规则写在文档里靠人记，已经证明不可靠。
 *
 * 判定方式：取 base 到工作区的 CHANGELOG.md diff，把每一条新增行映射到它在
 * 当前文件里所属的 `## [...]` 段落：
 *
 *   · [Unreleased]                  → 允许
 *   · 带日期的版本段落              → 拒绝（历史记录被事后改写）
 *   · 标题行本身也是新增的版本段落  → 允许（发布提交把 Unreleased 归档）
 *
 * 用法：
 *   node scripts/check-changelog-sections.mjs
 *   node scripts/check-changelog-sections.mjs --base origin/main
 *   CHANGELOG_BASE=origin/main node scripts/check-changelog-sections.mjs
 *
 * 退出码：0 通过或明确跳过，1 发现违规。
 * 跳过时 stdout 以 `SKIP:` 开头 —— 调用方（scripts/lint.mjs）据此把该项
 * 记成「跳过」而不是「通过」。
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** 只给单测用：让脚本在一份临时 git 夹具里跑。 */
const ROOT = process.env.CHECK_CHANGELOG_ROOT
	? path.resolve(process.env.CHECK_CHANGELOG_ROOT)
	: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const CHANGELOG = 'CHANGELOG.md';
const HEADING = /^## \[([^\]]+)\](?:\s+-\s+(\d{4}-\d{2}-\d{2}))?\s*$/;

const USE_COLOR = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code, text) => (USE_COLOR ? `\u001b[${code}m${text}\u001b[0m` : text);
const green = (t) => paint('32', t);
const red = (t) => paint('31', t);
const yellow = (t) => paint('33', t);
const dim = (t) => paint('2', t);

/**
 * 把 CHANGELOG 切成段落。start/end 都是 1-based 行号，闭区间。
 * released 只看标题是否带日期 —— `[Unreleased]` 与任何无日期标题都不算已发布。
 */
export function parseSections(text) {
	const lines = text.split(/\r?\n/);
	const sections = [];
	for (let index = 0; index < lines.length; index += 1) {
		const match = HEADING.exec(lines[index]);
		if (!match) continue;
		if (sections.length > 0) sections[sections.length - 1].end = index;
		sections.push({
			label: match[1],
			date: match[2] ?? null,
			released: Boolean(match[2]),
			start: index + 1,
			end: lines.length,
		});
	}
	return sections;
}

/**
 * 从 `git diff --unified=0` 的输出里取出「工作区侧新增行」的 1-based 行号。
 * 删除行不占新行号；上下文行占（-U0 通常没有，但按 diff 规范处理）。
 */
export function parseAddedLines(diff) {
	const added = new Set();
	let newLine = 0;
	for (const line of diff.split(/\r?\n/)) {
		const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
		if (hunk) {
			newLine = Number(hunk[1]);
			continue;
		}
		if (newLine === 0) continue;
		if (line.startsWith('+++') || line.startsWith('---')) continue;
		if (line.startsWith('+')) {
			added.add(newLine);
			newLine += 1;
		} else if (line.startsWith(' ')) {
			newLine += 1;
		}
	}
	return added;
}

/** 把新增行映射到段落，返回落在「既有已发布段落」里的违规项。 */
export function findViolations(text, addedLines) {
	const lines = text.split(/\r?\n/);
	const sections = parseSections(text);
	const violations = [];
	for (const line of [...addedLines].sort((a, b) => a - b)) {
		const section = sections.find((item) => line >= item.start && line <= item.end);
		if (!section || !section.released) continue;
		// 标题行本身是新增的 → 发布提交新建的版本段，整段放行
		if (addedLines.has(section.start)) continue;
		violations.push({
			line,
			label: section.label,
			text: (lines[line - 1] ?? '').trim(),
		});
	}
	return violations;
}

function git(args) {
	return execFileSync('git', args, {
		cwd: ROOT,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
	}).trim();
}

function canResolve(ref) {
	try {
		git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
		return true;
	} catch {
		return false;
	}
}

function skip(reason) {
	process.stdout.write(`SKIP: ${reason}\n`);
	return 0;
}

function main(argv = process.argv.slice(2)) {
	const baseFlag = argv.indexOf('--base');
	const explicitBase = baseFlag >= 0 ? argv[baseFlag + 1] : undefined;
	const candidates = [explicitBase, process.env.CHANGELOG_BASE, 'origin/main', 'main'].filter(Boolean);

	process.stdout.write('\nCHANGELOG 已发布段落检查\n');

	let base;
	for (const candidate of candidates) {
		if (canResolve(candidate)) {
			base = candidate;
			break;
		}
		if (candidate === explicitBase) {
			return skip(`指定的 base「${candidate}」不存在，未验证`);
		}
	}
	if (!base) return skip('找不到可用的 base（origin/main / main 都不存在），未验证');

	let mergeBase;
	try {
		mergeBase = git(['merge-base', base, 'HEAD']);
	} catch {
		return skip(`无法计算 ${base} 与 HEAD 的 merge-base，未验证`);
	}

	let diff;
	try {
		// 不接 HEAD：这样工作区里尚未提交的 CHANGELOG 改动也会被检查。
		diff = execFileSync('git', ['diff', '--unified=0', mergeBase, '--', CHANGELOG], {
			cwd: ROOT,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
		});
	} catch {
		return skip('git diff 执行失败，未验证');
	}

	if (diff.trim() === '') {
		process.stdout.write(`  ${green('✓')} 没有 CHANGELOG 改动（base: ${base}）\n`);
		return 0;
	}

	let text;
	try {
		text = readFileSync(path.join(ROOT, CHANGELOG), 'utf8');
	} catch {
		return skip(`${CHANGELOG} 读不到，未验证`);
	}

	const addedLines = parseAddedLines(diff);
	const violations = findViolations(text, addedLines);

	if (violations.length === 0) {
		process.stdout.write(`  ${green('✓')} 新增内容没有写进已发布版本段落（base: ${base}）\n`);
		return 0;
	}

	process.stdout.write(`  ${red(`✗ 发现 ${violations.length} 处新增内容写进了已发布版本段落：`)}\n`);
	for (const item of violations) {
		process.stdout.write(`    ${CHANGELOG}:${item.line}  [${item.label}]  ${item.text}\n`);
	}
	process.stdout.write(
		`\n${yellow('修复：')}新条目请写到 ${green('[Unreleased]')} 的对应分类下；\n` +
			dim('  已发布段落是历史记录，发布时才由发布流程把 [Unreleased] 整体归档。\n'),
	);
	return 1;
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) process.exit(main());
