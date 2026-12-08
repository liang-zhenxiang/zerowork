/**
 * 成稿证据（#628）单测：规范化口径与子串核验的拒绝面。
 */
import { describe, expect, it } from "vitest";
import {
	EVIDENCE_MAX_CHARS,
	EVIDENCE_MAX_PER_POINT,
	EVIDENCE_MIN_CHARS,
	formatEvidenceErrors,
	normalizeQuote,
	verifyEvidence,
} from "../../src/main/daemon/report-evidence.js";
import { buildReportDraft, normalizeReportDraft } from "../../src/main/daemon/report-drafts.js";

const SOURCE = "Q4 营收 1280 万，环比增长 12%。客户最关心交付速度与售后响应。";

function sections(evidence, extra = {}) {
	return [
		{
			heading: "结论",
			points: [{ text: "营收增长 12%", sourceIds: ["s1"], evidence, ...extra }],
		},
	];
}

function source(id = "s1") {
	return {
		id,
		path: `/ws/${id}.md`,
		name: `${id}.md`,
		ext: ".md",
		bytes: 100,
		chars: 200,
		truncated: false,
		sha256: "a".repeat(64),
		excerpt: "摘要",
	};
}

describe("normalizeQuote", () => {
	it("统一换行、空白、全半角与零宽字符", () => {
		expect(normalizeQuote("  营收\r\n增长\t１２％  ")).toBe("营收 增长 12%");
		expect(normalizeQuote("营​收﻿增长")).toBe("营收增长");
		expect(normalizeQuote("营收　增长")).toBe("营收 增长");
		expect(normalizeQuote(undefined)).toBe("");
	});
});

describe("verifyEvidence", () => {
	it("规范化后命中：引文与来源的空白差异不影响", () => {
		const result = verifyEvidence(
			sections([{ sourceId: "s1", quote: "Q4   营收 1280 万，环比增长 12%" }]),
			{ s1: SOURCE },
		);
		expect(result).toEqual({ ok: true, errors: [] });
	});

	it("引文不在指定来源 / 跨来源不串", () => {
		const notFound = verifyEvidence(sections([{ sourceId: "s1", quote: "这句话不存在于原文里" }]), { s1: SOURCE });
		expect(notFound.ok).toBe(false);
		expect(notFound.errors[0].reason).toContain("不在来源 s1 中");
		const wrongSource = verifyEvidence(
			sections([{ sourceId: "s2", quote: "Q4 营收 1280 万" }]),
			{ s1: SOURCE, s2: "另一份资料" },
		);
		expect(wrongSource.ok).toBe(false);
	});

	it("来源不存在 / 不在 sourceIds / 太短 / 太长逐项拒绝", () => {
		const missing = verifyEvidence(sections([{ sourceId: "s9", quote: "Q4 营收 1280 万" }]), { s1: SOURCE });
		expect(missing.errors[0].reason).toContain("不存在的来源");
		const notInPoint = verifyEvidence(
			sections([{ sourceId: "s2", quote: "客户最关心交付速度" }], { sourceIds: ["s1"] }),
			{ s1: SOURCE, s2: SOURCE },
		);
		expect(notInPoint.errors[0].reason).toContain("不在该点的 sourceIds 中");
		const short = verifyEvidence(sections([{ sourceId: "s1", quote: "营收" }]), { s1: SOURCE });
		expect(short.errors[0].reason).toContain("太短");
		const long = verifyEvidence(
			sections([{ sourceId: "s1", quote: "长".repeat(EVIDENCE_MAX_CHARS + 1) }]),
			{ s1: "长".repeat(EVIDENCE_MAX_CHARS + 1) },
		);
		expect(long.errors[0].reason).toContain("超过");
	});

	it("formatEvidenceErrors 汇总并截断条数", () => {
		const result = verifyEvidence(
			sections(
				[
					{ sourceId: "s1", quote: "不存在一" },
					{ sourceId: "s1", quote: "不存在二" },
					{ sourceId: "s1", quote: "不存在三" },
					{ sourceId: "s1", quote: "不存在四" },
				],
				{ sourceIds: ["s1"] },
			),
			{ s1: SOURCE },
		);
		const text = formatEvidenceErrors(result, 2);
		expect(text).toContain("另有 2 条未列出");
		expect(formatEvidenceErrors({ ok: true, errors: [] })).toBe("");
	});
});

describe("草稿 schema v2", () => {
	it("带证据的草稿往返；结构字段保留", () => {
		const draft = buildReportDraft({
			goal: "复盘",
			template: "brief",
			sources: [source()],
			sections: sections([{ sourceId: "s1", quote: "Q4 营收 1280 万" }]),
			at: 1_700_000_000_000,
		});
		expect(draft.schemaVersion).toBe(2);
		expect(draft.sections[0].points[0].evidence).toEqual([{ sourceId: "s1", quote: "Q4 营收 1280 万" }]);
		const parsed = normalizeReportDraft(JSON.parse(JSON.stringify(draft)));
		expect(parsed).toEqual(draft);
	});

	it("证据结构不合约逐项拒绝", () => {
		const base = {
			goal: "复盘",
			template: "brief",
			sources: [source()],
			sections: sections([{ sourceId: "s1", quote: "Q4 营收 1280 万" }]),
		};
		expect(() =>
			buildReportDraft({ ...base, sections: sections([{ sourceId: "s2", quote: "Q4 营收 1280 万" }]) }),
		).toThrow(/不存在的来源/);
		expect(() =>
			buildReportDraft({ ...base, sections: sections([{ sourceId: "s1", quote: "太短" }]) }),
		).toThrow(/长度不合法/);
		const tooMany = Array.from({ length: EVIDENCE_MAX_PER_POINT + 1 }, () => ({ sourceId: "s1", quote: "Q4 营收 1280 万" }));
		expect(() => buildReportDraft({ ...base, sections: sections(tooMany) })).toThrow(/最多/);
	});

	it("旧草稿（无 schemaVersion/evidence）读回为 v1 + 空证据", () => {
		const legacy = {
			id: "report-abc-123abc",
			goal: "复盘",
			template: "brief",
			sources: [source()],
			sections: [{ heading: "结论", points: [{ text: "营收增长", sourceIds: ["s1"] }] }],
			status: "draft",
			sessionId: "",
			createdAt: 1_700_000_000_000,
		};
		const parsed = normalizeReportDraft(legacy);
		expect(parsed.schemaVersion).toBe(1);
		expect(parsed.sections[0].points[0].evidence).toEqual([]);
	});

	it("最小引文长度边界", () => {
		const quote = "营".repeat(EVIDENCE_MIN_CHARS);
		expect(() =>
			buildReportDraft({
				goal: "复盘",
				template: "brief",
				sources: [source()],
				sections: sections([{ sourceId: "s1", quote }]),
			}),
		).not.toThrow();
	});
});
