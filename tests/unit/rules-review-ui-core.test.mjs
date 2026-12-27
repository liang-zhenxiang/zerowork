/**
 * 文档审阅规则台界面侧纯逻辑（`src/renderer/src/rules-review-core.js`，#784）单元测试。
 *
 * 守六件事：
 *   1. 步骤、上限、文件类型与筛选（md / txt 归「文本」）；
 *   2. 规则草稿与规则包草稿校验（与 daemon 同口径，带 ruleIndex）；
 *   3. 第 1 步能否继续与选择摘要；
 *   4. 严重级别 / 发现核对状态 / 文档状态文案与档位；
 *   5. 发现计数、筛选（全部 / 已采纳 / 已忽略）与作业进度 / 摘要；
 *   6. 事件归并（只认当前 jobId、终态不回退）与导出摘要。
 */
import { describe, expect, it } from "vitest";
import {
	RULES_REVIEW_FINDING_FILTERS,
	RULES_REVIEW_FINDING_STATUS_META,
	RULES_REVIEW_STEPS,
	RULES_REVIEW_TYPE_FILTERS,
	RULES_REVIEW_SEVERITIES,
	applyRulesReviewEvent,
	canProceedStep1,
	fileStatusLabel,
	fileStatusTone,
	filterFindings,
	filterRulesReviewFiles,
	findingCounts,
	findingStatusLabel,
	findingStatusTone,
	formatRulesReviewBytes,
	formatRulesReviewFileCounts,
	formatRulesReviewFindingCounts,
	jobProgressPercent,
	jobSummaryText,
	newRuleDraft,
	newRulesetDraft,
	reviewRuleLabel,
	ruleChips,
	rulesReviewExportSummary,
	rulesReviewFileKind,
	rulesReviewFileTypeLabel,
	rulesReviewSelectionSummary,
	rulesetToDraft,
	sampleToDraft,
	severityLabel,
	severityTone,
	validateRulesetDraft,
} from "../../src/renderer/src/rules-review-core.js";

const RULES = [
	{ id: "payment_terms", title: "付款条款", severity: "high", instruction: "检查付款节点与账期" },
	{ id: "typo", title: "", severity: "low", instruction: "检查错别字" },
];

describe("常量、文件类型与筛选", () => {
	it("三步与上限常量稳定", () => {
		expect(RULES_REVIEW_STEPS.map((item) => item.label)).toEqual(["选文档与规则包", "确认并运行", "审阅与导出"]);
		expect(RULES_REVIEW_SEVERITIES.map((item) => item.id)).toEqual(["high", "medium", "low"]);
		expect(RULES_REVIEW_SEVERITIES.map((item) => item.label)).toEqual(["高", "中", "低"]);
		expect(RULES_REVIEW_TYPE_FILTERS.map((item) => item.label)).toEqual(["全部", "PDF", "Word", "文本"]);
		expect(RULES_REVIEW_FINDING_FILTERS.map((item) => item.id)).toEqual(["all", "accepted", "ignored"]);
	});

	it("扩展名 → kind / 类型标签", () => {
		expect(rulesReviewFileKind("a.pdf")).toBe("pdf");
		expect(rulesReviewFileKind({ name: "合同.DOCX" })).toBe("word");
		expect(rulesReviewFileKind("说明.md")).toBe("markdown");
		expect(rulesReviewFileKind("说明.markdown")).toBe("markdown");
		expect(rulesReviewFileKind("note.txt")).toBe("text");
		expect(rulesReviewFileKind("data.json")).toBe("other");
		expect(rulesReviewFileTypeLabel("a.pdf")).toBe("PDF");
		expect(rulesReviewFileTypeLabel("a.docx")).toBe("Word");
		expect(rulesReviewFileTypeLabel("a.md")).toBe("Markdown");
		expect(rulesReviewFileTypeLabel("a.txt")).toBe("文本");
		expect(rulesReviewFileTypeLabel("a.json")).toBe("文档");
	});

	it("筛选：搜索名称 / 路径 / 目录，类型筛选把 md 与 txt 归到「文本」", () => {
		const files = [
			{ name: "合同.pdf", path: "合同.pdf", dir: "." },
			{ name: "模板.docx", path: "文档/模板.docx", dir: "文档" },
			{ name: "纪要.md", path: "会议/纪要.md", dir: "会议" },
			{ name: "备注.txt", path: "备注.txt", dir: "." },
			{ name: "数据.json", path: "数据.json", dir: "." },
		];
		expect(filterRulesReviewFiles(files, { query: "" }).map((file) => file.name)).toHaveLength(5);
		expect(filterRulesReviewFiles(files, { typeFilter: "pdf" }).map((file) => file.name)).toEqual(["合同.pdf"]);
		expect(filterRulesReviewFiles(files, { typeFilter: "word" }).map((file) => file.name)).toEqual(["模板.docx"]);
		expect(filterRulesReviewFiles(files, { typeFilter: "text" }).map((file) => file.name)).toEqual([
			"纪要.md",
			"备注.txt",
		]);
		expect(filterRulesReviewFiles(files, { query: "会议" }).map((file) => file.name)).toEqual(["纪要.md"]);
		expect(filterRulesReviewFiles(files, { query: "DOCX" }).map((file) => file.name)).toEqual(["模板.docx"]);
		expect(filterRulesReviewFiles(files, { query: "不存在" })).toEqual([]);
		expect(filterRulesReviewFiles(null, {})).toEqual([]);
		expect(filterRulesReviewFiles([null, "x", { name: "ok.md", path: "ok.md" }], {})).toHaveLength(1);
	});

	it("formatRulesReviewBytes", () => {
		expect(formatRulesReviewBytes(0)).toBe("0 B");
		expect(formatRulesReviewBytes(1536)).toBe("1.5 KB");
		expect(formatRulesReviewBytes(2 * 1024 * 1024)).toBe("2.0 MB");
		expect(formatRulesReviewBytes(-1)).toBe("—");
	});
});

