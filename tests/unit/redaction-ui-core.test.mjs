import { describe, expect, it } from "vitest";
import {
	REDACTION_ACTION_FILTERS,
	REDACTION_CATEGORY_META,
	REDACTION_TYPE_FILTERS,
	actionButtonLabel,
	actionLabel,
	activeActionLabel,
	applyRedactionEvent,
	canProceedStep1,
	categoryLabel,
	categoryMeta,
	categoryToken,
	exportSummary,
	fileStatusLabel,
	fileStatusTone,
	filterRedactionFiles,
	filterRedactionHits,
	formatHitCounts,
	formatRedactionBytes,
	hitCounts,
	jobProgressPercent,
	jobSummaryText,
	newProfileDraft,
	profileToDraft,
	redactionFileKind,
	redactionFileTypeLabel,
	sampleToDraft,
	selectionSummary,
	validateProfileDraft,
} from "../../src/renderer/src/redaction-core.js";

describe("常量与类别元数据", () => {
	it("步骤、筛选与类别顺序固定", () => {
		expect(REDACTION_CATEGORY_META.map((item) => item.id)).toEqual([
			"email",
			"phone",
			"id_card",
			"bank_card",
			"ip",
			"url",
		]);
		expect(categoryLabel("email")).toBe("邮箱");
		expect(categoryToken("id_card")).toBe("[身份证号]");
		expect(categoryMeta("custom")).toMatchObject({ label: "自定义词", token: "[自定义词]" });
		expect(categoryMeta("unknown").token).toBe("[自定义词]");
		expect(REDACTION_TYPE_FILTERS.map((item) => item.id)).toEqual(["all", "word", "markdown", "text"]);
		expect(REDACTION_ACTION_FILTERS.map((item) => item.id)).toEqual(["all", "redact", "keep"]);
	});

	it("动作与状态文案", () => {
		expect(actionLabel("redact")).toBe("将脱敏");
		expect(actionLabel("keep")).toBe("已保留");
		expect(actionButtonLabel("redact")).toBe("脱敏");
		expect(actionButtonLabel("keep")).toBe("保留");
		expect(activeActionLabel("redact")).toBe("✓ 将脱敏");
		expect(activeActionLabel("keep")).toBe("✓ 已保留原文");
		expect(fileStatusLabel("running")).toBe("扫描中");
		expect(fileStatusTone("done")).toBe("ok");
		expect(fileStatusTone("failed")).toBe("error");
		expect(fileStatusLabel("unknown")).toBe("排队");
	});
});

describe("文件类型与筛选", () => {
	const files = [
		{ name: "合同.docx", path: "合同.docx", size: 1200 },
		{ name: "说明.md", path: "doc/说明.md", size: 500 },
		{ name: "notes.markdown", path: "notes.markdown", size: 30 },
		{ name: "附加.txt", path: "附加.txt", size: 2048 },
		{ name: "scan.pdf", path: "scan.pdf", size: 99 },
	];

	it("按扩展名分类并给出标签", () => {
		expect(redactionFileKind(files[0])).toBe("word");
		expect(redactionFileKind(files[1])).toBe("markdown");
		expect(redactionFileKind(files[3])).toBe("text");
		expect(redactionFileKind(files[4])).toBe("other");
		expect(redactionFileTypeLabel(files[0])).toBe("Word");
		expect(redactionFileTypeLabel(files[1])).toBe("Markdown");
		expect(redactionFileTypeLabel(files[3])).toBe("文本");
	});

	it("搜索名称 / 路径与类型筛选", () => {
		expect(filterRedactionFiles(files, { query: "说明" })).toHaveLength(1);
		expect(filterRedactionFiles(files, { query: "DOC/" })).toHaveLength(1);
		expect(filterRedactionFiles(files, { typeFilter: "word" }).map((f) => f.name)).toEqual(["合同.docx"]);
		expect(filterRedactionFiles(files, { typeFilter: "markdown" }).map((f) => f.name)).toEqual([
			"说明.md",
			"notes.markdown",
		]);
		expect(filterRedactionFiles(files, { typeFilter: "text" }).map((f) => f.name)).toEqual(["附加.txt"]);
		expect(filterRedactionFiles(files, { typeFilter: "all", query: "附加" }).map((f) => f.name)).toEqual(["附加.txt"]);
		expect(filterRedactionFiles(null, {})).toEqual([]);
	});
});

