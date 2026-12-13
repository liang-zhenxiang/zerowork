/**
 * 文档对照审阅单导出（#669）单测：HTML 转义、确定性、重名编号、失败清理与审计。
 *
 * 引擎用注入的 `convert` 替代：这里验的是「对照记录 → 审阅单 HTML → 目标文件 →
 * 审计」，真实 python 转换由 e2e 负责。
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	buildReviewHtml,
	exportCompareReview,
	uniqueReviewPath,
} from "../../src/main/daemon/doc-compare-export.js";
import {
	appendExplanation,
	buildCompareRecord,
	readCompareRecord,
	saveCompare,
} from "../../src/main/daemon/doc-compare-store.js";

let roots = [];

function tempDir(prefix = "zerowork-doc-compare-export-") {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of roots) rmSync(dir, { recursive: true, force: true });
	roots = [];
});

const COMPARE_ID = "cmp-abc-123abc";
/** 用本地时间构造，断言不受运行机器时区影响。 */
const FIXED_AT = new Date(2023, 10, 14, 9, 30, 0).getTime();

function makeResult() {
	return {
		left: { name: "旧稿 <v1>.md", sha256: "a".repeat(64), size: 120 },
		right: { name: "新稿.md", sha256: "b".repeat(64), size: 130 },
		stats: { added: 1, removed: 1, changed: 1 },
		truncated: true,
		truncatedReason: "paragraph-limit",
		rows: [
			{
				kind: "change",
				left: [{ text: "营收 <1280> 万", kind: "del" }],
				right: [{ text: "营收 <1680> 万", kind: "ins" }],
			},
			{ kind: "delete", left: [{ text: "旧段落", kind: "del" }], right: [] },
			{ kind: "insert", left: [], right: [{ text: "新段落", kind: "ins" }] },
		],
	};
}

function makeRecord() {
	return buildCompareRecord(makeResult(), { id: COMPARE_ID, at: FIXED_AT });
}

function seededDir(withExplanation = false) {
	const dir = tempDir("zerowork-doc-compare-store-");
	saveCompare(makeResult(), { dir, id: COMPARE_ID, at: FIXED_AT });
	if (withExplanation) {
		const appended = appendExplanation(
			COMPARE_ID,
			{
				summary: "这一处把旧的说法改写成了新的说法。",
				citations: [{ hunkId: "h0", side: "left", quote: "营收 <1280> 万" }],
			},
			{ dir, at: FIXED_AT + 1_000 },
		);
		expect(appended.ok).toBe(true);
	}
	return dir;
}

function baseOptions(ctx, overrides = {}) {
	const audits = [];
	const writes = [];
	return {
		cwd: ctx.cwd,
		comparesDir: ctx.comparesDir,
		engineDir: "/engine/docx",
		now: FIXED_AT,
		ensure: async () => ({ status: "ready", python: "/venv/python" }),
		convert: async (req) => {
			writes.push(req);
			writeFileSync(req.outputPath, "DOCX-BYTES");
			return { docxPath: req.outputPath, warnings: [] };
		},
		onAudit: (record) => audits.push(record),
		...overrides,
		audits,
		writes,
	};
}

function capture(promise) {
	return promise.then(
		() => null,
		(error) => error,
	);
}

describe("审阅单 HTML", () => {
	it("标题、来源、统计、逐条变更与截断说明齐全，且全量转义", () => {
		const html = buildReviewHtml(makeRecord(), { now: FIXED_AT });
		expect(html).toContain("<h1>文档对照审阅单</h1>");
		expect(html).toContain("生成时间：2023-11-14 09:30:00");
		expect(html).toContain("对照时间：2023-11-14 09:30:00");
		expect(html).toContain(COMPARE_ID);
		expect(html).toContain("旧稿 &lt;v1&gt;.md");
		expect(html).not.toContain("旧稿 <v1>.md");
		expect(html).toContain("新稿.md");
		expect(html).toContain("120 字节");
		expect(html).toContain("a".repeat(64));
		expect(html).toContain("+1 −1 ~1");
		expect(html).toContain("段落超过 4000 段");
		expect(html).toContain("营收 &lt;1280&gt; 万");
		expect(html).toContain("营收 &lt;1680&gt; 万");
		expect(html).toContain("删除 −");
		expect(html).toContain("新增 +");
		expect(html).toContain("改写 ~");
		expect(html).toContain("本次对照还没有 AI 变更说明。");
	});

	it("有解释时列出 summary、时间与逐字引用", () => {
		const dir = seededDir(true);
		const record = readCompareRecord(COMPARE_ID, { dir });
		const html = buildReviewHtml(record, { now: FIXED_AT + 2_000 });
		expect(html).toContain("这一处把旧的说法改写成了新的说法。");
		expect(html).toContain("h0 · 左侧 · “营收 &lt;1280&gt; 万”");
		expect(html).not.toContain("本次对照还没有 AI 变更说明。");
	});

	it("同一记录重复渲染：除生成时间外逐字一致", () => {
		const record = makeRecord();
		const first = buildReviewHtml(record, { now: FIXED_AT });
		const second = buildReviewHtml(record, { now: FIXED_AT });
		expect(second).toBe(first);
		const later = buildReviewHtml(record, { now: FIXED_AT + 86_400_000 });
		const stripTime = (html) => html.replace(/生成时间：[^·]+/u, "生成时间：…");
		expect(stripTime(later)).toBe(stripTime(first));
	});
});

