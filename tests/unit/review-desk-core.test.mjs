/**
 * 文档审阅规则台核心纯逻辑（`src/main/daemon/review-core.js`，#782）单元测试。
 *
 * 守六件事：
 *   1. 规则包校验（名称 / 描述 / 补充说明 / 1–30 条规则 / id 规则 / 严重级别 / 重复 / 长度）；
 *   2. 提示词组装（规则清单、严重级别、输出形状、截断标注、空文本拒绝）；
 *   3. 输出解析：围栏 / 前后说明取 JSON、未知规则与非对象跳过、去重、50 条上限、
 *      严重级别取规则定义、引文空白压缩后核验（verified / unverified）与截断提示；
 *   4. 非法输出拒绝（空 / 非 JSON / 缺 findings / findings 非数组 / 规则包无效）；
 *   5. Markdown 审阅报告：总览计数、按文档分节、已采纳才输出正文、失败 / 已取消 / 无发现说明；
 *   6. 报告文件名清理、时间戳、重名编号、长度上限与 Windows 保留名。
 */
import { describe, expect, it } from "vitest";
import {
	REVIEW_MAX_COMMENT_CHARS,
	REVIEW_MAX_FINDINGS,
	REVIEW_MAX_QUOTE_CHARS,
	REVIEW_MAX_RULE_ID_LENGTH,
	REVIEW_MAX_RULES,
	REVIEW_REASONS,
	REVIEW_SEVERITIES,
	REVIEW_SEVERITY_LABELS,
	buildReviewPrompt,
	buildReviewReportFileName,
	isValidReviewRuleId,
	normalizeReviewRuleset,
	parseReviewOutput,
	renderReviewReport,
	ruleLabel,
} from "../../src/main/daemon/review-core.js";

function expectFail(result, reason, includes = "") {
	expect(result.ok).toBe(false);
	expect(result.reason).toBe(reason);
	expect(REVIEW_REASONS).toContain(result.reason);
	if (includes !== "") expect(result.message).toContain(includes);
}

const RULESET = normalizeReviewRuleset({
	name: "合同风险审阅",
	description: "检查合同主要风险",
	instruction: "只报告确实存在的问题",
	rules: [
		{ id: "payment_terms", title: "付款条款", severity: "high", instruction: "检查付款节点与账期" },
		{ id: "liability", title: "违约责任", severity: "medium", instruction: "检查违约责任是否对等" },
		{ id: "typo", title: "", severity: "low", instruction: "检查错别字" },
	],
}).ruleset;

const SOURCE = "甲方应在验收后 30 日内支付全部货款。\n如逾期，乙方应承担相应责任。\n本协议自双方签字之日起生效。";

function parseRaw(value, overrides = {}) {
	return parseReviewOutput(typeof value === "string" ? value : JSON.stringify(value), {
		ruleset: RULESET,
		sourceText: SOURCE,
		...overrides,
	});
}

