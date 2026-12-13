/**
 * 文档对照记录存储（#668）的单测：往返、hunkId 口径、引用逐字核验、坏记录与上限。
 *
 * 这一层是「可核验」的最后一公里：引用是否真的在原文里，只由这里判定。
 * 因此测试重点不是「能存能取」，而是**改一个字就必须整体拒绝**。
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	COMPARE_MAX_BYTES,
	COMPARE_MAX_ENTRIES,
	appendExplanation,
	buildCompareRecord,
	isCompareId,
	listExplanations,
	normalizeCompareRecord,
	readCompareRecord,
	saveCompare,
	segmentsText,
} from "../../src/main/daemon/doc-compare-store.js";

let roots = [];

function tempDir() {
	const dir = mkdtempSync(join(tmpdir(), "zerowork-doc-compare-store-"));
	roots.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of roots) rmSync(dir, { recursive: true, force: true });
	roots = [];
});

/** 造一份引擎结果：equal 行 + 一处 change。 */
function compareResult(overrides = {}) {
	return {
		identical: false,
		truncated: false,
		truncatedReason: null,
		left: { name: "左.md", sha256: "a".repeat(64), size: 30 },
		right: { name: "右.md", sha256: "b".repeat(64), size: 32 },
		stats: { added: 0, removed: 0, changed: 1 },
		rows: [
			{
				kind: "equal",
				leftNo: 1,
				rightNo: 1,
				left: [{ text: "相同段落", kind: "same" }],
				right: [{ text: "相同段落", kind: "same" }],
			},
			{
				kind: "change",
				leftNo: 2,
				rightNo: 2,
				left: [{ text: "Q4 营收 1280 万。", kind: "del" }],
				right: [{ text: "Q4 营收 1680 万。", kind: "ins" }],
			},
		],
		...overrides,
	};
}

const GOOD_QUOTE = "Q4 营收 1280 万。";

function saveFixture(dir, options = {}) {
	const saved = saveCompare(compareResult(), { dir, at: 1_700_000_000_000, ...options });
	expect(saved.ok, `保存夹具失败：${JSON.stringify(saved)}`).toBe(true);
	return saved;
}

describe("buildCompareRecord", () => {
	it("只保留非 equal 行，hunkId 从 h0 连续编号", () => {
		const record = buildCompareRecord(compareResult(), { at: 1_700_000_000_000 });
		expect(record.rows).toHaveLength(1);
		expect(record.rows[0].hunkId).toBe("h0");
		expect(record.rows[0].kind).toBe("change");
		expect(record.rows[0].left).toEqual([{ text: "Q4 营收 1280 万。", kind: "del" }]);
		expect(record.rows[0].right).toEqual([{ text: "Q4 营收 1680 万。", kind: "ins" }]);
		expect(record.explanations).toEqual([]);
	});

	it("id 形如 cmp-<base36 time>-<6 位 hex>", () => {
		const record = buildCompareRecord(compareResult(), { at: 1_700_000_000_000 });
		expect(isCompareId(record.id)).toBe(true);
		expect(record.id).toMatch(/^cmp-[a-z0-9]+-[a-f0-9]{6}$/u);
	});

	it("segmentsText 按顺序拼接某一侧文本（跳过空片段）", () => {
		expect(segmentsText([{ text: "Q4 ", kind: "del" }, { text: "", kind: "del" }, { text: "营收", kind: "del" }])).toBe(
			"Q4 营收",
		);
		expect(segmentsText(undefined)).toBe("");
	});
});

