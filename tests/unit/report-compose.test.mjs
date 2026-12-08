/**
 * 成稿合成（#618）单测：HTML 渲染、文件名安全、重名、失败回滚与产物标记。
 *
 * 引擎用注入的 `convert` 替代：这里验的是「草稿 → 目标文件 → 状态/审计」，
 * 真实 python 转换由 e2e 负责。
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildReportDraft, readReportDraft, saveReportDraft } from "../../src/main/daemon/report-drafts.js";
import {
	composeReportDraft,
	escapeHtml,
	renderReportHtml,
	safeTitle,
	uniqueDocxPath,
} from "../../src/main/daemon/report-compose.js";

let roots = [];

function tempDir(prefix = "zerowork-report-compose-") {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of roots) rmSync(dir, { recursive: true, force: true });
	roots = [];
});

function source(id, name) {
	return {
		id,
		path: `/ws/${name}`,
		name,
		ext: ".md",
		bytes: 100,
		chars: 200,
		truncated: false,
		sha256: "a".repeat(64),
		excerpt: "摘要",
	};
}

function makeDraft(overrides = {}) {
	return buildReportDraft({
		goal: "整理 Q4 复盘",
		template: "analysis",
		sources: [source("s1", "Q4.md"), source("s2", "客户.txt")],
		sections: [
			{
				heading: "结论",
				points: [
					{
						text: "营收 <b>增长</b> 12%",
						sourceIds: ["s1"],
						evidence: [{ sourceId: "s1", quote: "Q4 营收增长 12%" }],
					},
				],
			},
			{
				heading: "下一步",
				points: [
					{
						text: "提升交付速度",
						sourceIds: ["s2", "s1"],
						evidence: [{ sourceId: "s2", quote: "客户最关心交付速度" }],
					},
				],
			},
		],
		sessionId: "sess-compose",
		at: 1_700_000_000_000,
		...overrides,
	});
}

function setup() {
	const cwd = tempDir("zerowork-compose-ws-");
	const reports = tempDir("zerowork-compose-reports-");
	const draft = makeDraft();
	saveReportDraft(draft, { dir: reports });
	return { cwd, reports, draft };
}

function baseOptions(ctx, overrides = {}) {
	const audits = [];
	const writes = [];
	return {
		cwd: ctx.cwd,
		reportsDir: ctx.reports,
		engineDir: "/engine/docx",
		now: () => 1_700_000_000_000,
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

describe("HTML 渲染", () => {
	it("转义模型文本，包含章节、来源行与附录", () => {
		const draft = makeDraft();
		const html = renderReportHtml({ draft, cwd: "/ws", now: 1_700_000_000_000 });
		expect(html).toContain("营收 &lt;b&gt;增长&lt;/b&gt; 12%");
		expect(html).not.toContain("<b>增长</b>");
		expect(html).toContain("<h2>结论</h2>");
		expect(html).toContain("<h2>下一步</h2>");
		expect(html).toContain("来源：Q4.md");
		expect(html).toContain("来源：客户.txt、Q4.md");
		expect(html).toContain("资料来源");
		expect(html).toContain("Q4.md（Q4.md，100 字节）");
		expect(html).toContain("分析报告");
	});

	it("三套模板都产出可转换的 HTML", () => {
		for (const template of ["brief", "weekly", "analysis"]) {
			const html = renderReportHtml({ draft: makeDraft({ template }), cwd: "/ws" });
			expect(html).toContain("<!DOCTYPE html>");
			expect(html).toContain("资料来源");
		}
	});

	it("证据摘录：按章节列引文与来源；无证据不生成", () => {
		const withEvidence = renderReportHtml({ draft: makeDraft(), cwd: "/ws" });
		expect(withEvidence).toContain("附：证据摘录");
		expect(withEvidence).toContain("“Q4 营收增长 12%” —— Q4.md");
		expect(withEvidence).toContain("“客户最关心交付速度” —— 客户.txt");
		const without = makeDraft({
			sections: [{ heading: "结论", points: [{ text: "x", sourceIds: ["s1"], evidence: [] }] }],
		});
		expect(renderReportHtml({ draft: without, cwd: "/ws" })).not.toContain("附：证据摘录");
	});

	it("证据引文过长截断到 200 字", () => {
		const quote = "长".repeat(250);
		const draft = makeDraft({
			sections: [{ heading: "结论", points: [{ text: "x", sourceIds: ["s1"], evidence: [{ sourceId: "s1", quote }] }] }],
		});
		const html = renderReportHtml({ draft, cwd: "/ws" });
		expect(html).toContain(`${"长".repeat(200)}…`);
		expect(html).not.toContain("长".repeat(250));
	});

	it("escapeHtml 覆盖五个字符", () => {
		expect(escapeHtml(`<&>"'`)).toBe("&lt;&amp;&gt;&quot;&#39;");
	});
});

describe("文件名", () => {
	it("清掉非法字符、截断、空标题退回成稿", () => {
		expect(safeTitle(`Q4/复盘: "结论"?`)).toBe("Q4 复盘 结论");
		expect(safeTitle("x".repeat(80))).toHaveLength(60);
		expect(safeTitle("")).toBe("成稿");
		expect(safeTitle("///")).toBe("成稿");
	});

	it("重名依次追加（成稿 2）（成稿 3）", () => {
		const cwd = tempDir();
		expect(uniqueDocxPath(cwd, "复盘")).toBe(join(cwd, "复盘.docx"));
		writeFileSync(join(cwd, "复盘.docx"), "x");
		expect(uniqueDocxPath(cwd, "复盘")).toBe(join(cwd, "复盘（成稿 2）.docx"));
		writeFileSync(join(cwd, "复盘（成稿 2）.docx"), "x");
		expect(uniqueDocxPath(cwd, "复盘")).toBe(join(cwd, "复盘（成稿 3）.docx"));
	});
});

describe("生成", () => {
	it("成功：产出 docx、草稿标记 composed、审计不含正文、临时 HTML 清理", async () => {
		const ctx = setup();
		const options = baseOptions(ctx);
		const receipt = await composeReportDraft(ctx.draft.id, options);
		expect(receipt).toMatchObject({
			type: "report_compose_result",
			path: join(ctx.cwd, "整理 Q4 复盘.docx"),
			bytes: 10,
			sectionCount: 2,
			sourceCount: 2,
		});
		expect(readFileSync(receipt.path, "utf8")).toBe("DOCX-BYTES");
		expect(readReportDraft(ctx.draft.id, { dir: ctx.reports })).toMatchObject({
			status: "composed",
			composedPath: receipt.path,
		});
		expect(options.audits).toHaveLength(1);
		expect(options.audits[0]).toMatchObject({ category: "file", outcome: "allowed" });
		expect(options.audits[0].detail).not.toContain("营收");
		expect(readdirSync(ctx.cwd).filter((name) => name.endsWith(".html"))).toEqual([]);
		expect(options.writes[0]).toMatchObject({
			python: "/venv/python",
			engineDir: "/engine/docx",
			outputPath: receipt.path,
		});
	});

	it("重名不覆盖：第二次生成追加（成稿 2）", async () => {
		const ctx = setup();
		const options = baseOptions(ctx);
		const first = await composeReportDraft(ctx.draft.id, options);
		const second = await composeReportDraft(ctx.draft.id, options);
		expect(first.path).toBe(join(ctx.cwd, "整理 Q4 复盘.docx"));
		expect(second.path).toBe(join(ctx.cwd, "整理 Q4 复盘（成稿 2）.docx"));
		expect(readFileSync(first.path, "utf8")).toBe("DOCX-BYTES");
		expect(readFileSync(second.path, "utf8")).toBe("DOCX-BYTES");
	});

	it("运行时未就绪：草稿保持 draft、不调用引擎、错误可诊断", async () => {
		const ctx = setup();
		let converted = 0;
		const options = baseOptions(ctx, {
			ensure: async () => ({ status: "missing", phase: "not-installed", error: "没有 python" }),
			convert: async () => {
				converted += 1;
			},
		});
		const error = await capture(composeReportDraft(ctx.draft.id, options));
		expect(error.message).toContain("内置运行时");
		expect(converted).toBe(0);
		expect(readReportDraft(ctx.draft.id, { dir: ctx.reports }).status).toBe("draft");
		expect(options.audits[0]).toMatchObject({ category: "file", outcome: "failed" });
	});

	it("引擎失败：不留半成品、草稿保持 draft", async () => {
		const ctx = setup();
		const options = baseOptions(ctx, {
			convert: async () => {
				throw new Error("引擎拒绝");
			},
		});
		const error = await capture(composeReportDraft(ctx.draft.id, options));
		expect(error.message).toContain("引擎拒绝");
		expect(error.message).toContain("草稿仍保留");
		expect(readReportDraft(ctx.draft.id, { dir: ctx.reports }).status).toBe("draft");
		expect(readdirSync(ctx.cwd).filter((name) => name.endsWith(".docx") || name.endsWith(".html"))).toEqual([]);
		expect(options.audits[0]).toMatchObject({ category: "file", outcome: "failed" });
	});

	it("找不到草稿 / 缺工作目录被拒绝", async () => {
		const ctx = setup();
		expect((await capture(composeReportDraft("report-abc-123abc", baseOptions(ctx)))).message).toContain("找不到");
		expect((await capture(composeReportDraft(ctx.draft.id, { ...baseOptions(ctx), cwd: "" }))).message).toContain(
			"工作目录",
		);
	});
});