describe("规则包校验", () => {
	it("合法规则包：默认 severity=medium、空标题允许、ruleLabel 回落 id", () => {
		expect(REVIEW_SEVERITIES).toEqual(["high", "medium", "low"]);
		expect(REVIEW_SEVERITY_LABELS).toEqual({ high: "高", medium: "中", low: "低" });
		expect(isValidReviewRuleId("payment_terms")).toBe(true);
		expect(isValidReviewRuleId("_x1")).toBe(true);
		expect(isValidReviewRuleId("bad-id")).toBe(false);
		expect(isValidReviewRuleId(`a${"b".repeat(REVIEW_MAX_RULE_ID_LENGTH)}`)).toBe(false);
		expect(ruleLabel({ id: "x", title: " 标题 " })).toBe("标题");
		expect(ruleLabel({ id: "x", title: "" })).toBe("x");
		expect(ruleLabel(null)).toBe("");
		const result = normalizeReviewRuleset({
			name: "  公文规范 ",
			rules: [{ id: "typo", instruction: " 查错别字 " }, { id: "date", title: "日期", severity: "low", instruction: "查日期" }],
		});
		expect(result).toEqual({
			ok: true,
			ruleset: {
				name: "公文规范",
				description: "",
				instruction: "",
				rules: [
					{ id: "typo", title: "", severity: "medium", instruction: "查错别字" },
					{ id: "date", title: "日期", severity: "low", instruction: "查日期" },
				],
			},
		});
	});

	it("方案级校验：名称 / 描述 / 补充说明 / 规则数量", () => {
		const base = { name: "n", rules: [{ id: "a", instruction: "查" }] };
		expectFail(normalizeReviewRuleset(null), "invalid-ruleset");
		expectFail(normalizeReviewRuleset({ rules: base.rules }), "invalid-ruleset", "名称");
		expectFail(normalizeReviewRuleset({ ...base, name: "  " }), "invalid-ruleset", "名称");
		expectFail(normalizeReviewRuleset({ ...base, name: "x".repeat(61) }), "invalid-ruleset", "60");
		expectFail(normalizeReviewRuleset({ ...base, description: 1 }), "invalid-ruleset", "描述");
		expectFail(normalizeReviewRuleset({ ...base, description: "x".repeat(201) }), "invalid-ruleset", "描述");
		expectFail(normalizeReviewRuleset({ ...base, instruction: {} }), "invalid-ruleset", "补充说明");
		expectFail(normalizeReviewRuleset({ ...base, instruction: "x".repeat(2001) }), "invalid-ruleset", "补充说明");
		expectFail(normalizeReviewRuleset({ ...base, rules: [] }), "too-few-rules", "至少");
		expectFail(normalizeReviewRuleset({ ...base, rules: "x" }), "invalid-rule", "数组");
		const many = Array.from({ length: REVIEW_MAX_RULES + 1 }, (_, i) => ({ id: `r${i}`, instruction: "查" }));
		expectFail(normalizeReviewRuleset({ ...base, rules: many }), "too-many-rules", String(REVIEW_MAX_RULES));
	});

	it("规则级校验：id / title / severity / instruction / 重复（带 ruleIndex）", () => {
		const pack = (rules) => normalizeReviewRuleset({ name: "n", rules });
		expectFail(pack([null]), "invalid-rule", "对象");
		expectFail(pack([{ id: "bad-id", instruction: "查" }]), "invalid-rule", "id 不合法");
		expectFail(pack([{ id: "1a", instruction: "查" }]), "invalid-rule", "不能以数字开头");
		expectFail(pack([{ id: "", instruction: "查" }]), "invalid-rule", "id 不合法");
		expectFail(pack([{ id: "a", title: 1, instruction: "查" }]), "invalid-rule", "标题");
		expectFail(pack([{ id: "a", title: "x".repeat(61), instruction: "查" }]), "invalid-rule", "60");
		expectFail(pack([{ id: "a", severity: "critical", instruction: "查" }]), "invalid-rule", "严重级别");
		expectFail(pack([{ id: "a", severity: 1, instruction: "查" }]), "invalid-rule", "严重级别");
		expectFail(pack([{ id: "a" }]), "invalid-rule", "审阅口径");
		expectFail(pack([{ id: "a", instruction: "  " }]), "invalid-rule", "审阅口径");
		expectFail(pack([{ id: "a", instruction: 1 }]), "invalid-rule", "审阅口径");
		expectFail(pack([{ id: "a", instruction: "x".repeat(501) }]), "invalid-rule", "500");
		const dup = pack([{ id: "a", instruction: "查" }, { id: "a", instruction: "再查" }]);
		expectFail(dup, "duplicate-rule", "重复声明");
		expect(dup.ruleIndex).toBe(1);
		const secondBad = pack([{ id: "ok", instruction: "查" }, { id: "bad-id", instruction: "查" }]);
		expect(secondBad.ruleIndex).toBe(1);
	});
});