describe("规则、草稿与校验", () => {
	it("reviewRuleLabel 回落 id；ruleChips 最多 N 个并给 +N", () => {
		expect(reviewRuleLabel({ id: "a", title: " 标题 " })).toBe("标题");
		expect(reviewRuleLabel({ id: "a", title: "  " })).toBe("a");
		expect(reviewRuleLabel({ id: "" })).toBe("未命名规则");
		expect(reviewRuleLabel(null)).toBe("未命名规则");
		const rules = Array.from({ length: 6 }, (_, i) => ({ id: `r${i}`, title: i === 1 ? "" : `规则${i}` }));
		expect(ruleChips(rules)).toEqual({ labels: ["规则0", "r1", "规则2", "规则3"], extra: 2 });
		expect(ruleChips(rules, 2)).toEqual({ labels: ["规则0", "r1"], extra: 4 });
		expect(ruleChips(null)).toEqual({ labels: [], extra: 0 });
	});

	it("newRuleDraft / newRulesetDraft / rulesetToDraft / sampleToDraft", () => {
		expect(newRuleDraft()).toEqual({ id: "", title: "", severity: "medium", instruction: "" });
		expect(newRuleDraft({ id: "x", title: " 标题 ", severity: "low", instruction: " 查 " })).toEqual({
			id: "x",
			title: " 标题 ",
			severity: "low",
			instruction: " 查 ",
		});
		expect(newRuleDraft({ severity: "bad" }).severity).toBe("medium");
		expect(newRulesetDraft()).toEqual({
			mode: "new",
			id: "",
			name: "",
			description: "",
			instruction: "",
			rules: [{ id: "", title: "", severity: "medium", instruction: "" }],
		});
		expect(
			rulesetToDraft({ id: "s1", name: "方案", description: "d", instruction: "i", rules: RULES }),
		).toEqual({
			mode: "edit",
			id: "s1",
			name: "方案",
			description: "d",
			instruction: "i",
			rules: [
				{ id: "payment_terms", title: "付款条款", severity: "high", instruction: "检查付款节点与账期" },
				{ id: "typo", title: "", severity: "low", instruction: "检查错别字" },
			],
		});
		expect(rulesetToDraft({ name: "空", rules: [] }).rules).toHaveLength(1);
		expect(
			sampleToDraft({ key: "contract", name: "合同风险审阅", description: "d", instruction: "i", rules: RULES }),
		).toMatchObject({ mode: "new", id: "", name: "合同风险审阅", description: "d", instruction: "i" });
	});

	it("validateRulesetDraft 成功：trim、默认值、新建不带 id、编辑带 id", () => {
		const result = validateRulesetDraft({
			mode: "new",
			name: " 合同审阅 ",
			description: " 描述 ",
			instruction: " 说明 ",
			rules: [
				{ id: " payment_terms ", title: " 付款条款 ", severity: "high", instruction: " 口径 " },
				{ id: "typo", instruction: "查错别字" },
			],
		});
		expect(result).toEqual({
			ok: true,
			payload: {
				name: "合同审阅",
				description: "描述",
				instruction: "说明",
				rules: [
					{ id: "payment_terms", title: "付款条款", severity: "high", instruction: "口径" },
					{ id: "typo", title: "", severity: "medium", instruction: "查错别字" },
				],
			},
		});
		const edited = validateRulesetDraft({
			mode: "edit",
			id: "s1",
			name: "新名",
			description: "",
			instruction: "",
			rules: [{ id: "a", instruction: "查" }],
		});
		expect(edited.ok).toBe(true);
		expect(edited.payload.id).toBe("s1");
	});

	it("validateRulesetDraft 失败：方案级与规则级（带 ruleIndex）", () => {
		const base = { name: "n", description: "", instruction: "", rules: [{ id: "a", instruction: "查" }] };
		expect(validateRulesetDraft(null).message).toContain("名称");
		expect(validateRulesetDraft({ ...base, name: "  " }).message).toContain("名称");
		expect(validateRulesetDraft({ ...base, name: "x".repeat(61) }).message).toContain("60");
		expect(validateRulesetDraft({ ...base, description: "x".repeat(201) }).message).toContain("描述");
		expect(validateRulesetDraft({ ...base, instruction: "x".repeat(2001) }).message).toContain("补充说明");
		expect(validateRulesetDraft({ ...base, rules: [] }).message).toContain("至少");
		const many = Array.from({ length: 31 }, (_, i) => ({ id: `r${i}`, instruction: "查" }));
		expect(validateRulesetDraft({ ...base, rules: many }).message).toContain("最多 30");
		const failAt = (rules) => validateRulesetDraft({ ...base, rules });
		expect(failAt([null])).toMatchObject({ ruleIndex: 0 });
		expect(failAt([{ id: "bad-id", instruction: "查" }]).message).toContain("id 不合法");
		expect(failAt([{ id: "1a", instruction: "查" }]).message).toContain("不能以数字开头");
		expect(failAt([{ id: "a", title: 1, instruction: "查" }]).message).toContain("标题");
		expect(failAt([{ id: "a", title: "x".repeat(61), instruction: "查" }]).message).toContain("60");
		expect(failAt([{ id: "a", severity: "critical", instruction: "查" }]).message).toContain("严重级别");
		expect(failAt([{ id: "a", instruction: "" }]).message).toContain("审阅口径");
		expect(failAt([{ id: "a", instruction: "x".repeat(501) }]).message).toContain("500");
		const dup = failAt([
			{ id: "a", instruction: "查" },
			{ id: "a", instruction: "再查" },
		]);
		expect(dup).toMatchObject({ ruleIndex: 1 });
		expect(dup.message).toContain("重复声明");
	});
});