describe("文件名", () => {
	it("重名依次追加（2）（3），第一份不被覆盖", () => {
		const cwd = tempDir("zerowork-doc-compare-cwd-");
		const first = uniqueReviewPath(cwd);
		expect(first).toBe(join(cwd, "文档对照审阅单.docx"));
		writeFileSync(first, "x");
		const second = uniqueReviewPath(cwd);
		expect(second).toBe(join(cwd, "文档对照审阅单（2）.docx"));
		writeFileSync(second, "x");
		expect(uniqueReviewPath(cwd)).toBe(join(cwd, "文档对照审阅单（3）.docx"));
	});
});

describe("导出", () => {
	it("成功：产出 docx、写允许审计、临时 HTML 清理、返回计数", async () => {
		const ctx = { cwd: tempDir("zerowork-doc-compare-cwd-"), comparesDir: seededDir(false) };
		const options = baseOptions(ctx);
		const receipt = await exportCompareReview(COMPARE_ID, options);
		expect(receipt).toMatchObject({
			type: "doc_compare_export_result",
			path: join(ctx.cwd, "文档对照审阅单.docx"),
			bytes: 10,
			hunkCount: 3,
			explanationCount: 0,
		});
		expect(readFileSync(receipt.path, "utf8")).toBe("DOCX-BYTES");
		expect(options.audits).toHaveLength(1);
		expect(options.audits[0]).toMatchObject({ category: "file", outcome: "allowed" });
		expect(options.audits[0].detail).toContain("文档对照审阅单.docx");
		expect(options.audits[0].detail).toContain("3 个差异块 / 0 条说明");
		expect(options.audits[0].detail).not.toContain("营收");
		expect(readdirSync(ctx.cwd).filter((name) => name.endsWith(".html"))).toEqual([]);
		expect(options.writes[0]).toMatchObject({
			python: "/venv/python",
			engineDir: "/engine/docx",
			outputPath: receipt.path,
		});
	});

	it("重名导出不覆盖：第二次是（2），第一份仍在", async () => {
		const ctx = { cwd: tempDir("zerowork-doc-compare-cwd-"), comparesDir: seededDir(false) };
		const options = baseOptions(ctx);
		const first = await exportCompareReview(COMPARE_ID, options);
		const second = await exportCompareReview(COMPARE_ID, options);
		expect(first.path).toBe(join(ctx.cwd, "文档对照审阅单.docx"));
		expect(second.path).toBe(join(ctx.cwd, "文档对照审阅单（2）.docx"));
		expect(existsSync(first.path)).toBe(true);
		expect(readFileSync(first.path, "utf8")).toBe("DOCX-BYTES");
	});

	it("坏 id：可诊断错误，提示重新对照，不调用引擎", async () => {
		const ctx = { cwd: tempDir("zerowork-doc-compare-cwd-"), comparesDir: seededDir(false) };
		let converted = 0;
		const options = baseOptions(ctx, {
			convert: async () => {
				converted += 1;
			},
		});
		const error = await capture(exportCompareReview("cmp-nope", options));
		expect(error.message).toContain("找不到对照记录");
		expect(error.message).toContain("重新对照");
		expect(converted).toBe(0);
		expect(options.audits).toEqual([]);
	});

	it("运行时未就绪：说明原因、不调用引擎、不留文件", async () => {
		const ctx = { cwd: tempDir("zerowork-doc-compare-cwd-"), comparesDir: seededDir(false) };
		let converted = 0;
		const options = baseOptions(ctx, {
			ensure: async () => ({ status: "missing", phase: "not-installed", error: "没有 python" }),
			convert: async () => {
				converted += 1;
			},
		});
		const error = await capture(exportCompareReview(COMPARE_ID, options));
		expect(error.message).toContain("内置运行时");
		expect(converted).toBe(0);
		expect(options.audits[0]).toMatchObject({ category: "file", outcome: "failed" });
		expect(readdirSync(ctx.cwd)).toEqual([]);
	});

	it("引擎失败：清理临时 HTML、审计失败、不留半成品", async () => {
		const ctx = { cwd: tempDir("zerowork-doc-compare-cwd-"), comparesDir: seededDir(false) };
		const options = baseOptions(ctx, {
			convert: async () => {
				throw new Error("引擎拒绝");
			},
		});
		const error = await capture(exportCompareReview(COMPARE_ID, options));
		expect(error.message).toContain("引擎拒绝");
		expect(error.message).toContain("没有留下半成品");
		expect(readdirSync(ctx.cwd)).toEqual([]);
		expect(options.audits[0]).toMatchObject({ category: "file", outcome: "failed" });
		expect(options.audits[0].detail).not.toContain("营收");
	});
});