describe("提示词组装", () => {
	it("包含补充说明、规则清单（id / 标题 / 严重级别中文 / 口径）、输出形状与文档信息", () => {
		const result = buildReviewPrompt({
			ruleset: RULESET,
			docName: "合同.md",
			ext: ".md",
			text: SOURCE,
			totalPages: 2,
		});
		expect(result.ok).toBe(true);
		const prompt = result.prompt;
		expect(prompt).toContain("只报告确实存在的问题");
		expect(prompt).toContain("- payment_terms（付款条款）[严重级别：高]：检查付款节点与账期");
		expect(prompt).toContain("- liability（违约责任）[严重级别：中]：检查违约责任是否对等");
		expect(prompt).toContain("- typo（typo）[严重级别：低]：检查错别字");
		expect(prompt).toContain('"findings"');
		expect(prompt).toContain("不要为了凑数编造发现");
		expect(prompt).toContain("- 名称：合同.md");
		expect(prompt).toContain("- 页数：共 2 页");
		expect(prompt).toContain(SOURCE);
		expect(prompt).not.toContain("原文过长");
	});

	it("无补充说明给占位；截断（传入或超限）前后标注；空文本 / 无效规则包拒绝", () => {
		const noInstruction = buildReviewPrompt({
			ruleset: { ...RULESET, instruction: "" },
			docName: "a.md",
			ext: ".md",
			text: "内容",
		});
		expect(noInstruction.prompt).toContain("（无额外说明）");
		const truncated = buildReviewPrompt({
			ruleset: RULESET,
			docName: "a.md",
			ext: ".md",
			text: "x".repeat(20),
			maxChars: 10,
		});
		expect(truncated.prompt).toContain("仅提供前 10 字");
		expect(truncated.prompt).toContain("（以下仅为原文的前 10 字，原文过长已截断）");
		expect(truncated.prompt).toContain("（以上仅为原文的前 10 字，原文过长已截断）");
		expectFail(buildReviewPrompt({ ruleset: RULESET, text: "   " }), "invalid-output", "文本内容");
		expectFail(buildReviewPrompt({ ruleset: { rules: [] }, text: "x" }), "invalid-ruleset");
	});
});

