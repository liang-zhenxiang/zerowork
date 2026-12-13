/**
 * 文档对照工具（#668）的单测：注册、只读声明、读取差异块、引用保存与拒绝文案。
 *
 * 工具本体很薄 —— 核验在 store 层。这里钉住的是**模型看到的东西**：
 * `doc_compare_read` 的返回形状（hunkId + 两侧原文）与 `doc_compare_explain`
 * 失败时抛出的可诊断文案（指出第几条、为什么）。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { saveCompare } from "../../src/main/daemon/doc-compare-store.js";
import {
	DOC_COMPARE_EXPLAIN_TOOL_NAME,
	DOC_COMPARE_READ_TOOL_NAME,
	createDocCompareExplainTool,
	createDocCompareReadTool,
	createDocCompareTools,
} from "../../src/main/daemon/doc-compare-tools.js";

let roots = [];

function tempDir() {
	const dir = mkdtempSync(join(tmpdir(), "zerowork-doc-compare-tools-"));
	roots.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of roots) rmSync(dir, { recursive: true, force: true });
	roots = [];
});

function compareResult() {
	return {
		identical: false,
		truncated: false,
		truncatedReason: null,
		left: { name: "左.md", sha256: "a".repeat(64), size: 30 },
		right: { name: "右.md", sha256: "b".repeat(64), size: 32 },
		stats: { added: 0, removed: 0, changed: 1 },
		rows: [
			{ kind: "equal", leftNo: 1, rightNo: 1, left: [{ text: "相同", kind: "same" }], right: [{ text: "相同", kind: "same" }] },
			{
				kind: "change",
				leftNo: 2,
				rightNo: 2,
				left: [{ text: "Q4 营收 1280 万。", kind: "del" }],
				right: [{ text: "Q4 营收 1680 万。", kind: "ins" }],
			},
		],
	};
}

/** 假 pi：收集注册的工具，execute 直接调用。 */
function fakePi(factory) {
	const tools = new Map();
	factory({ registerTool: (tool) => tools.set(tool.name, tool) });
	return tools;
}

function readPayload(result) {
	return JSON.parse(result.content[0].text);
}

describe("工具注册", () => {
	it("两个工具名都注册，且 createDocCompareTools 一次给全", () => {
		const tools = fakePi((pi) => {
			for (const factory of createDocCompareTools({})) factory(pi);
		});
		expect([...tools.keys()].sort()).toEqual([DOC_COMPARE_EXPLAIN_TOOL_NAME, DOC_COMPARE_READ_TOOL_NAME].sort());
		expect(tools.get(DOC_COMPARE_READ_TOOL_NAME).parameters).toBeDefined();
		expect(tools.get(DOC_COMPARE_EXPLAIN_TOOL_NAME).parameters).toBeDefined();
	});
});

describe("doc_compare_read", () => {
	it("只回非 equal 行，带 hunkId 与两侧原文", async () => {
		const dir = tempDir();
		const saved = saveCompare(compareResult(), { dir, at: 1_700_000_000_000 });
		const tool = fakePi(createDocCompareReadTool({ comparesDir: dir })).get(DOC_COMPARE_READ_TOOL_NAME);
		const payload = readPayload(await tool.execute("call-1", { id: saved.id }));
		expect(payload.type).toBe("doc_compare_read_result");
		expect(payload.rows).toEqual([
			{
				hunkId: "h0",
				kind: "change",
				leftText: "Q4 营收 1280 万。",
				rightText: "Q4 营收 1680 万。",
			},
		]);
		expect(payload.stats).toEqual({ added: 0, removed: 0, changed: 1 });
	});

	it("记录不存在时抛出可诊断错误", async () => {
		const dir = tempDir();
		const tool = fakePi(createDocCompareReadTool({ comparesDir: dir })).get(DOC_COMPARE_READ_TOOL_NAME);
		await expect(tool.execute("call-1", { id: "cmp-0000000000-abcdef" })).rejects.toThrow(/找不到对照记录/u);
	});

	it("id 为空时拒绝", async () => {
		const tool = fakePi(createDocCompareReadTool({})).get(DOC_COMPARE_READ_TOOL_NAME);
		await expect(tool.execute("call-1", {})).rejects.toThrow(/id 不能为空/u);
	});
});

describe("doc_compare_explain", () => {
	const GOOD = { hunkId: "h0", side: "left", quote: "Q4 营收 1280 万。" };

	it("命中时保存并返回解释 id 与引用数", async () => {
		const dir = tempDir();
		const saved = saveCompare(compareResult(), { dir, at: 1_700_000_000_000 });
		const tool = fakePi(createDocCompareExplainTool({ comparesDir: dir, getModel: () => "mock-model" })).get(
			DOC_COMPARE_EXPLAIN_TOOL_NAME,
		);
		const payload = readPayload(
			await tool.execute("call-1", { id: saved.id, summary: "营收数字被上调。", citations: [GOOD] }),
		);
		expect(payload.type).toBe("doc_compare_explain_result");
		expect(payload.explanationId).toMatch(/^exp-/u);
		expect(payload.citationCount).toBe(1);
	});

	it("引文被改写一个字时拒绝，文案指出第几条", async () => {
		const dir = tempDir();
		const saved = saveCompare(compareResult(), { dir, at: 1_700_000_000_000 });
		const tool = fakePi(createDocCompareExplainTool({ comparesDir: dir })).get(DOC_COMPARE_EXPLAIN_TOOL_NAME);
		await expect(
			tool.execute("call-1", {
				id: saved.id,
				summary: "编造。",
				citations: [{ ...GOOD, quote: "Q4 营收 1200 万。" }],
			}),
		).rejects.toThrow(/第 1 条引用/u);
	});

	it("跨侧引用被拒绝", async () => {
		const dir = tempDir();
		const saved = saveCompare(compareResult(), { dir, at: 1_700_000_000_000 });
		const tool = fakePi(createDocCompareExplainTool({ comparesDir: dir })).get(DOC_COMPARE_EXPLAIN_TOOL_NAME);
		await expect(
			tool.execute("call-1", { id: saved.id, summary: "跨侧。", citations: [{ ...GOOD, side: "right" }] }),
		).rejects.toThrow(/右侧/u);
	});

	it("不存在的 hunkId 被拒绝", async () => {
		const dir = tempDir();
		const saved = saveCompare(compareResult(), { dir, at: 1_700_000_000_000 });
		const tool = fakePi(createDocCompareExplainTool({ comparesDir: dir })).get(DOC_COMPARE_EXPLAIN_TOOL_NAME);
		await expect(
			tool.execute("call-1", { id: saved.id, summary: "不存在。", citations: [{ ...GOOD, hunkId: "h9" }] }),
		).rejects.toThrow(/h9/u);
	});

	it("summary 过长时拒绝", async () => {
		const dir = tempDir();
		const saved = saveCompare(compareResult(), { dir, at: 1_700_000_000_000 });
		const tool = fakePi(createDocCompareExplainTool({ comparesDir: dir })).get(DOC_COMPARE_EXPLAIN_TOOL_NAME);
		await expect(
			tool.execute("call-1", { id: saved.id, summary: "长".repeat(2001), citations: [GOOD] }),
		).rejects.toThrow(/2000/u);
	});
});
