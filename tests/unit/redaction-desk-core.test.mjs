import { describe, expect, it } from "vitest";
import {
	REDACTION_CATEGORIES,
	REDACTION_MAX_CUSTOM_TERMS,
	REDACTION_MAX_FILE_NAME_CHARS,
	REDACTION_MAX_FILES,
	REDACTION_MAX_HITS_PER_FILE,
	REDACTION_REASONS,
	applyRedaction,
	buildHitContext,
	buildRedactionFileName,
	findRedactionHits,
	isValidRedactionCategory,
	normalizeRedactionProfile,
} from "../../src/main/daemon/redaction-core.js";

const ALL_CATEGORIES = ["email", "phone", "id_card", "bank_card", "ip", "url"];

function profile(overrides = {}) {
	const normalized = normalizeRedactionProfile({
		name: "测试方案",
		categories: ALL_CATEGORIES,
		customTerms: [],
		...overrides,
	});
	if (!normalized.ok) throw new Error(normalized.message);
	return normalized.profile;
}

describe("类别与常量", () => {
	it("内置类别按固定顺序给出标签与替换 token", () => {
		expect(REDACTION_CATEGORIES.map((item) => item.id)).toEqual(ALL_CATEGORIES);
		expect(REDACTION_CATEGORIES.map((item) => item.token)).toEqual([
			"[邮箱]",
			"[手机号]",
			"[身份证号]",
			"[银行卡号]",
			"[IP地址]",
			"[网址]",
		]);
		expect(isValidRedactionCategory("email")).toBe(true);
		expect(isValidRedactionCategory("custom")).toBe(false);
		expect(isValidRedactionCategory("nope")).toBe(false);
		expect(REDACTION_MAX_FILES).toBe(20);
		expect(REDACTION_MAX_HITS_PER_FILE).toBe(500);
		expect(REDACTION_MAX_CUSTOM_TERMS).toBe(50);
		expect(REDACTION_REASONS).toContain("invalid-profile");
		expect(REDACTION_REASONS).toContain("empty-profile");
	});
});

describe("normalizeRedactionProfile", () => {
	it("规整合法方案：trim、去重类别与自定义词（大小写不敏感）", () => {
		const result = normalizeRedactionProfile({
			name: "  外发脱敏  ",
			description: "  说明  ",
			categories: ["email", "phone", "email"],
			customTerms: ["内部代号", "内部代号", "AcmeCorp", "acmecorp"],
		});
		expect(result).toEqual({
			ok: true,
			profile: {
				name: "外发脱敏",
				description: "说明",
				categories: ["email", "phone"],
				customTerms: ["内部代号", "AcmeCorp"],
			},
		});
	});

	it("允许只有自定义词或只有内置类别", () => {
		expect(normalizeRedactionProfile({ name: "只自定义", customTerms: ["代号A"] })).toEqual({
			ok: true,
			profile: { name: "只自定义", description: "", categories: [], customTerms: ["代号A"] },
		});
		expect(normalizeRedactionProfile({ name: "只内置", categories: ["email"] }).ok).toBe(true);
	});

	it("拒绝空名称、超长字段、非法类别与空方案", () => {
		expect(normalizeRedactionProfile(null)).toMatchObject({ ok: false, reason: "invalid-profile" });
		expect(normalizeRedactionProfile({ name: "  " })).toMatchObject({ ok: false, reason: "invalid-profile" });
		expect(normalizeRedactionProfile({ name: "a".repeat(61), categories: ["email"] })).toMatchObject({
			ok: false,
			reason: "invalid-profile",
		});
		expect(
			normalizeRedactionProfile({ name: "x", description: "d".repeat(201), categories: ["email"] }),
		).toMatchObject({ ok: false, reason: "invalid-profile" });
		expect(normalizeRedactionProfile({ name: "x", categories: ["bad"] })).toMatchObject({
			ok: false,
			reason: "invalid-category",
		});
		expect(normalizeRedactionProfile({ name: "x", categories: "email" })).toMatchObject({
			ok: false,
			reason: "invalid-category",
		});
		expect(
			normalizeRedactionProfile({ name: "x", categories: ["email", "phone", "id_card", "bank_card", "ip", "url", "email"] }),
		).toMatchObject({ ok: false, reason: "too-many-categories" });
		expect(normalizeRedactionProfile({ name: "x", categories: [], customTerms: [] })).toMatchObject({
			ok: false,
			reason: "empty-profile",
		});
	});

	it("校验自定义词长度、类型、数量与 NUL", () => {
		expect(normalizeRedactionProfile({ name: "x", customTerms: ["a"] })).toMatchObject({
			ok: false,
			reason: "invalid-custom-term",
		});
		expect(normalizeRedactionProfile({ name: "x", customTerms: ["a\nb"] })).toMatchObject({
			ok: false,
			reason: "invalid-custom-term",
		});
		expect(normalizeRedactionProfile({ name: "x", customTerms: ["a".repeat(51)] })).toMatchObject({
			ok: false,
			reason: "invalid-custom-term",
		});
		expect(normalizeRedactionProfile({ name: "x", customTerms: [123] })).toMatchObject({
			ok: false,
			reason: "invalid-custom-term",
		});
		expect(normalizeRedactionProfile({ name: "x", customTerms: ["a\0b"] })).toMatchObject({
			ok: false,
			reason: "invalid-custom-term",
		});
		expect(
			normalizeRedactionProfile({ name: "x", customTerms: Array.from({ length: 51 }, (_, i) => `词${i}`) }),
		).toMatchObject({ ok: false, reason: "too-many-custom-terms" });
	});
});

