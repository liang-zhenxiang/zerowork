/**
 * 文档审阅规则台规则包存储（`src/main/daemon/review-rulesets.js`，#783）单元测试。
 *
 * 守六件事：
 *   1. 目录不存在时列表返回空、不自动创建 `.zerowork`；
 *   2. 新建 / 重名自动编号 / 编辑 / 删除与 id 规则；
 *   3. 坏 JSON / 非法规则包 / 非法文件名 / 符号链接进 `unloaded`，不拖垮列表；
 *   4. `.zerowork`、`review-rules` 与目标文件逐层拒绝符号链接与越界；
 *   5. 内置两个示例只读返回深拷贝、不自动写盘；
 *   6. 审计只记文件名，不记规则口径 / 标题 / 补充说明正文。
 */
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	REVIEW_RULESET_STORE_REASONS,
	deleteReviewRuleset,
	deriveReviewRulesetId,
	isValidReviewRulesetId,
	listReviewRulesets,
	readReviewRuleset,
	reviewRulesetsDir,
	sampleReviewRulesets,
	saveReviewRuleset,
} from "../../src/main/daemon/review-rulesets.js";
import { normalizeReviewRuleset } from "../../src/main/daemon/review-core.js";

const ROOT = mkdtempSync(join(tmpdir(), "zw-review-rulesets-"));
afterAll(() => {
	rmSync(ROOT, { recursive: true, force: true });
});

function makeWorkspace(name) {
	const dir = join(ROOT, name);
	mkdirSync(dir, { recursive: true });
	return dir;
}

const RULES = [
	{ id: "payment_terms", title: "付款条款", severity: "high", instruction: "检查付款节点与账期" },
	{ id: "typo", title: "错别字", severity: "low", instruction: "检查错别字与标点" },
];

function recordedAudit() {
	const records = [];
	return {
		records,
		audit: (record) => records.push(record),
	};
}

describe("id 规则与示例", () => {
	it("id 只允许 Unicode 字母 / 数字 / _ / -，长度 1–64", () => {
		expect(isValidReviewRulesetId("合同风险审阅")).toBe(true);
		expect(isValidReviewRulesetId("contract_v1-2")).toBe(true);
		expect(isValidReviewRulesetId("")).toBe(false);
		expect(isValidReviewRulesetId("a/b")).toBe(false);
		expect(isValidReviewRulesetId("a.b")).toBe(false);
		expect(isValidReviewRulesetId("a".repeat(65))).toBe(false);
		expect(isValidReviewRulesetId(null)).toBe(false);
	});

	it("deriveReviewRulesetId 清理非法字符、截断、空回落、冲突编号", () => {
		expect(deriveReviewRulesetId("合同 / 风险:审阅")).toBe("合同-风险审阅");
		expect(deriveReviewRulesetId("  ")).toBe("审阅规则包");
		expect(deriveReviewRulesetId("a".repeat(100)).length).toBeLessThanOrEqual(64);
		expect(deriveReviewRulesetId("合同", new Set(["合同"]))).toBe("合同-2");
		expect(deriveReviewRulesetId("合同", new Set(["合同", "合同-2", "合同-3"]))).toBe("合同-4");
	});

	it("内置示例：两个规则包合法、只读返回深拷贝", () => {
		const samples = sampleReviewRulesets();
		expect(samples.map((item) => item.key)).toEqual(["contract", "official"]);
		expect(samples.map((item) => item.name)).toEqual(["合同风险审阅", "公文规范审阅"]);
		for (const sample of samples) {
			const normalized = normalizeReviewRuleset(sample);
			expect(normalized.ok).toBe(true);
			expect(normalized.ruleset.rules.length).toBeGreaterThanOrEqual(4);
		}
		samples[0].name = "被改掉了";
		samples[0].rules.length = 0;
		const again = sampleReviewRulesets();
		expect(again[0].name).toBe("合同风险审阅");
		expect(again[0].rules.length).toBeGreaterThanOrEqual(4);
	});
});

describe("列表、读取与空目录", () => {
	it("目录不存在时列表为空且不创建 .zerowork；读取 / 删除回 not-found", () => {
		const ws = makeWorkspace("empty");
		const listed = listReviewRulesets({ cwd: ws });
		expect(listed).toEqual({ ok: true, rulesets: [], unloaded: [] });
		expect(existsSync(join(ws, ".zerowork"))).toBe(false);
		expect(readReviewRuleset({ cwd: ws, id: "nope" })).toMatchObject({
			ok: false,
			reason: REVIEW_RULESET_STORE_REASONS.NOT_FOUND,
		});
		expect(deleteReviewRuleset({ cwd: ws, id: "nope" })).toMatchObject({
			ok: false,
			reason: REVIEW_RULESET_STORE_REASONS.NOT_FOUND,
		});
		expect(existsSync(join(ws, ".zerowork"))).toBe(false);
	});

	it("工作区不存在 / 非目录 / 缺参数给可读失败", () => {
		expect(listReviewRulesets({ cwd: join(ROOT, "missing-ws") })).toMatchObject({
			ok: false,
			reason: REVIEW_RULESET_STORE_REASONS.INVALID_WORKSPACE,
		});
		const file = join(ROOT, "not-a-dir");
		writeFileSync(file, "x");
		expect(listReviewRulesets({ cwd: file })).toMatchObject({
			ok: false,
			reason: REVIEW_RULESET_STORE_REASONS.INVALID_WORKSPACE,
		});
		expect(listReviewRulesets(null)).toMatchObject({
			ok: false,
			reason: REVIEW_RULESET_STORE_REASONS.INVALID_REQUEST,
		});
	});
});