describe("第 1 步校验与摘要", () => {
	it("canProceedStep1：文档数量与规则包是否有规则", () => {
		const ruleset = { name: "规则包", rules: [{ id: "a", instruction: "查" }] };
		expect(canProceedStep1({ selectedCount: 0, ruleset })).toEqual({
			ok: false,
			message: "至少选择 1 份文档",
		});
		expect(canProceedStep1({ selectedCount: 1, ruleset: undefined }).message).toContain("审阅规则包");
		expect(canProceedStep1({ selectedCount: 1, ruleset: { name: "x", rules: [] } }).message).toContain("没有规则");
		expect(canProceedStep1({ selectedCount: 21, ruleset }).message).toContain("最多选择 20 份");
		expect(canProceedStep1({ selectedCount: 1, ruleset })).toEqual({ ok: true });
		expect(canProceedStep1(null)).toEqual({ ok: false, message: "至少选择 1 份文档" });
	});

	it("rulesReviewSelectionSummary", () => {
		expect(
			rulesReviewSelectionSummary({ selectedCount: 3, ruleset: { name: "合同风险审阅", rules: RULES } }),
		).toBe("已选 3 份文档 · 合同风险审阅 · 2 条规则");
		expect(rulesReviewSelectionSummary({ selectedCount: 0, ruleset: undefined })).toBe(
			"已选 0 份文档 · 未选择规则包 · 0 条规则",
		);
		expect(rulesReviewSelectionSummary(null)).toBe("已选 0 份文档 · 未选择规则包 · 0 条规则");
	});
});