describe("方案草稿", () => {
	it("新建 / 编辑 / 示例草稿形状", () => {
		expect(newProfileDraft()).toMatchObject({
			mode: "new",
			id: "",
			name: "",
			categories: ["email", "phone", "id_card", "bank_card"],
			customTerms: [],
		});
		expect(profileToDraft({ id: "p1", name: "方案", categories: ["email", "bad"], customTerms: ["acc"] })).toEqual({
			mode: "edit",
			id: "p1",
			name: "方案",
			description: "",
			categories: ["email"],
			customTerms: ["acc"],
		});
		expect(sampleToDraft({ name: "示例", categories: ["url"], customTerms: [] })).toMatchObject({
			mode: "new",
			id: "",
			name: "示例",
			categories: ["url"],
			customTerms: [],
		});
	});

	it("validateProfileDraft 与 daemon 同口径：名称 / 描述 / 类别 / 自定义词", () => {
		expect(validateProfileDraft({ name: "", categories: ["email"] })).toMatchObject({ ok: false });
		expect(validateProfileDraft({ name: "x", categories: ["email"], description: "d".repeat(201) })).toMatchObject({
			ok: false,
		});
		expect(validateProfileDraft({ name: "x", categories: ["bad"] })).toMatchObject({ ok: false });
		expect(validateProfileDraft({ name: "x", categories: [] }).ok).toBe(false);
		expect(
			validateProfileDraft({ name: " x ", description: " d ", categories: ["email", "email"], customTerms: ["ab", "AB", "内部代号", ""] }),
		).toEqual({
			ok: true,
			payload: { name: "x", description: "d", categories: ["email"], customTerms: ["ab", "内部代号"] },
		});
		expect(validateProfileDraft({ name: "x", categories: [], customTerms: ["好吧"] }).ok).toBe(true);
		expect(validateProfileDraft({ name: "x", categories: [], customTerms: ["a"] })).toMatchObject({ ok: false, termIndex: 0 });
		expect(
			validateProfileDraft({ name: "x", categories: [], customTerms: ["a".repeat(51)] }),
		).toMatchObject({ ok: false, termIndex: 0 });
		expect(
			validateProfileDraft({ name: "x", categories: [], customTerms: Array.from({ length: 51 }, (_, i) => `词${i}`) }),
		).toMatchObject({ ok: false });
		expect(validateProfileDraft({ mode: "edit", id: "p1", name: "x", categories: ["email"] }).payload.id).toBe("p1");
		expect(validateProfileDraft({ mode: "new", name: "x", categories: ["email"] }).payload).not.toHaveProperty("id");
	});
});

describe("第一步校验与摘要", () => {
	const profile = { name: "方案A", categories: ["email", "phone"], customTerms: ["内部代号"] };
	it("至少 1 份文档与有效方案", () => {
		expect(canProceedStep1({ selectedCount: 0, profile })).toMatchObject({ ok: false });
		expect(canProceedStep1({ selectedCount: 1, profile: undefined })).toMatchObject({ ok: false });
		expect(canProceedStep1({ selectedCount: 21, profile })).toMatchObject({ ok: false });
		expect(canProceedStep1({ selectedCount: 1, profile: { name: "x", categories: [], customTerms: [] } })).toMatchObject({
			ok: false,
		});
		expect(canProceedStep1({ selectedCount: 2, profile })).toEqual({ ok: true });
		expect(canProceedStep1({ selectedCount: 1, profile: { name: "x", categories: [], customTerms: ["词A"] } })).toEqual({
			ok: true,
		});
	});

	it("selectionSummary 汇总已选数量、方案与类别 / 自定义词数", () => {
		expect(selectionSummary({ selectedCount: 2, profile })).toBe("已选 2 份文档 · 方案A · 2 个类别 / 1 个自定义词");
		expect(selectionSummary({ selectedCount: 0 })).toBe("已选 0 份文档 · 未选择方案 · 0 个类别 / 0 个自定义词");
	});
});