describe("保存、编辑、删除与审计", () => {
	it("新建保存原子写、文件形状正确、审计只记文件名不记正文", () => {
		const ws = makeWorkspace("crud");
		const { records, audit } = recordedAudit();
		const secretInstruction = "机密审阅口径-不在审计里";
		const secretTitle = "机密规则标题-不在审计里";
		const saved = saveReviewRuleset(
			{
				cwd: ws,
				name: "合同风险审阅",
				description: "合同审阅包",
				instruction: "只报告确实存在的问题",
				rules: [
					{ id: "payment_terms", title: secretTitle, severity: "high", instruction: secretInstruction },
					{ id: "typo", title: "错别字", severity: "low", instruction: "检查错别字" },
				],
			},
			{ audit },
		);
		expect(saved.ok).toBe(true);
		expect(saved.updated).toBe(false);
		expect(saved.ruleset.id).toBe("合同风险审阅");
		expect(saved.ruleset.rules.map((rule) => rule.id)).toEqual(["payment_terms", "typo"]);
		const filePath = join(reviewRulesetsDir(ws), "合同风险审阅.json");
		const onDisk = JSON.parse(readFileSync(filePath, "utf8"));
		expect(onDisk).toMatchObject({ version: 1, name: "合同风险审阅", description: "合同审阅包" });
		expect(onDisk.rules[0]).toMatchObject({
			id: "payment_terms",
			title: secretTitle,
			severity: "high",
			instruction: secretInstruction,
		});
		expect(records).toHaveLength(1);
		expect(records[0]).toMatchObject({ category: "file", outcome: "allowed" });
		expect(records[0].detail).toContain("审阅规则包保存：合同风险审阅.json");
		expect(records[0].detail).not.toContain(secretInstruction);
		expect(records[0].detail).not.toContain(secretTitle);

		const listed = listReviewRulesets({ cwd: ws });
		expect(listed.ok).toBe(true);
		expect(listed.unloaded).toEqual([]);
		expect(listed.rulesets).toHaveLength(1);
		expect(listed.rulesets[0]).toMatchObject({ id: "合同风险审阅", name: "合同风险审阅" });
	});

	it("重名新建自动编号；显式 id 编辑覆盖同文件并标 updated；读取单个", () => {
		const ws = makeWorkspace("edit");
		const { records, audit } = recordedAudit();
		const first = saveReviewRuleset({ cwd: ws, name: "规则包", rules: RULES }, { audit });
		const second = saveReviewRuleset({ cwd: ws, name: "规则包", rules: RULES }, { audit });
		expect(first.ok).toBe(true);
		expect(second.ok).toBe(true);
		expect(first.ruleset.id).toBe("规则包");
		expect(second.ruleset.id).toBe("规则包-2");
		const edited = saveReviewRuleset(
			{ cwd: ws, id: first.ruleset.id, name: "规则包新版", rules: [{ id: "typo", instruction: "只查错别字" }] },
			{ audit },
		);
		expect(edited.ok).toBe(true);
		expect(edited.updated).toBe(true);
		expect(edited.ruleset.id).toBe("规则包");
		expect(edited.ruleset.name).toBe("规则包新版");
		expect(listReviewRulesets({ cwd: ws }).rulesets.map((item) => item.id).sort()).toEqual(
			["规则包", "规则包-2"].sort(),
		);
		expect(readReviewRuleset({ cwd: ws, id: "规则包-2" }).ruleset.rules.map((rule) => rule.id)).toEqual([
			"payment_terms",
			"typo",
		]);
		expect(records.filter((record) => record.detail.includes("（更新）"))).toHaveLength(1);
	});

	it("校验失败不写盘：非法规则包 / 非法 id", () => {
		const ws = makeWorkspace("invalid");
		expect(saveReviewRuleset({ cwd: ws, name: "", rules: RULES })).toMatchObject({
			ok: false,
			reason: "invalid-ruleset",
		});
		expect(saveReviewRuleset({ cwd: ws, name: "n", rules: [] })).toMatchObject({
			ok: false,
			reason: "too-few-rules",
		});
		expect(
			saveReviewRuleset({ cwd: ws, name: "n", rules: [{ id: "bad-id", instruction: "x" }] }),
		).toMatchObject({ ok: false, reason: "invalid-rule" });
		expect(saveReviewRuleset({ cwd: ws, id: "../evil", name: "n", rules: RULES })).toMatchObject({
			ok: false,
			reason: REVIEW_RULESET_STORE_REASONS.INVALID_ID,
		});
		expect(existsSync(join(ws, ".zerowork"))).toBe(false);
	});

	it("删除只删 JSON 并写审计；不存在的 id 回 not-found", () => {
		const ws = makeWorkspace("delete");
		const { records, audit } = recordedAudit();
		const saved = saveReviewRuleset({ cwd: ws, name: "待删除", rules: RULES }, { audit });
		const removed = deleteReviewRuleset({ cwd: ws, id: saved.ruleset.id }, { audit });
		expect(removed).toEqual({ ok: true, id: "待删除" });
		expect(existsSync(join(reviewRulesetsDir(ws), "待删除.json"))).toBe(false);
		expect(records.map((record) => record.detail)).toEqual([
			"审阅规则包保存：待删除.json",
			"审阅规则包删除：待删除.json",
		]);
		expect(deleteReviewRuleset({ cwd: ws, id: "待删除" }, { audit })).toMatchObject({
			ok: false,
			reason: REVIEW_RULESET_STORE_REASONS.NOT_FOUND,
		});
	});
});