describe("状态文案、计数与发现筛选", () => {
	it("严重级别 / 发现核对状态 / 文档状态文案与档位", () => {
		expect(severityLabel("high")).toBe("高");
		expect(severityLabel("medium")).toBe("中");
		expect(severityLabel("low")).toBe("低");
		expect(severityLabel("unknown")).toBe("中");
		expect(severityTone("high")).toBe("error");
		expect(severityTone("medium")).toBe("warn");
		expect(severityTone("low")).toBe("muted");
		expect(Object.keys(RULES_REVIEW_FINDING_STATUS_META)).toEqual(["verified", "unverified"]);
		expect(findingStatusLabel("verified")).toBe("已核对");
		expect(findingStatusLabel("unverified")).toBe("待核对");
		expect(findingStatusLabel("weird")).toBe("待核对");
		expect(findingStatusTone("verified")).toBe("ok");
		expect(findingStatusTone("unverified")).toBe("warn");
		expect(fileStatusLabel("queued")).toBe("排队");
		expect(fileStatusLabel("running")).toBe("审阅中");
		expect(fileStatusLabel("done")).toBe("完成");
		expect(fileStatusLabel("failed")).toBe("失败");
		expect(fileStatusLabel("cancelled")).toBe("已取消");
		expect(fileStatusTone("failed")).toBe("error");
		expect(fileStatusTone("running")).toBe("running");
	});

	it("findingCounts / filterFindings", () => {
		const findings = [
			{ status: "verified", included: true },
			{ status: "unverified", included: false },
			{ status: "verified", included: false },
			null,
		];
		expect(findingCounts(findings)).toEqual({
			total: 3,
			verified: 2,
			unverified: 1,
			accepted: 1,
			ignored: 2,
		});
		expect(findingCounts(null)).toEqual({ total: 0, verified: 0, unverified: 0, accepted: 0, ignored: 0 });
		expect(filterFindings(findings, "all")).toHaveLength(3);
		expect(filterFindings(findings, "accepted")).toHaveLength(1);
		expect(filterFindings(findings, "ignored")).toHaveLength(2);
		expect(filterFindings(null, "all")).toEqual([]);
	});

	it("计数文案", () => {
		expect(
			formatRulesReviewFileCounts({ done: 2, failed: 1, cancelled: 0 }),
		).toBe("文档：完成 2 · 失败 1 · 已取消 0");
		expect(formatRulesReviewFileCounts(null)).toBe("文档：完成 0 · 失败 0 · 已取消 0");
		expect(
			formatRulesReviewFindingCounts({ total: 3, accepted: 2, ignored: 1, verified: 1, unverified: 1 }),
		).toBe("发现 3（已采纳 2 · 已忽略 1） · 引文：已核对 1 · 待核对 1");
		expect(formatRulesReviewFindingCounts(null)).toBe("发现 0（已采纳 0 · 已忽略 0） · 引文：已核对 0 · 待核对 0");
	});
});