describe("解析审阅输出与引文核验", () => {
	it("命中原文 → verified；未命中 / 缺引文 → unverified；未知规则与非对象跳过；严重级别取规则定义", () => {
		const result = parseRaw({
			findings: [
				{
					rule_id: "payment_terms",
					quote: "甲方应在验收后 30 日内支付全部货款。",
					comment: " 付款节点仅写验收后 ",
					suggestion: " 建议补充验收标准与逾期利息 ",
					severity: "low",
				},
				{
					rule_id: "liability",
					quote: "原文里没有这句话",
					comment: "违约责任不明确",
					suggestion: "补充违约赔偿方式",
				},
				{ rule_id: "typo", quote: "", comment: "存在错别字", suggestion: "改为正确写法" },
				{ rule_id: "unknown_rule", quote: "x", comment: "忽略", suggestion: "忽略" },
				"not-object",
				null,
			],
		});
		expect(result.ok).toBe(true);
		expect(result.findings).toHaveLength(3);
		expect(result.findings[0]).toEqual({
			ruleId: "payment_terms",
			ruleTitle: "付款条款",
			severity: "high",
			quote: "甲方应在验收后 30 日内支付全部货款。",
			comment: "付款节点仅写验收后",
			suggestion: "建议补充验收标准与逾期利息",
			status: "verified",
		});
		expect(result.findings[1].status).toBe("unverified");
		expect(result.findings[1].message).toContain("未在原文中找到");
		expect(result.findings[1].severity).toBe("medium");
		expect(result.findings[2]).toMatchObject({
			ruleId: "typo",
			ruleTitle: "typo",
			severity: "low",
			status: "unverified",
		});
		expect(result.findings[2].message).toContain("缺少原文引文");
		expect(result.counts).toEqual({ total: 3, verified: 1, unverified: 2 });
	});

	it("引文空白压缩后仍能命中；ruleId 驼峰兼容；对象缺少 quote 视为缺引文", () => {
		const whitespace = parseRaw({
			findings: [{ rule_id: "payment_terms", quote: "甲方应在验收后\n   30 日内", comment: "x", suggestion: "y" }],
		});
		expect(whitespace.findings[0].status).toBe("verified");
		const camel = parseRaw({ findings: [{ ruleId: "liability", quote: "如逾期", comment: "x", suggestion: "y" }] });
		expect(camel.findings[0].ruleId).toBe("liability");
		expect(camel.findings[0].status).toBe("verified");
	});

	it("从代码围栏与前后说明中取出 JSON 对象", () => {
		const fenced = parseReviewOutput(
			'```json\n{"findings":[{"rule_id":"typo","quote":"签字之日起生效","comment":"c","suggestion":"s"}]}\n```',
			{ ruleset: RULESET, sourceText: SOURCE },
		);
		expect(fenced.ok).toBe(true);
		expect(fenced.findings[0].status).toBe("verified");
		const chatter = parseReviewOutput(
			'以下是审阅结果：\n{"findings":[]}\n希望有帮助。',
			{ ruleset: RULESET, sourceText: SOURCE },
		);
		expect(chatter).toEqual({ ok: true, findings: [], counts: { total: 0, verified: 0, unverified: 0 } });
	});

	it("去重（同规则 + 归一化引文）与 50 条上限；空引文按 comment 兜底去重", () => {
		const dup = parseRaw({
			findings: [
				{ rule_id: "typo", quote: "如逾期", comment: "第一次", suggestion: "" },
				{ rule_id: "typo", quote: "如逾期 ", comment: "第二次", suggestion: "" },
				{ rule_id: "liability", quote: "如逾期", comment: "不同规则", suggestion: "" },
				{ rule_id: "typo", quote: "", comment: "空引文一", suggestion: "" },
				{ rule_id: "typo", quote: "", comment: "空引文一", suggestion: "" },
			],
		});
		expect(dup.findings).toHaveLength(3);
		expect(dup.findings[0].comment).toBe("第一次");
		expect(dup.findings[1].ruleId).toBe("liability");
		const many = Array.from({ length: REVIEW_MAX_FINDINGS + 5 }, (_, i) => ({
			rule_id: "typo",
			quote: "",
			comment: `问题 ${i}`,
			suggestion: "",
		}));
		const capped = parseRaw({ findings: many });
		expect(capped.findings).toHaveLength(REVIEW_MAX_FINDINGS);
		expect(capped.counts.total).toBe(REVIEW_MAX_FINDINGS);
	});

	it("引文 / 问题说明 / 建议超长截断并在 message 说明", () => {
		const longQuote = `甲方应在验收后 ${"x".repeat(REVIEW_MAX_QUOTE_CHARS + 10)}`;
		const source = longQuote;
		const result = parseReviewOutput(
			JSON.stringify({
				findings: [
					{
						rule_id: "payment_terms",
						quote: longQuote,
						comment: "c".repeat(REVIEW_MAX_COMMENT_CHARS + 5),
						suggestion: "s".repeat(1005),
					},
				],
			}),
			{ ruleset: RULESET, sourceText: source },
		);
		const finding = result.findings[0];
		expect(Array.from(finding.quote).length).toBe(REVIEW_MAX_QUOTE_CHARS);
		expect(finding.status).toBe("verified");
		expect(finding.message).toContain("引文超过 500 字符");
		expect(Array.from(finding.comment).length).toBe(REVIEW_MAX_COMMENT_CHARS);
		expect(Array.from(finding.suggestion).length).toBe(1000);
		expect(finding.message).toContain("问题说明超过");
		expect(finding.message).toContain("建议改法超过");
	});

	it("非法输出：空 / 非字符串 / 非 JSON / JSON 数组 / 缺 findings / findings 非数组 / 规则包无效", () => {
		expectFail(parseRaw(""), "invalid-output", "没有返回任何内容");
		expectFail(parseRaw(null), "invalid-output");
		expectFail(parseRaw("not json at all"), "invalid-output", "不是合法的 JSON");
		expectFail(parseRaw("[1,2,3]"), "invalid-output");
		expectFail(parseRaw({}), "invalid-output", "findings");
		expectFail(parseRaw({ findings: "nope" }), "invalid-output", "findings");
		expectFail(parseReviewOutput('{"findings":[]}', { ruleset: { rules: [] }, sourceText: SOURCE }), "invalid-ruleset");
	});
});