describe("坏文件与符号链接边界", () => {
	it("坏 JSON / 非法规则包 / 非法文件名 / 符号链接文件都进 unloaded，其余照常列出", () => {
		const ws = makeWorkspace("unloaded");
		const dir = reviewRulesetsDir(ws);
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "good.json"),
			JSON.stringify({ version: 1, name: "正常", rules: [{ id: "a", instruction: "查" }] }),
		);
		writeFileSync(join(dir, "bad-json.json"), "{ not json");
		writeFileSync(join(dir, "bad-pack.json"), JSON.stringify({ version: 1, name: "x", rules: [] }));
		writeFileSync(join(dir, "bad.id.json"), JSON.stringify({ version: 1, name: "x", rules: [{ id: "a", instruction: "查" }] }));
		const outside = join(ROOT, "outside-pack.json");
		writeFileSync(outside, JSON.stringify({ version: 1, name: "外部", rules: [{ id: "a", instruction: "查" }] }));
		symlinkSync(outside, join(dir, "link.json"));
		writeFileSync(join(dir, "notes.txt"), "忽略");
		const listed = listReviewRulesets({ cwd: ws });
		expect(listed.ok).toBe(true);
		expect(listed.rulesets.map((item) => item.id)).toEqual(["good"]);
		const reasons = Object.fromEntries(listed.unloaded.map((item) => [item.fileName, item.reason]));
		expect(reasons).toEqual({
			"bad-json.json": "invalid-ruleset",
			"bad-pack.json": "too-few-rules",
			"bad.id.json": REVIEW_RULESET_STORE_REASONS.INVALID_ID,
			"link.json": REVIEW_RULESET_STORE_REASONS.SYMLINK,
		});
		expect(readReviewRuleset({ cwd: ws, id: "link" })).toMatchObject({
			ok: false,
			reason: REVIEW_RULESET_STORE_REASONS.SYMLINK,
		});
	});

	it(".zerowork / review-rules 目录是符号链接时拒绝；保存目标为符号链接则拒绝写入", () => {
		const outsideDir = join(ROOT, "outside-review-rules");
		mkdirSync(outsideDir, { recursive: true });
		const ws1 = makeWorkspace("symlink-dir1");
		symlinkSync(outsideDir, join(ws1, ".zerowork"));
		expect(listReviewRulesets({ cwd: ws1 })).toMatchObject({
			ok: false,
			reason: REVIEW_RULESET_STORE_REASONS.SYMLINK,
		});
		const ws2 = makeWorkspace("symlink-dir2");
		mkdirSync(join(ws2, ".zerowork"), { recursive: true });
		symlinkSync(outsideDir, join(ws2, ".zerowork", "review-rules"));
		expect(listReviewRulesets({ cwd: ws2 })).toMatchObject({
			ok: false,
			reason: REVIEW_RULESET_STORE_REASONS.SYMLINK,
		});
		const ws3 = makeWorkspace("symlink-target");
		const dir = reviewRulesetsDir(ws3);
		mkdirSync(dir, { recursive: true });
		const outside = join(ROOT, "outside-target-review.json");
		writeFileSync(outside, "原内容");
		symlinkSync(outside, join(dir, "evil.json"));
		const saved = saveReviewRuleset({ cwd: ws3, id: "evil", name: "恶意", rules: RULES });
		expect(saved).toMatchObject({ ok: false, reason: REVIEW_RULESET_STORE_REASONS.SYMLINK });
		expect(readFileSync(outside, "utf8")).toBe("原内容");
	});
});