describe("findRedactionHits —— 内置类别", () => {
	it("识别邮箱、手机号、身份证、银行卡、IP 与网址并给出原文与 token", () => {
		const text =
			"联系 alice@example.com / 13800138000 / 11010519491231002X / 4111111111111111 / 192.168.1.10 / https://example.com/a?b=1。";
		const { hits, truncated } = findRedactionHits(text, profile());
		expect(truncated).toBe(false);
		expect(hits.map((hit) => hit.category)).toEqual(ALL_CATEGORIES);
		expect(hits.map((hit) => hit.token)).toEqual([
			"[邮箱]",
			"[手机号]",
			"[身份证号]",
			"[银行卡号]",
			"[IP地址]",
			"[网址]",
		]);
		expect(hits.map((hit) => hit.index)).toEqual([0, 1, 2, 3, 4, 5]);
		expect(hits.map((hit) => hit.text)).toEqual([
			"alice@example.com",
			"13800138000",
			"11010519491231002X",
			"4111111111111111",
			"192.168.1.10",
			"https://example.com/a?b=1",
		]);
		for (const hit of hits) {
			expect(text.slice(hit.start, hit.end)).toBe(hit.text);
		}
	});

	it("手机号可带 +86 / 86 前缀并拒绝非法号段或更长数字串", () => {
		const p = profile({ categories: ["phone"] });
		expect(findRedactionHits("电话 +86 13800138000", p).hits[0].text).toBe("+86 13800138000");
		expect(findRedactionHits("电话 8613800138000", p).hits[0].text).toBe("8613800138000");
		expect(findRedactionHits("号码 12800138000", p).hits).toHaveLength(0);
		expect(findRedactionHits("编号 113800138000", p).hits).toHaveLength(0);
	});

	it("身份证号校验码不通过时不命中", () => {
		const p = profile({ categories: ["id_card"] });
		expect(findRedactionHits("身份证 11010519491231002X", p).hits).toHaveLength(1);
		expect(findRedactionHits("身份证 110105194912310021", p).hits).toHaveLength(0);
		expect(findRedactionHits("身份证 11010519491231002", p).hits).toHaveLength(0);
	});

	it("银行卡号必须通过 Luhn 且长度 16–19 位，支持空格与连字符分组", () => {
		const p = profile({ categories: ["bank_card"] });
		expect(findRedactionHits("卡号 4111111111111111", p).hits).toHaveLength(1);
		expect(findRedactionHits("卡号 4111 1111 1111 1111", p).hits[0].text).toBe("4111 1111 1111 1111");
		expect(findRedactionHits("卡号 4111-1111-1111-1111", p).hits[0].text).toBe("4111-1111-1111-1111");
		expect(findRedactionHits("卡号 4111111111111112", p).hits).toHaveLength(0);
		expect(findRedactionHits("卡号 411111111111111", p).hits).toHaveLength(0);
		expect(findRedactionHits("卡号 94111111111111111", p).hits).toHaveLength(0);
	});

	it("IP 地址校验每段 0–255 并拒绝更长数字或点连接", () => {
		const p = profile({ categories: ["ip"] });
		expect(findRedactionHits("地址 192.168.1.10 与 0.0.0.0", p).hits.map((hit) => hit.text)).toEqual([
			"192.168.1.10",
			"0.0.0.0",
		]);
		expect(findRedactionHits("地址 256.1.1.1", p).hits).toHaveLength(0);
		expect(findRedactionHits("地址 192.168.1", p).hits).toHaveLength(0);
		expect(findRedactionHits("地址 1.2.3.4.5", p).hits).toHaveLength(0);
	});

	it("网址去掉尾部标点，且不吞中文句读", () => {
		const p = profile({ categories: ["url"] });
		const hits = findRedactionHits("看 https://example.com/a?b=1。 和 http://a.test/x,", p).hits;
		expect(hits.map((hit) => hit.text)).toEqual(["https://example.com/a?b=1", "http://a.test/x"]);
	});

	it("邮箱边界不吞句末英文句点，也不命中缺域名 / 后缀的片段", () => {
		const p = profile({ categories: ["email"] });
		expect(findRedactionHits("邮箱 alice@example.com，备用", p).hits[0].text).toBe("alice@example.com");
		expect(findRedactionHits("联系 alice@example.com. 下一句", p).hits[0].text).toBe("alice@example.com");
		expect(findRedactionHits("不是邮箱 alice@example 或 @example.com", p).hits).toHaveLength(0);
	});
});

