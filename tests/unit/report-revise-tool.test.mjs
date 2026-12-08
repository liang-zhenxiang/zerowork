/**
 * `report_revise`（#629）单测：来源哈希、证据校验、版本递增与旧草稿拒绝。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildReportDraft, readReportDraft, saveReportDraft } from "../../src/main/daemon/report-drafts.js";
import { REPORT_REVISE_TOOL_NAME, createReportReviseTool } from "../../src/main/daemon/report-revise-tool.js";

let roots = [];

function tempDir(prefix = "zerowork-report-revise-") {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of roots) rmSync(dir, { recursive: true, force: true });
	roots = [];
});

function source(overrides = {}) {
	return {
		id: "s1",
		path: "/ws/Q4.md",
		name: "Q4.md",
		ext: ".md",
		bytes: 100,
		chars: 200,
		truncated: false,
		sha256: "a".repeat(64),
		excerpt: "摘要",
		...overrides,
	};
}

function sections(heading = "结论", quote = "Q4 营收 100 万。") {
	return [{ heading, points: [{ text: "营收 100 万", sourceIds: ["s1"], evidence: [{ sourceId: "s1", quote }] }] }];
}

function setup() {
	const reports = tempDir();
	const draft = buildReportDraft({
		goal: "整理 Q4 复盘",
		template: "analysis",
		sources: [source()],
		sections: sections(),
		sessionId: "sess-revise",
		at: 1_700_000_000_000,
	});
	saveReportDraft(draft, { dir: reports });
	return { reports, draft };
}

function makeTool(ctx, overrides = {}) {
	let registered;
	createReportReviseTool({
		cwd: "/ws",
		reportsDir: ctx.reports,
		collectSources: async () => ({ sources: [source()], texts: { s1: "Q4 营收 100 万。客户反馈良好，交付及时。" }, warnings: [] }),
		...overrides,
	})({ registerTool: (tool) => (registered = tool) });
	return registered;
}

async function run(tool, params) {
	const result = await tool.execute("call-1", params);
	return JSON.parse(result.content[0].text);
}

function params(overrides = {}) {
	return { id: "", instruction: "把结论压缩成一条", sections: sections(), ...overrides };
}

async function capture(promise) {
	try {
		await promise;
		return null;
	} catch (error) {
		return error;
	}
}

describe("成功打磨", () => {
	it("版本 +1、历史快照与指令保存", async () => {
		const ctx = setup();
		const tool = makeTool(ctx);
		const receipt = await run(
			tool,
			params({ id: ctx.draft.id, sections: sections("新结论", "客户反馈良好，交付及时。") }),
		);
		expect(receipt).toMatchObject({
			type: "report_revise_result",
			version: 2,
			versionCount: 2,
			sectionCount: 1,
		});
		const saved = readReportDraft(ctx.draft.id, { dir: ctx.reports });
		expect(saved.version).toBe(2);
		expect(saved.lastInstruction).toBe("把结论压缩成一条");
		expect(saved.versions).toHaveLength(1);
		expect(saved.versions[0]).toMatchObject({ version: 1, instruction: "初始生成" });
		expect(saved.versions[0].sections[0].heading).toBe("结论");
		expect(saved.sections[0].heading).toBe("新结论");
	});
});

describe("拒绝面", () => {
	it("来源发生变化 → 拒绝且草稿不变", async () => {
		const ctx = setup();
		const tool = makeTool(ctx, {
			collectSources: async () => ({
				sources: [source({ sha256: "b".repeat(64) })],
				texts: { s1: "Q4 营收 100 万。" },
				warnings: [],
			}),
		});
		const error = await capture(run(tool, params({ id: ctx.draft.id })));
		expect(error.message).toContain("发生了变化");
		expect(readReportDraft(ctx.draft.id, { dir: ctx.reports }).version).toBe(1);
	});

	it("引文不在来源 / 缺证据逐项拒绝", async () => {
		const ctx = setup();
		const tool = makeTool(ctx);
		const wrong = await capture(
			run(tool, params({ id: ctx.draft.id, sections: sections("结论", "这句话不在资料来源中") })),
		);
		expect(wrong.message).toContain("不在来源");
		const missing = await capture(
			run(tool, {
				id: ctx.draft.id,
				instruction: "改结构",
				sections: [{ heading: "结论", points: [{ text: "x", sourceIds: ["s1"] }] }],
			}),
		);
		expect(missing.message).toContain("缺少原文证据");
		expect(readReportDraft(ctx.draft.id, { dir: ctx.reports }).version).toBe(1);
	});

	it("旧版草稿 / 不存在的草稿", async () => {
		const ctx = setup();
		const legacy = {
			...ctx.draft,
			schemaVersion: 1,
			versions: [],
			sections: [{ heading: "结论", points: [{ text: "x", sourceIds: ["s1"], evidence: [] }] }],
		};
		saveReportDraft(legacy, { dir: ctx.reports });
		const tool = makeTool(ctx);
		const old = await capture(run(tool, params({ id: ctx.draft.id })));
		expect(old.message).toContain("旧版草稿");
		const missing = await capture(run(tool, params({ id: "report-abc-123abc" })));
		expect(missing.message).toContain("找不到草稿");
	});

	it("参数面：空 id / 空指令 / 空 sections", async () => {
		const ctx = setup();
		const tool = makeTool(ctx);
		expect((await capture(run(tool, params({ id: "" })))).message).toContain("id");
		expect((await capture(run(tool, params({ id: ctx.draft.id, instruction: "" })))).message).toContain("instruction");
		expect((await capture(run(tool, params({ id: ctx.draft.id, sections: [] })))).message).toContain("sections");
	});
});

describe("工具元数据", () => {
	it("名称固定且不是 MUTATING", async () => {
		expect(REPORT_REVISE_TOOL_NAME).toBe("report_revise");
		const { MUTATING } = await import("../../src/main/daemon/command-exec.js");
		expect(MUTATING.has(REPORT_REVISE_TOOL_NAME)).toBe(false);
	});
});