describe("作业进度与事件归并", () => {
	const job = {
		id: "review-1",
		status: "running",
		counts: { total: 2, queued: 1, running: 1, done: 0, failed: 0, cancelled: 0 },
		files: [
			{ index: 0, status: "running", findings: [] },
			{ index: 1, status: "queued", findings: [] },
		],
	};

	it("进度百分比与状态摘要", () => {
		expect(jobProgressPercent(job)).toBe(0);
		expect(jobSummaryText(job)).toBe("正在审阅第 1 / 2 份文档");
		const half = { ...job, counts: { ...job.counts, queued: 1, running: 0, done: 1 } };
		expect(jobProgressPercent(half)).toBe(50);
		expect(jobSummaryText(half)).toBe("正在审阅第 2 / 2 份文档");
		const done = {
			...job,
			status: "done",
			counts: { total: 2, queued: 0, running: 0, done: 1, failed: 1, cancelled: 0 },
		};
		expect(jobProgressPercent(done)).toBe(100);
		expect(jobSummaryText(done)).toBe("已完成 1 / 2 份文档，1 份失败");
		const cancelled = {
			...job,
			status: "cancelled",
			counts: { total: 2, queued: 0, running: 0, done: 1, failed: 0, cancelled: 1 },
		};
		expect(jobProgressPercent(cancelled)).toBe(100);
		expect(jobSummaryText(cancelled)).toBe("已取消：完成 1 / 2 份");
		expect(jobSummaryText(null)).toBe("");
		expect(jobProgressPercent(null)).toBe(0);
		expect(jobProgressPercent({ ...job, counts: { ...job.counts, total: 0 } })).toBe(0);
	});

	it("applyRulesReviewEvent：只认当前 jobId；未知事件返回原引用；终态不回退", () => {
		const finding = { ruleId: "typo", included: false, status: "verified" };
		const fileEvent = {
			type: "file",
			jobId: "review-1",
			index: 0,
			file: { index: 0, status: "done", findings: [finding], counts: { total: 1 } },
		};
		const next = applyRulesReviewEvent(job, fileEvent);
		expect(next).not.toBe(job);
		expect(next.files[0]).toBe(fileEvent.file);
		expect(next.files[1]).toBe(job.files[1]);
		expect(applyRulesReviewEvent(job, { ...fileEvent, jobId: "other" })).toBe(job);
		expect(applyRulesReviewEvent(job, { ...fileEvent, index: 5 })).toBe(job);
		expect(applyRulesReviewEvent(job, { type: "unknown", jobId: "review-1" })).toBe(job);
		expect(applyRulesReviewEvent(job, null)).toBe(job);
		expect(applyRulesReviewEvent(null, fileEvent)).toBeNull();
		const doneEvent = {
			type: "job",
			jobId: "review-1",
			status: "done",
			counts: { total: 2, queued: 0, running: 0, done: 2, failed: 0, cancelled: 0 },
		};
		const doneJob = applyRulesReviewEvent(job, doneEvent);
		expect(doneJob.status).toBe("done");
		expect(applyRulesReviewEvent(doneJob, { ...doneEvent, status: "running" })).toBe(doneJob);
		expect(applyRulesReviewEvent(doneJob, { ...doneEvent, status: "cancelled" })).toBe(doneJob);
		const editedCounts = { ...doneEvent.counts, done: 2 };
		expect(applyRulesReviewEvent(doneJob, { ...doneEvent, counts: editedCounts }).counts).toBe(editedCounts);
		expect(applyRulesReviewEvent(job, { ...doneEvent, status: "cancelled" }).status).toBe("cancelled");
	});

	it("文件终态后迟到的 queued / running 事件被忽略；采纳切换的同终态事件可更新", () => {
		const doneFile = { index: 0, status: "done", findings: [{ included: true }], counts: { total: 1 } };
		const doneJob = { ...job, files: [doneFile, job.files[1]] };
		expect(
			applyRulesReviewEvent(doneJob, {
				type: "file",
				jobId: "review-1",
				index: 0,
				file: { index: 0, status: "running", findings: [] },
			}),
		).toBe(doneJob);
		const updatedFile = { ...doneFile, findings: [{ included: false }] };
		const updated = applyRulesReviewEvent(doneJob, {
			type: "file",
			jobId: "review-1",
			index: 0,
			file: updatedFile,
		});
		expect(updated.files[0]).toBe(updatedFile);
		const finished = applyRulesReviewEvent(doneJob, { type: "job", jobId: "review-1", status: "done", counts: doneJob.counts });
		expect(
			applyRulesReviewEvent(finished, {
				type: "file",
				jobId: "review-1",
				index: 1,
				file: { index: 1, status: "running", findings: [] },
			}),
		).toBe(finished);
	});

	it("rulesReviewExportSummary", () => {
		expect(
			rulesReviewExportSummary({
				ok: true,
				relPath: "审阅报告/审阅报告-合同风险审阅-20261227-0907.md",
				documents: 2,
				findings: 3,
				bytes: 2048,
			}),
		).toBe("已导出：审阅报告/审阅报告-合同风险审阅-20261227-0907.md（2 份文档，3 条已采纳发现，2.0 KB）");
		expect(rulesReviewExportSummary({ ok: true, fileName: "a.md", documents: 1, findings: 0, bytes: 10 })).toBe(
			"已导出：a.md（1 份文档，0 条已采纳发现，10 B）",
		);
		expect(rulesReviewExportSummary({ ok: false, message: "失败" })).toBe("");
		expect(rulesReviewExportSummary(null)).toBe("");
	});
});