describe("自定义词、重叠与上限", () => {
	it("自定义词字面匹配且大小写不敏感，全部出现都被识别", () => {
		const p = profile({ categories: [], customTerms: ["内部代号", "AcmeCorp"] });
		const hits = findRedactionHits("内部代号：acmecorp，另一个 ACMECORP 与内部代号", p).hits;
		expect(hits.map((hit) => hit.text)).toEqual(["内部代号", "acmecorp", "ACMECORP", "内部代号"]);
		expect(hits.every((hit) => hit.category === "custom" && hit.token === "[自定义词]")).toBe(true);
	});

	it("重叠时更长命中优先，同长度按类别优先级", () => {
		const p = profile({ categories: ["url", "email"], customTerms: ["contact alice@example.com"] });
		const one = findRedactionHits("联系 contact alice@example.com", p).hits;
		expect(one).toHaveLength(1);
		expect(one[0]).toMatchObject({ category: "custom", text: "contact alice@example.com" });

		const sameLength = profile({ categories: ["url"], customTerms: ["https://a.test/x"] });
		const hits = findRedactionHits("链接 https://a.test/x 结束", sameLength).hits;
		expect(hits).toHaveLength(1);
		expect(hits[0].category).toBe("url");
	});

	it("超过 500 条时截断并标记 truncated", () => {
		const p = profile({ categories: ["email"] });
		const text = Array.from({ length: REDACTION_MAX_HITS_PER_FILE + 3 }, (_, i) => `u${i}@e.com`).join(" ");
		const result = findRedactionHits(text, p);
		expect(result.truncated).toBe(true);
		expect(result.hits).toHaveLength(REDACTION_MAX_HITS_PER_FILE);
		expect(result.hits[REDACTION_MAX_HITS_PER_FILE - 1].index).toBe(REDACTION_MAX_HITS_PER_FILE - 1);
	});

	it("空文本、无命中与无类别返回空列表", () => {
		expect(findRedactionHits("", profile())).toEqual({ hits: [], truncated: false });
		expect(findRedactionHits("普通文字", profile())).toEqual({ hits: [], truncated: false });
		expect(findRedactionHits("普通文字", {})).toEqual({ hits: [], truncated: false });
		expect(findRedactionHits(null, profile())).toEqual({ hits: [], truncated: false });
	});
});