describe("命中计数、筛选与格式化", () => {
	const hits = [
		{ category: "email", action: "redact" },
		{ category: "email", action: "keep" },
		{ category: "phone", action: "redact" },
		{ category: "custom", action: "keep" },
	];
	it("hitCounts 与 filterRedactionHits", () => {
		expect(hitCounts(hits)).toEqual({
			total: 4,
			redacted: 2,
			kept: 2,
			byCategory: { email: 2, phone: 1, custom: 1 },
		});
		expect(filterRedactionHits(hits, { actionFilter: "keep" })).toHaveLength(2);
		expect(filterRedactionHits(hits, { actionFilter: "redact", categoryFilter: "email" })).toHaveLength(1);
		expect(filterRedactionHits(hits, { categoryFilter: "phone" })).toHaveLength(1);
		expect(filterRedactionHits(null, {})).toEqual([]);
	});

	it("格式化文本与字节", () => {
		expect(formatHitCounts({ total: 4, redacted: 2, kept: 2 })).toBe("命中：共 4 · 将脱敏 2 · 已保留 2");
		expect(formatHitCounts(null)).toBe("命中：共 0 · 将脱敏 0 · 已保留 0");
		expect(formatRedactionBytes(512)).toBe("512 B");
		expect(formatRedactionBytes(2048)).toBe("2.0 KB");
		expect(formatRedactionBytes(2 * 1024 * 1024)).toBe("2.0 MB");
		expect(formatRedactionBytes(-1)).toBe("—");
	});
});

describe("作业进度、事件归并与导出摘要", () => {
	const job = {
		id: "redact-1",
		status: "running",
		counts: { total: 2, queued: 1, running: 1, done: 0, failed: 0, cancelled: 0 },
		files: [
			{ index: 0, status: "running", hits: [] },
			{ index: 1, status: "queued", hits: [] },
		],
	};

	it("进度与摘要文案", () => {
		expect(jobProgressPercent(job)).toBe(0);
		expect(jobSummaryText(job)).toBe("正在扫描第 1 / 2 份文档");
		expect(jobProgressPercent({ status: "done", counts: { total: 2, done: 1, failed: 1, queued: 0, running: 0, cancelled: 0 } })).toBe(100);
		expect(jobSummaryText({ status: "done", counts: { total: 2, done: 1, failed: 1, queued: 0, running: 0, cancelled: 0 } })).toBe(
			"已完成 1 / 2 份文档，1 份失败",
		);
		expect(jobSummaryText({ status: "cancelled", counts: { total: 2, done: 1, failed: 0, queued: 1, running: 0, cancelled: 1 } })).toBe(
			"已取消：完成 1 / 2 份",
		);
		expect(jobProgressPercent(null)).toBe(0);
		expect(jobSummaryText(null)).toBe("");
	});

	it("applyRedactionEvent 只认当前 jobId，终态不回退", () => {
		const fileDone = applyRedactionEvent(job, {
			type: "file",
			jobId: "redact-1",
			index: 0,
			file: { index: 0, status: "done", hits: [{ category: "email", action: "redact" }] },
		});
		expect(fileDone.files[0].status).toBe("done");
		expect(fileDone.files[0].hits).toHaveLength(1);
		const ignored = applyRedactionEvent(fileDone, { type: "file", jobId: "redact-other", index: 0, file: { status: "queued" } });
		expect(ignored).toBe(fileDone);
		const regress = applyRedactionEvent(fileDone, { type: "file", jobId: "redact-1", index: 0, file: { index: 0, status: "queued" } });
		expect(regress.files[0].status).toBe("done");
		const done = applyRedactionEvent(fileDone, { type: "job", jobId: "redact-1", status: "done", counts: { total: 2, done: 2 } });
		expect(done.status).toBe("done");
		const late = applyRedactionEvent(done, { type: "job", jobId: "redact-1", status: "running" });
		expect(late.status).toBe("done");
		expect(applyRedactionEvent(job, null)).toBe(job);
	});

	it("exportSummary 汇总目录、文档数、脱敏数与字节", () => {
		expect(
			exportSummary({
				ok: true,
				files: [{ fileName: "脱敏-a.md", relPath: "脱敏结果/脱敏-a.md", bytes: 1024 }],
				documents: 1,
				redacted: 3,
				bytes: 1024,
			}),
		).toBe("已导出：脱敏结果/（1 份文档，3 处已脱敏，1.0 KB）");
		expect(exportSummary({ ok: true, files: [{ relPath: "custom/x.txt", bytes: 10 }], documents: 1, redacted: 0, bytes: 10 })).toBe(
			"已导出：custom/（1 份文档，0 处已脱敏，10 B）",
		);
		expect(exportSummary({ ok: false })).toBe("");
	});
});
