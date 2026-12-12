/**
 * `scripts/check-changelog-sections.mjs` 的单元测试。
 *
 * 守的是 2026-12 连续发生两次的真实事故：#654 / #657 把新条目插进了
 * 已发布的 `[0.36.0]` 段落（第二次直接让 beta 发布说明漏条目）。
 *
 * 纯函数测试钉住判定规则；CLI 测试用临时 git 仓库钉住退出码与诊断文案。
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
	findViolations,
	parseAddedLines,
	parseSections,
} from "../../scripts/check-changelog-sections.mjs";

const SCRIPT = fileURLToPath(new URL("../../scripts/check-changelog-sections.mjs", import.meta.url));
const roots = [];

afterEach(() => {
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SAMPLE = `# 变更日志

## [Unreleased]

### 新增
- 未发布条目

## [0.36.0] - 2026-12-09

### 新增
- 已发布条目 A
- 已发布条目 B

## [0.35.0] - 2026-12-08

### 新增
- 更早条目
`;

function lineOf(text, needle) {
	const index = text.split("\n").findIndex((line) => line.includes(needle));
	expect(index).toBeGreaterThanOrEqual(0);
	return index + 1;
}

describe("parseSections", () => {
	it("区分 Unreleased 与带日期的已发布段落", () => {
		const sections = parseSections(SAMPLE);
		expect(sections.map((item) => item.label)).toEqual(["Unreleased", "0.36.0", "0.35.0"]);
		expect(sections.map((item) => item.released)).toEqual([false, true, true]);
	});

	it("段落范围止于下一个标题前一行", () => {
		const sections = parseSections(SAMPLE);
		const released = sections.find((item) => item.label === "0.36.0");
		const body = SAMPLE.split("\n").slice(released.start - 1, released.end);
		expect(body.slice(1).some((line) => line.startsWith("## ["))).toBe(false);
		expect(body.join("\n")).toContain("已发布条目 B");
	});
});

describe("parseAddedLines", () => {
	it("只取工作区侧新增行，删除行不占新行号", () => {
		const diff = [
			"@@ -10,0 +11,2 @@",
			"+- 插入一",
			"+- 插入二",
			"@@ -20,1 +22,1 @@",
			"-旧行",
			"+新行",
		].join("\n");
		expect([...parseAddedLines(diff)].sort((a, b) => a - b)).toEqual([11, 12, 22]);
	});

	it("忽略文件头与 hunk 之外的文本", () => {
		const diff = ["--- a/CHANGELOG.md", "+++ b/CHANGELOG.md", "+不属于任何 hunk"].join("\n");
		expect(parseAddedLines(diff).size).toBe(0);
	});
});

describe("findViolations", () => {
	it("Unreleased 段落允许新增", () => {
		const added = new Set([lineOf(SAMPLE, "未发布条目")]);
		expect(findViolations(SAMPLE, added)).toEqual([]);
	});

	it("已发布日期段落新增会被拦下，并带行号与段落名", () => {
		const line = lineOf(SAMPLE, "已发布条目 A");
		const violations = findViolations(SAMPLE, new Set([line]));
		expect(violations).toHaveLength(1);
		expect(violations[0]).toMatchObject({ line, label: "0.36.0" });
		expect(violations[0].text).toContain("已发布条目 A");
	});

	it("多个已发布段落、多个插入点全部列出", () => {
		const added = new Set([lineOf(SAMPLE, "已发布条目 A"), lineOf(SAMPLE, "更早条目")]);
		const labels = findViolations(SAMPLE, added).map((item) => item.label);
		expect(labels).toEqual(["0.36.0", "0.35.0"]);
	});

	it("标题行本身是新增的版本段落放行（发布提交）", () => {
		const released = `## [0.37.0] - 2026-12-10\n\n### 新增\n- 归档条目\n`;
		const headingLine = 1;
		expect(findViolations(released, new Set([headingLine, 4]))).toEqual([]);
	});
});

/** 建一个只有 CHANGELOG.md 的临时 git 仓库，返回目录与基线提交。 */
function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "zw-changelog-guard-"));
	roots.push(dir);
	const run = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
	run("init", "-q");
	run("config", "user.name", "fixture");
	run("config", "user.email", "fixture@example.com");
	writeFileSync(join(dir, "CHANGELOG.md"), SAMPLE, "utf8");
	run("add", "CHANGELOG.md");
	run("commit", "-q", "-m", "chore: fixture");
	const base = run("rev-parse", "HEAD");
	return { dir, base };
}

function runScript(dir, args = []) {
	return spawnSync(process.execPath, [SCRIPT, ...args], {
		cwd: dir,
		env: { ...process.env, CHECK_CHANGELOG_ROOT: dir, NO_COLOR: "1" },
		encoding: "utf8",
	});
}

function rewrite(dir, transform) {
	const file = join(dir, "CHANGELOG.md");
	writeFileSync(file, transform(SAMPLE), "utf8");
}

describe("命令行行为", () => {
	it("没有 CHANGELOG 改动时通过", () => {
		const { dir, base } = fixture();
		const result = runScript(dir, ["--base", base]);
		expect(result.status).toBe(0);
		expect(result.stdout).toContain("没有 CHANGELOG 改动");
	});

	it("向 Unreleased 新增条目时通过", () => {
		const { dir, base } = fixture();
		rewrite(dir, (text) => text.replace("- 未发布条目", "- 未发布条目\n- 另一条待发布"));
		const result = runScript(dir, ["--base", base]);
		expect(result.status).toBe(0);
		expect(result.stdout).toContain("没有写进已发布版本段落");
	});

	it("向已发布日期段落新增条目时退出 1，并给出改法", () => {
		const { dir, base } = fixture();
		rewrite(dir, (text) => text.replace("- 已发布条目 A", "- 已发布条目 A\n- 临时测试条目"));
		const result = runScript(dir, ["--base", base]);
		expect(result.status).toBe(1);
		expect(result.stdout).toContain("[0.36.0]");
		expect(result.stdout).toContain("临时测试条目");
		expect(result.stdout).toContain("[Unreleased]");
	});

	it("发布提交把 Unreleased 改成带日期的版本段时放行", () => {
		const { dir, base } = fixture();
		rewrite(dir, (text) => text.replace("## [Unreleased]", "## [0.37.0] - 2026-12-12"));
		const result = runScript(dir, ["--base", base]);
		expect(result.status).toBe(0);
	});

	it("指定的 base 不存在时明确跳过，不制造假成功也不假红", () => {
		const { dir } = fixture();
		const result = runScript(dir, ["--base", "no-such-ref"]);
		expect(result.status).toBe(0);
		expect(result.stdout).toMatch(/^SKIP:/m);
		expect(result.stdout).toContain("未验证");
	});
});