describe("saveCompare / readCompareRecord", () => {
	it("原子写往返：保存后能读回同一条记录", () => {
		const dir = tempDir();
		const saved = saveFixture(dir);
		const record = readCompareRecord(saved.id, { dir });
		expect(record).not.toBeUndefined();
		expect(record.id).toBe(saved.id);
		expect(record.left.name).toBe("左.md");
		expect(record.rows[0].hunkId).toBe("h0");
	});

	it("坏 JSON 当空：返回 undefined，不抛错", () => {
		const dir = tempDir();
		const saved = saveFixture(dir);
		writeFileSync(join(dir, `${saved.id}.json`), "{ not json", "utf8");
		expect(readCompareRecord(saved.id, { dir })).toBeUndefined();
	});

	it("坏 id（路径穿越）返回 undefined，不读磁盘", () => {
		const dir = tempDir();
		expect(readCompareRecord("../../etc/passwd", { dir })).toBeUndefined();
		expect(readCompareRecord("cmp-../x", { dir })).toBeUndefined();
		expect(readCompareRecord(undefined, { dir })).toBeUndefined();
	});

	it("磁盘上的超大记录读取时当空（不把整份读进内存）", () => {
		const dir = tempDir();
		const saved = saveFixture(dir);
		writeFileSync(join(dir, `${saved.id}.json`), "x".repeat(COMPARE_MAX_BYTES + 1), "utf8");
		expect(readCompareRecord(saved.id, { dir })).toBeUndefined();
	});

	it("超过 512 KiB 不保存，返回 too-large", () => {
		const dir = tempDir();
		const huge = "x".repeat(COMPARE_MAX_BYTES + 1024);
		const result = saveCompare(
			compareResult({
				rows: [
					{
						kind: "delete",
						leftNo: 1,
						rightNo: null,
						left: [{ text: huge, kind: "del" }],
						right: [],
					},
				],
			}),
			{ dir, at: 1_700_000_000_000 },
		);
		expect(result.ok).toBe(false);
		expect(result.reason).toBe("too-large");
		expect(readdirSync(dir)).toEqual([]);
	});

	it("最多保留 20 条，丢最旧", () => {
		const dir = tempDir();
		const ids = [];
		for (let index = 0; index < COMPARE_MAX_ENTRIES + 1; index += 1) {
			const saved = saveCompare(compareResult(), { dir, at: 1_700_000_000_000 + index * 1000 });
			expect(saved.ok).toBe(true);
			ids.push(saved.id);
		}
		const files = readdirSync(dir).filter((name) => name.endsWith(".json"));
		expect(files).toHaveLength(COMPARE_MAX_ENTRIES);
		expect(readCompareRecord(ids[0], { dir })).toBeUndefined();
		expect(readCompareRecord(ids[ids.length - 1], { dir })).not.toBeUndefined();
	});
});