describe("审阅报告渲染", () => {
	const NOW = new Date(2026, 11, 27, 9, 7, 0);

	it("Markdown 报告：总览计数、按文档分节、只输出已采纳发现、引文引用块与核对状态", () => {
		const report = renderReviewReport({
			ruleset: RULESET,
			now: NOW,
			files: [
				{
					name: "合同.md",
					relPath: "合同.md",
					status: "done",
					findings: [
						{
							ruleId: "payment_terms",
							ruleTitle: "付款条款",
							severity: "high",
							quote: "甲方应在验收后 30 日内支付全部货款。",
							comment: "付款节点不完整",
							suggestion: "补充验收标准与逾期利息",
							status: "verified",
							included: true,
						},
						{
							ruleId: "liability",
							ruleTitle: "违约责任",
							severity: "medium",
							quote: "如逾期\n乙方应承担相应责任。",
							comment: "责任不对等",
							suggestion: "明确赔偿上限与方式",
							status: "unverified",
							message: "引文未在原文中找到",
							included: true,
						},
						{
							ruleId: "typo",
							ruleTitle: "typo",
							severity: "low",
							quote: "被忽略的引文",
							comment: "被忽略的说明",
							suggestion: "被忽略的建议",
							status: "verified",
							included: false,
						},
					],
				},
				{
					name: "会议纪要.txt",
					relPath: "会议纪要.txt",
					status: "done",
					findings: [],
				},
				{
					name: "损坏.docx",
					relPath: "损坏.docx",
					status: "failed",
					error: "读取文档失败：损坏.docx（坏 zip）",
					findings: [],
				},
				{
					name: "待续.md",
					relPath: "待续.md",
					status: "cancelled",
					findings: [],
				},
			],
		});
		expect(report).toContain("# 审阅报告 · 合同风险审阅");
		expect(report).toContain("- 生成时间：2026-12-27 09:07");
		expect(report).toContain("- 规则包说明：检查合同主要风险");
		expect(report).toContain("- 文档：共 4 份（完成 2 · 失败 1 · 已取消 1）");
		expect(report).toContain("- 发现：已采纳 2 条（已核对 1 · 待核对 1） · 已忽略 1 条");
		expect(report).toContain("## 1. 合同.md");
		expect(report).toContain("- 已采纳 2 条 · 已忽略 1 条");
		expect(report).toContain("### [高] 付款条款（payment_terms）");
		expect(report).toContain("- 引文核对：已核对");
		expect(report).toContain("> 甲方应在验收后 30 日内支付全部货款。");
		expect(report).toContain("**问题**：付款节点不完整");
		expect(report).toContain("**建议**：补充验收标准与逾期利息");
		expect(report).toContain("### [中] 违约责任（liability）");
		expect(report).toContain("- 引文核对：待核对（引文未在原文中找到）");
		expect(report).toContain("> 如逾期\n> 乙方应承担相应责任。");
		expect(report).not.toContain("被忽略的引文");
		expect(report).not.toContain("被忽略的说明");
		expect(report).toContain("## 2. 会议纪要.txt");
		expect(report).toContain("- 未发现需要纳入报告的问题");
		expect(report).toContain("## 3. 损坏.docx");
		expect(report).toContain("- 审阅失败：读取文档失败：损坏.docx（坏 zip）");
		expect(report).toContain("## 4. 待续.md");
		expect(report).toContain("- 已取消，未完成审阅");
		expect(report.endsWith("\n")).toBe(true);
	});

	it("无采纳发现时说明已忽略数；空发现 / 空建议用占位；空 files 仍输出标题总览", () => {
		const report = renderReviewReport({
			ruleset: RULESET,
			now: NOW,
			files: [
				{
					name: "a.md",
					relPath: "a.md",
					status: "done",
					findings: [
						{ ruleId: "typo", ruleTitle: "", severity: "low", quote: "", comment: "", suggestion: "", status: "unverified", included: false },
					],
				},
			],
		});
		expect(report).toContain("- 未发现需要纳入报告的问题（已忽略 1 条）");
		expect(report).toContain("- 发现：已采纳 0 条（已核对 0 · 待核对 0） · 已忽略 1 条");

		const placeholders = renderReviewReport({
			ruleset: RULESET,
			now: NOW,
			files: [
				{
					name: "b.md",
					status: "done",
					findings: [
						{ ruleId: "typo", ruleTitle: "", severity: "low", quote: "", comment: "", suggestion: "", status: "unverified", included: true },
					],
				},
			],
		});
		expect(placeholders).toContain("### [低] typo（typo）");
		expect(placeholders).toContain("> （无原文引文）");
		expect(placeholders).toContain("**问题**：（未填写）");
		expect(placeholders).toContain("**建议**：（未填写）");

		const empty = renderReviewReport({ ruleset: RULESET, files: [], now: NOW });
		expect(empty).toContain("# 审阅报告 · 合同风险审阅");
		expect(empty).toContain("- 文档：共 0 份（完成 0 · 失败 0 · 已取消 0）");
	});
});