describe("applyRedaction", () => {
	it("按决策替换或保留，默认全部脱敏", () => {
		const p = profile({ categories: ["email", "phone"] });
		const text = "邮箱 a@b.com 电话 13800138000 结束";
		const { hits } = findRedactionHits(text, p);
		const all = applyRedaction(text, hits);
		expect(all).toEqual({ text: "邮箱 [邮箱] 电话 [手机号] 结束", redactedCount: 2, keptCount: 0 });
		const mixed = applyRedaction(text, hits, (hit) => (hit.category === "phone" ? "redact" : "keep"));
		expect(mixed).toEqual({ text: "邮箱 a@b.com 电话 [手机号] 结束", redactedCount: 1, keptCount: 1 });
	});

	it("读取命中上的 action 字段并在无命中时原样返回", () => {
		const p = profile({ categories: ["email"] });
		const text = "a@b.com c@d.com";
		const hits = findRedactionHits(text, p).hits.map((hit, index) => ({
			...hit,
			action: index === 0 ? "keep" : "redact",
		}));
		expect(applyRedaction(text, hits)).toEqual({
			text: "a@b.com [邮箱]",
			redactedCount: 1,
			keptCount: 1,
		});
		expect(applyRedaction("普通文本", [])).toEqual({ text: "普通文本", redactedCount: 0, keptCount: 0 });
	});

	it("跳过越界或与前一命中重叠的非法项且不抛错", () => {
		const result = applyRedaction("abcdef", [
			{ start: 1, end: 3, token: "[A]" },
			{ start: 2, end: 4, token: "[B]" },
			{ start: 5, end: 99, token: "[C]" },
			{ start: -1, end: 2, token: "[D]" },
		]);
		expect(result).toEqual({ text: "a[A]def", redactedCount: 1, keptCount: 0 });
		expect(applyRedaction(null, null)).toEqual({ text: "", redactedCount: 0, keptCount: 0 });
	});
});

describe("buildHitContext", () => {
	it("裁剪前后片段并折叠空白 / 换行", () => {
		const text = "前缀\n\n邮箱 alice@example.com 后续  \n 内容";
		const hit = { start: text.indexOf("alice@example.com"), end: text.indexOf("alice@example.com") + "alice@example.com".length, text: "alice@example.com" };
		expect(buildHitContext(text, hit, 3)).toEqual({
			before: "邮箱",
			match: "alice@example.com",
			after: "后续",
		});
		expect(buildHitContext(text, hit, 0)).toEqual({ before: "", match: "alice@example.com", after: "" });
		expect(buildHitContext(text, {})).toEqual({ before: "", match: "", after: "" });
		expect(buildHitContext(null, null)).toEqual({ before: "", match: "", after: "" });
	});
});

describe("buildRedactionFileName", () => {
	const now = new Date(2026, 11, 27, 9, 7).getTime();

	it("生成 脱敏-<主名>-YYYYMMDD-HHmm.<原扩展名>", () => {
		expect(buildRedactionFileName({ originalName: "合同.docx", now })).toBe("脱敏-合同-20261227-0907.docx");
		expect(buildRedactionFileName({ originalName: "notes.markdown", now })).toBe("脱敏-notes-20261227-0907.markdown");
		expect(buildRedactionFileName({ originalName: "dir/说明.txt", now })).toBe("脱敏-说明-20261227-0907.txt");
	});

	it("清理非法字符、保留名、空主名与未知扩展名回落 .txt", () => {
		expect(buildRedactionFileName({ originalName: 'a:b:c*?"<>|.md', now })).toBe("脱敏-abc-20261227-0907.md");
		expect(buildRedactionFileName({ originalName: "CON.md", now })).toBe("脱敏-_CON-20261227-0907.md");
		expect(buildRedactionFileName({ originalName: "..", now })).toBe("脱敏-文件-20261227-0907.txt");
		expect(buildRedactionFileName({ originalName: "report.pdf", now })).toBe("脱敏-report-20261227-0907.txt");
	});

	it("重名大小写不敏感追加（2），长度不超过 100", () => {
		expect(
			buildRedactionFileName({
				originalName: "合同.md",
				now,
				taken: new Set(["脱敏-合同-20261227-0907.md"]),
			}),
		).toBe("脱敏-合同-20261227-0907（2）.md");
		const longName = `${"长".repeat(80)}.md`;
		const name = buildRedactionFileName({ originalName: longName, now });
		expect(Array.from(name).length).toBeLessThanOrEqual(REDACTION_MAX_FILE_NAME_CHARS);
		expect(name.endsWith("-20261227-0907.md")).toBe(true);
		const taken = () => true;
		const fallback = buildRedactionFileName({ originalName: "合同.md", now, taken });
		expect(fallback).toMatch(/^脱敏-合同-20261227-0907.*\.md$/);
	});
});