describe("appendExplanation 的引用核验", () => {
	it("命中：逐字引用保存成功，返回解释 id 与引用数", () => {
		const dir = tempDir();
		const saved = saveFixture(dir);
		const result = appendExplanation(
			saved.id,
			{
				summary: "Q4 营收由 1280 万改写为 1680 万。",
				citations: [{ hunkId: "h0", side: "left", quote: GOOD_QUOTE }],
				model: "mock-model",
			},
			{ dir, at: 1_700_000_001_000 },
		);
		expect(result.ok).toBe(true);
		expect(result.explanation.id).toMatch(/^exp-[a-z0-9]+-[a-f0-9]{6}$/u);
		expect(result.explanation.citations).toEqual([{ hunkId: "h0", side: "left", quote: GOOD_QUOTE }]);
		expect(result.explanation.model).toBe("mock-model");

		const listed = listExplanations(saved.id, { dir });
		expect(listed.ok).toBe(true);
		expect(listed.explanations).toHaveLength(1);
	});

	it("改一个字即整体拒绝，记录里不留半份解释", () => {
		const dir = tempDir();
		const saved = saveFixture(dir);
		const result = appendExplanation(
			saved.id,
			{
				summary: "编造一个数字。",
				citations: [{ hunkId: "h0", side: "left", quote: "Q4 营收 1200 万。" }],
			},
			{ dir },
		);
		expect(result.ok).toBe(false);
		expect(result.reason).toBe("invalid-citation");
		expect(result.message).toContain("第 1 条引用");
		expect(readCompareRecord(saved.id, { dir }).explanations).toEqual([]);
	});

	it("跨侧引用被拒绝：左侧原文不能当右侧引用", () => {
		const dir = tempDir();
		const saved = saveFixture(dir);
		const result = appendExplanation(
			saved.id,
			{ summary: "跨侧。", citations: [{ hunkId: "h0", side: "right", quote: GOOD_QUOTE }] },
			{ dir },
		);
		expect(result.ok).toBe(false);
		expect(result.message).toContain("第 1 条引用");
	});

	it("不存在的 hunkId 被拒绝", () => {
		const dir = tempDir();
		const saved = saveFixture(dir);
		const result = appendExplanation(
			saved.id,
			{ summary: "不存在的块。", citations: [{ hunkId: "h9", side: "left", quote: GOOD_QUOTE }] },
			{ dir },
		);
		expect(result.ok).toBe(false);
		expect(result.message).toContain("h9");
	});

	it("引文过短（< 8 字）被拒绝", () => {
		const dir = tempDir();
		const saved = saveFixture(dir);
		const result = appendExplanation(
			saved.id,
			{ summary: "太短。", citations: [{ hunkId: "h0", side: "left", quote: "Q4" }] },
			{ dir },
		);
		expect(result.ok).toBe(false);
		expect(result.reason).toBe("invalid-citation");
	});

	it("摘要有空 / 超 2000 字被拒绝", () => {
		const dir = tempDir();
		const saved = saveFixture(dir);
		expect(
			appendExplanation(saved.id, { summary: "   ", citations: [{ hunkId: "h0", side: "left", quote: GOOD_QUOTE }] }, { dir })
				.ok,
		).toBe(false);
		expect(
			appendExplanation(
				saved.id,
				{ summary: "长".repeat(2001), citations: [{ hunkId: "h0", side: "left", quote: GOOD_QUOTE }] },
				{ dir },
			).ok,
		).toBe(false);
	});

	it("引用超过 20 条被拒绝", () => {
		const dir = tempDir();
		const saved = saveFixture(dir);
		const citations = Array.from({ length: 21 }, () => ({ hunkId: "h0", side: "left", quote: GOOD_QUOTE }));
		const result = appendExplanation(saved.id, { summary: "太多引用。", citations }, { dir });
		expect(result.ok).toBe(false);
		expect(result.message).toContain("20");
	});

	it("对照记录不存在时返回 unknown，不抛错", () => {
		const dir = tempDir();
		const result = appendExplanation(
			"cmp-0000000000-abcdef",
			{ summary: "不存在。", citations: [{ hunkId: "h0", side: "left", quote: GOOD_QUOTE }] },
			{ dir },
		);
		expect(result.ok).toBe(false);
		expect(result.reason).toBe("unknown");
	});

	it("解释最多保留 20 条，丢最旧", () => {
		const dir = tempDir();
		const saved = saveFixture(dir);
		for (let index = 0; index < 21; index += 1) {
			const result = appendExplanation(
				saved.id,
				{ summary: `第 ${index} 条说明。`, citations: [{ hunkId: "h0", side: "left", quote: GOOD_QUOTE }] },
				{ dir, at: 1_700_000_000_000 + index },
			);
			expect(result.ok).toBe(true);
		}
		const record = readCompareRecord(saved.id, { dir });
		expect(record.explanations).toHaveLength(20);
		expect(record.explanations[0].summary).toBe("第 1 条说明。");
		expect(record.explanations[record.explanations.length - 1].summary).toBe("第 20 条说明。");
	});
});

describe("normalizeCompareRecord", () => {
	it("旧记录（hunkId 跳号）读取时重排为 h0 连续编号，引用仍能对上", () => {
		const dir = tempDir();
		const saved = saveFixture(dir);
		const raw = JSON.parse(readFileSync(join(dir, `${saved.id}.json`), "utf8"));
		raw.rows = [
			{
				hunkId: "h7",
				kind: "change",
				left: [{ text: "旧版本的一段原文", kind: "del" }],
				right: [{ text: "新版本的一段原文", kind: "ins" }],
			},
		];
		raw.explanations = [
			{
				id: "exp-0000000000-abcdef",
				at: 1,
				summary: "旧记录的说明。",
				citations: [{ hunkId: "h7", side: "left", quote: "旧版本的一段原文" }],
			},
		];
		writeFileSync(join(dir, `${saved.id}.json`), JSON.stringify(raw), "utf8");
		const record = normalizeCompareRecord(raw);
		expect(record.rows[0].hunkId).toBe("h0");
		expect(record.explanations[0].citations[0].hunkId).toBe("h0");
	});

	it("结构不对返回 undefined", () => {
		expect(normalizeCompareRecord(undefined)).toBeUndefined();
		expect(normalizeCompareRecord({ id: "bad" })).toBeUndefined();
	});
});