describe("报告文件名", () => {
	const NOW = new Date(2026, 11, 27, 9, 7, 0);

	it("默认命名含规则包名与时间戳；清理非法字符与保留名；空名回落", () => {
		expect(buildReviewReportFileName({ rulesetName: "合同风险审阅", now: NOW })).toBe(
			"审阅报告-合同风险审阅-20261227-0907.md",
		);
		expect(buildReviewReportFileName({ rulesetName: "a/b:c*d? 规范", now: NOW })).toBe(
			"审阅报告-abcd 规范-20261227-0907.md",
		);
		expect(buildReviewReportFileName({ rulesetName: "CON", now: NOW })).toBe(
			"审阅报告-_CON-20261227-0907.md",
		);
		expect(buildReviewReportFileName({ rulesetName: "  ", now: NOW })).toBe(
			"审阅报告-审阅结果-20261227-0907.md",
		);
	});

	it("重名大小写不敏感追加（2）（3）；支持 Set / 数组 / 函数；超长截断保留扩展名", () => {
		const first = buildReviewReportFileName({ rulesetName: "合同", now: NOW });
		expect(buildReviewReportFileName({ rulesetName: "合同", now: NOW, taken: new Set([first]) })).toBe(
			"审阅报告-合同-20261227-0907（2）.md",
		);
		expect(
			buildReviewReportFileName({
				rulesetName: "合同",
				now: NOW,
				taken: [first.toUpperCase(), "审阅报告-合同-20261227-0907（2）.md"],
			}),
		).toBe("审阅报告-合同-20261227-0907（3）.md");
		expect(
			buildReviewReportFileName({
				rulesetName: "合同",
				now: NOW,
				taken: (candidate) => candidate === "审阅报告-合同-20261227-0907.md",
			}),
		).toBe("审阅报告-合同-20261227-0907（2）.md");
		const longName = buildReviewReportFileName({ rulesetName: "字".repeat(200), now: NOW });
		expect(longName.endsWith(".md")).toBe(true);
		expect(Array.from(longName).length).toBeLessThanOrEqual(100);
		const alwaysTaken = buildReviewReportFileName({ rulesetName: "合同", now: NOW, taken: () => true });
		expect(alwaysTaken.endsWith(".md")).toBe(true);
		expect(Array.from(alwaysTaken).length).toBeLessThanOrEqual(100);
	});
});
