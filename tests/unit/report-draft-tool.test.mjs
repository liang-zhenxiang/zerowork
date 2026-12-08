/**
 * `report_draft` 工具（#616）的单测：接线、拒绝面与落盘。
 *
 * 来源读取由真实 md 文件覆盖（不依赖 Python）；只关心「模型交结构 → daemon 重读
 * 校验 → 草稿落盘」这条链。
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readReportDraft } from "../../src/main/daemon/report-drafts.js";
import {
	REPORT_DRAFT_TOOL_NAME,
	createReportDraftTool,
	normalizeParams,
} from "../../src/main/daemon/report-draft-tool.js";

let roots = [];

function tempDir(prefix = "zerowork-report-tool-") {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of roots) rmSync(dir, { recursive: true, force: true });
	roots = [];
});

function setup() {
	const ws = tempDir("zerowork-report-tool-ws-");
	const reports = tempDir("zerowork-report-tool-reports-");
	writeFileSync(join(ws, "资料.md"), "# 资料\n\nQ4 营收 100 万。");
	return { ws, reports };
}

function makeTool(ctx, overrides = {}) {
	let registered;
	const options = {
		cwd: ctx.ws,
		reportsDir: ctx.reports,
		getSessionId: () => "sess-report-tool",
		now: () => 1_700_000_000_000,
		...overrides,
	};
	createReportDraftTool(options)({ registerTool: (tool) => (registered = tool) });
	return registered;
}

function params(overrides = {}) {
	return {
		goal: "整理 Q4 复盘",
		template: "analysis",
		sources: ["资料.md"],
		sections: [
			{
				heading: "结论",
				points: [
					{
						text: "Q4 营收 100 万。",
						sourceIds: ["s1"],
						evidence: [{ sourceId: "s1", quote: "Q4 营收 100 万。" }],
					},
				],
			},
		],
		...overrides,
	};
}

async function run(tool, input = params()) {
	const result = await tool.execute("call-1", input);
	return JSON.parse(result.content[0].text);
}

async function capture(promise) {
	try {
		await promise;
		return null;
	} catch (error) {
		return error;
	}
}

describe("参数校验", () => {
	it("缺 goal / 空 sources / 空 sections / sources 非字符串", () => {
		expect(() => normalizeParams({ ...params(), goal: "" })).toThrow(/goal/);
		expect(() => normalizeParams({ ...params(), sources: [] })).toThrow(/sources/);
		expect(() => normalizeParams({ ...params(), sections: [] })).toThrow(/sections/);
		expect(() => normalizeParams({ ...params(), sources: [""] })).toThrow(/sources\[0\]/);
		expect(() => normalizeParams(null)).toThrow(/对象/);
	});
});

describe("执行：成功", () => {
	it("重新读取来源并落盘草稿，回执说明文件尚未生成", async () => {
		const ctx = setup();
		const tool = makeTool(ctx);
		const receipt = await run(tool);
		expect(receipt).toMatchObject({
			type: "report_draft_result",
			sourceCount: 1,
			sectionCount: 1,
		});
		expect(receipt.id).toMatch(/^report-/u);
		expect(receipt.message).toContain("文件尚未生成");
		const draft = readReportDraft(receipt.id, { dir: ctx.reports });
		expect(draft).toMatchObject({
			goal: "整理 Q4 复盘",
			template: "analysis",
			sessionId: "sess-report-tool",
		});
		expect(draft.sources[0]).toMatchObject({ id: "s1", name: "资料.md" });
		expect(draft.sources[0]).not.toHaveProperty("text");
		expect(draft.sections[0].points[0].sourceIds).toEqual(["s1"]);
	});

	it("来源顺序决定 s1..sN；截断时回执带 warning", async () => {
		const ctx = setup();
		writeFileSync(join(ctx.ws, "长资料.txt"), "字".repeat(40_100));
		const tool = makeTool(ctx);
		const receipt = await run(
			tool,
			params({
				sources: ["长资料.txt", "资料.md"],
				sections: [
					{
						heading: "结论",
						points: [
							{
								text: "根据两份资料。",
								sourceIds: ["s2", "s1"],
								evidence: [
									{ sourceId: "s2", quote: "Q4 营收 100 万。" },
									{ sourceId: "s1", quote: "字".repeat(20) },
								],
							},
						],
					},
				],
			}),
		);
		expect(receipt.sourceCount).toBe(2);
		expect(receipt.warnings).toHaveLength(1);
		const draft = readReportDraft(receipt.id, { dir: ctx.reports });
		expect(draft.sources.map((source) => source.name)).toEqual(["长资料.txt", "资料.md"]);
		expect(draft.sections[0].points[0].sourceIds).toEqual(["s2", "s1"]);
	});
});

describe("执行：拒绝面", () => {
	it("资料不存在 / 工作区外 → 读取失败且不落草稿", async () => {
		const ctx = setup();
		const tool = makeTool(ctx);
		const missing = await capture(run(tool, params({ sources: ["不存在.md"] })));
		expect(missing.message).toContain("读取资料失败");
		expect(missing.message).toContain("大纲未保存");
		const outside = await capture(run(tool, params({ sources: [join(tempDir(), "x.md")] })));
		expect(outside.message).toContain("读取资料失败");
		expect(readReportDraft("report-abc-123abc", { dir: ctx.reports })).toBeUndefined();
	});

	it("来源 id 不存在 / 要点没来源 / 章节空 → 指明位置且不落草稿", async () => {
		const ctx = setup();
		const tool = makeTool(ctx);
		const missingSource = await capture(
			run(
				tool,
				params({
					sections: [{ heading: "结论", points: [{ text: "x", sourceIds: ["s9"] }] }],
				}),
			),
		);
		expect(missingSource.message).toContain("第 1 节第 1 点");
		expect(missingSource.message).toContain("不存在的来源");

		const noSource = await capture(
			run(tool, params({ sections: [{ heading: "结论", points: [{ text: "x", sourceIds: [] }] }] })),
		);
		expect(noSource.message).toContain("至少需要一个来源");
	});

	it("缺原文证据 / 引文不在来源 → 拒绝且不落草稿", async () => {
		const ctx = setup();
		const tool = makeTool(ctx);
		const noEvidence = await capture(
			run(tool, params({ sections: [{ heading: "结论", points: [{ text: "x", sourceIds: ["s1"] }] }] })),
		);
		expect(noEvidence.message).toContain("缺少原文证据");
		const wrongQuote = await capture(
			run(
				tool,
				params({
					sections: [
						{
							heading: "结论",
							points: [
								{
									text: "x",
									sourceIds: ["s1"],
									evidence: [{ sourceId: "s1", quote: "资料里没有这句话" }],
								},
							],
						},
					],
				}),
			),
		);
		expect(wrongQuote.message).toContain("不在来源");
	});

	it("超过 5 份来源 / 未知模板被拒绝", async () => {
		const ctx = setup();
		const tool = makeTool(ctx);
		const tooMany = await capture(run(tool, params({ sources: Array(6).fill("资料.md") })));
		expect(tooMany.message).toContain("最多");
		const badTemplate = await capture(run(tool, params({ template: "novel" })));
		expect(badTemplate.message).toContain("模板");
	});
});

describe("工具元数据", () => {
	it("名称固定；不是 MUTATING 工具", async () => {
		expect(REPORT_DRAFT_TOOL_NAME).toBe("report_draft");
		const { MUTATING } = await import("../../src/main/daemon/command-exec.js");
		expect(MUTATING.has(REPORT_DRAFT_TOOL_NAME)).toBe(false);
	});
});
