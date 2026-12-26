/**
 * 资料抽取台界面侧纯逻辑（`src/renderer/src/extraction-core.js`，#772）单元测试。
 *
 * 守六件事：
 *   1. 步骤、数量上限、文件类型与筛选（含 pdf 与文本归并）；
 *   2. 方案草稿与校验（与 daemon 同口径，字段错误带 fieldIndex）；
 *   3. 第 1 步能否继续与选择摘要；
 *   4. 表格列、单元格展示文本与状态文案 / 档位；
 *   5. 作业进度百分比、状态摘要与计数文案；
 *   6. 事件归并（只认当前作业、终态不回退）与导出结果摘要。
 */
import { describe, expect, it } from "vitest";
import {
	EXTRACT_CELL_STATUSES,
	EXTRACT_DEFAULT_OUTPUT_DIR,
	EXTRACT_FIELD_TYPES,
	EXTRACT_FILE_STATUSES,
	EXTRACT_MAX_FIELDS,
	EXTRACT_MAX_FILES,
	EXTRACT_MAX_INSTRUCTION,
	EXTRACT_MAX_LABEL,
	EXTRACT_MAX_SCHEMA_NAME,
	EXTRACT_MAX_VALUE_CHARS,
	EXTRACT_STEPS,
	EXTRACT_TYPE_FILTERS,
	applyExtractEvent,
	canProceedStep1,
	cellDisplayText,
	cellStatusLabel,
	cellStatusMeta,
	cellStatusTone,
	exportResultSummary,
	extractionColumns,
	extractionFileKind,
	extractionFileTypeLabel,
	extractionSelectionSummary,
	fieldChips,
	fieldLabel,
	filterExtractionFiles,
	fileStatusLabel,
	fileStatusMeta,
	fileStatusTone,
	formatCellCounts,
	formatExtractionBytes,
	formatExtractionCounts,
	jobProgressPercent,
	jobSummaryText,
	newSchemaDraft,
	newSchemaField,
	sampleToDraft,
	schemaToDraft,
	validateSchemaDraft,
} from "../../src/renderer/src/extraction-core.js";

describe("常量、文件类型与筛选", () => {
	it("三步与上限常量稳定", () => {
		expect(EXTRACT_STEPS.map((item) => item.label)).toEqual(["选文档与方案", "确认并运行", "审阅与导出"]);
		expect(EXTRACT_MAX_FILES).toBe(30);
		expect(EXTRACT_MAX_FIELDS).toBe(30);
		expect(EXTRACT_MAX_VALUE_CHARS).toBe(2000);
		expect(EXTRACT_DEFAULT_OUTPUT_DIR).toBe("抽取结果");
		expect(EXTRACT_FIELD_TYPES.map((item) => item.id)).toEqual(["text", "number", "date", "boolean"]);
		expect(EXTRACT_TYPE_FILTERS.map((item) => item.label)).toEqual(["全部", "PDF", "Word", "文本"]);
	});

	it("扩展名 → kind / 类型标签", () => {
		expect(extractionFileKind("a.pdf")).toBe("pdf");
		expect(extractionFileKind({ name: "合同.DOCX" })).toBe("word");
		expect(extractionFileKind("说明.md")).toBe("markdown");
		expect(extractionFileKind("说明.markdown")).toBe("markdown");
		expect(extractionFileKind("note.txt")).toBe("text");
		expect(extractionFileKind("data.json")).toBe("other");
		expect(extractionFileKind("")).toBe("other");
		expect(extractionFileTypeLabel("a.pdf")).toBe("PDF");
		expect(extractionFileTypeLabel("a.docx")).toBe("Word");
		expect(extractionFileTypeLabel("a.md")).toBe("Markdown");
		expect(extractionFileTypeLabel("a.txt")).toBe("文本");
		expect(extractionFileTypeLabel("a.json")).toBe("文档");
	});

	it("筛选：搜索名称 / 路径 / 目录，类型筛选把 md 与 txt 归到「文本」", () => {
		const files = [
			{ name: "合同.pdf", path: "合同.pdf", dir: "." },
			{ name: "模板.docx", path: "文档/模板.docx", dir: "文档" },
			{ name: "纪要.md", path: "会议/纪要.md", dir: "会议" },
			{ name: "备注.txt", path: "备注.txt", dir: "." },
			{ name: "数据.json", path: "数据.json", dir: "." },
		];
		expect(filterExtractionFiles(files, { query: "" }).map((file) => file.name)).toEqual([
			"合同.pdf",
			"模板.docx",
			"纪要.md",
			"备注.txt",
			"数据.json",
		]);
		expect(filterExtractionFiles(files, { typeFilter: "pdf" }).map((file) => file.name)).toEqual(["合同.pdf"]);
		expect(filterExtractionFiles(files, { typeFilter: "word" }).map((file) => file.name)).toEqual(["模板.docx"]);
		expect(filterExtractionFiles(files, { typeFilter: "text" }).map((file) => file.name)).toEqual([
			"纪要.md",
			"备注.txt",
		]);
		expect(filterExtractionFiles(files, { query: "会议" }).map((file) => file.name)).toEqual(["纪要.md"]);
		expect(filterExtractionFiles(files, { query: "DOCX" }).map((file) => file.name)).toEqual(["模板.docx"]);
		expect(filterExtractionFiles(files, { query: "不存在" })).toEqual([]);
		expect(filterExtractionFiles(null, {})).toEqual([]);
		expect(filterExtractionFiles([null, "x", { name: "ok.md", path: "ok.md" }], {})).toHaveLength(1);
	});

	it("formatExtractionBytes", () => {
		expect(formatExtractionBytes(0)).toBe("0 B");
		expect(formatExtractionBytes(1536)).toBe("1.5 KB");
		expect(formatExtractionBytes(2 * 1024 * 1024)).toBe("2.0 MB");
		expect(formatExtractionBytes(-1)).toBe("—");
		expect(formatExtractionBytes(undefined)).toBe("—");
	});
});

describe("字段、草稿与校验", () => {
	const validFields = [
		{ key: "party", label: "甲方", type: "text", description: "甲方全称", required: true },
		{ key: "amount", label: "", type: "number", description: "", required: false },
	];

	it("fieldLabel 回落 key；fieldChips 最多 N 个并给 +N", () => {
		expect(fieldLabel({ key: "a", label: " 甲 " })).toBe("甲");
		expect(fieldLabel({ key: "a", label: "  " })).toBe("a");
		expect(fieldLabel({ key: "" })).toBe("未命名字段");
		expect(fieldLabel(null)).toBe("未命名字段");
		const fields = Array.from({ length: 6 }, (_, i) => ({ key: `k${i}`, label: i === 1 ? "" : `标签${i}` }));
		expect(fieldChips(fields)).toEqual({
			labels: ["标签0", "k1", "标签2", "标签3"],
			extra: 2,
		});
		expect(fieldChips(fields, 2)).toEqual({ labels: ["标签0", "k1"], extra: 4 });
		expect(fieldChips(null)).toEqual({ labels: [], extra: 0 });
	});

	it("newSchemaDraft / schemaToDraft / sampleToDraft / newSchemaField", () => {
		expect(newSchemaDraft()).toEqual({
			mode: "new",
			id: "",
			name: "",
			description: "",
			instruction: "",
			fields: [{ key: "", label: "", type: "text", description: "", required: true }],
		});
		expect(newSchemaField({ key: "x", type: "number", required: false })).toEqual({
			key: "x",
			label: "",
			type: "number",
			description: "",
			required: false,
		});
		expect(newSchemaField({ type: "bad" }).type).toBe("text");
		expect(schemaToDraft({ id: "s1", name: "方案", description: "d", instruction: "i", fields: validFields })).toEqual({
			mode: "edit",
			id: "s1",
			name: "方案",
			description: "d",
			instruction: "i",
			fields: [
				{ key: "party", label: "甲方", type: "text", description: "甲方全称", required: true },
				{ key: "amount", label: "", type: "number", description: "", required: false },
			],
		});
		expect(schemaToDraft({ name: "空方案", fields: [] }).fields).toHaveLength(1);
		expect(
			sampleToDraft({ key: "contract", name: "合同关键信息", description: "d", instruction: "i", fields: validFields }),
		).toMatchObject({ mode: "new", id: "", name: "合同关键信息", description: "d", instruction: "i" });
	});

	it("validateSchemaDraft 成功：trim、默认值、新建不带 id、编辑带 id", () => {
		const result = validateSchemaDraft({
			mode: "new",
			name: " 合同信息 ",
			description: " 描述 ",
			instruction: " 说明 ",
			fields: [
				{ key: " party ", label: " 甲方 ", type: "text", description: " 全称 ", required: true },
				{ key: "amount", type: "number", required: false },
			],
		});
		expect(result).toEqual({
			ok: true,
			payload: {
				name: "合同信息",
				description: "描述",
				instruction: "说明",
				fields: [
					{ key: "party", label: "甲方", type: "text", description: "全称", required: true },
					{ key: "amount", label: "", type: "number", description: "", required: false },
				],
			},
		});
		const edited = validateSchemaDraft({
			mode: "edit",
			id: "s1",
			name: "新名",
			description: "",
			instruction: "",
			fields: [{ key: "a" }],
		});
		expect(edited.ok).toBe(true);
		expect(edited.payload.id).toBe("s1");
		expect(edited.payload.fields[0]).toEqual({
			key: "a",
			label: "",
			type: "text",
			description: "",
			required: true,
		});
	});

	it("validateSchemaDraft 失败：方案级校验", () => {
		const base = { name: "n", description: "", instruction: "", fields: [{ key: "a" }] };
		expect(validateSchemaDraft(null)).toMatchObject({ ok: false, message: expect.stringContaining("名称") });
		expect(validateSchemaDraft({ ...base, name: "  " })).toMatchObject({ ok: false, message: expect.stringContaining("名称") });
		expect(validateSchemaDraft({ ...base, name: "x".repeat(EXTRACT_MAX_SCHEMA_NAME + 1) }).message).toContain("60");
		expect(validateSchemaDraft({ ...base, description: "x".repeat(201) }).message).toContain("描述");
		expect(validateSchemaDraft({ ...base, instruction: "x".repeat(EXTRACT_MAX_INSTRUCTION + 1) }).message).toContain("补充说明");
		expect(validateSchemaDraft({ ...base, fields: [] })).toMatchObject({ ok: false, message: expect.stringContaining("至少") });
		expect(validateSchemaDraft({ ...base, fields: "x" }).message).toContain("至少");
		const many = Array.from({ length: EXTRACT_MAX_FIELDS + 1 }, (_, i) => ({ key: `f${i}` }));
		expect(validateSchemaDraft({ ...base, fields: many }).message).toContain("最多 30");
	});

	it("validateSchemaDraft 失败：字段级校验带 fieldIndex 与行号", () => {
		const base = { name: "n", description: "", instruction: "" };
		const failAt = (fields) => validateSchemaDraft({ ...base, fields });
		expect(failAt([null])).toMatchObject({ ok: false, fieldIndex: 0, message: expect.stringContaining("第 1 个字段") });
		expect(failAt([{ key: "bad-key" }])).toMatchObject({ ok: false, fieldIndex: 0, message: expect.stringContaining("key 不合法") });
		expect(failAt([{ key: "1a" }]).message).toContain("不能以数字开头");
		expect(failAt([{ key: "" }]).fieldIndex).toBe(0);
		expect(failAt([{ key: "a".repeat(25) }]).message).toContain("24");
		const secondBad = failAt([{ key: "ok" }, { key: "bad-key" }]);
		expect(secondBad.fieldIndex).toBe(1);
		expect(secondBad.message).toContain("第 2 个字段");
		expect(failAt([{ key: "a", label: 1 }]).message).toContain("label");
		expect(failAt([{ key: "a", label: "x".repeat(EXTRACT_MAX_LABEL + 1) }]).message).toContain("40");
		expect(failAt([{ key: "a", type: "money" }])).toMatchObject({ fieldIndex: 0, message: expect.stringContaining("类型不支持") });
		expect(failAt([{ key: "a", type: 1 }]).message).toContain("类型");
		expect(failAt([{ key: "a", description: 1 }]).message).toContain("描述");
		expect(failAt([{ key: "a", description: "x".repeat(121) }]).message).toContain("120");
		expect(failAt([{ key: "a", required: "yes" }]).message).toContain("必填");
		expect(failAt([{ key: "a" }, { key: "a" }])).toMatchObject({
			ok: false,
			fieldIndex: 1,
			message: expect.stringContaining("重复声明"),
		});
	});
});

describe("第 1 步校验与摘要", () => {
	it("canProceedStep1：文档数量与方案是否有字段", () => {
		const schema = { name: "方案", fields: [{ key: "a" }] };
		expect(canProceedStep1({ selectedCount: 0, schema })).toEqual({
			ok: false,
			message: "至少选择 1 份文档",
		});
		expect(canProceedStep1({ selectedCount: 1, schema: undefined }).message).toContain("抽取方案");
		expect(canProceedStep1({ selectedCount: 1, schema: { name: "方案", fields: [] } }).message).toContain("没有字段");
		expect(canProceedStep1({ selectedCount: 31, schema }).message).toContain("最多选择 30 份");
		expect(canProceedStep1({ selectedCount: 1, schema })).toEqual({ ok: true });
		expect(canProceedStep1(null)).toEqual({ ok: false, message: "至少选择 1 份文档" });
	});

	it("extractionSelectionSummary", () => {
		expect(extractionSelectionSummary({ selectedCount: 3, schema: { name: "合同关键信息", fields: [{ key: "a" }, { key: "b" }] } })).toBe(
			"已选 3 份文档 · 合同关键信息 · 2 个字段",
		);
		expect(extractionSelectionSummary({ selectedCount: 0, schema: undefined })).toBe("已选 0 份文档 · 未选择方案 · 0 个字段");
		expect(extractionSelectionSummary(null)).toBe("已选 0 份文档 · 未选择方案 · 0 个字段");
	});
});

describe("状态文案、表格列与展示文本", () => {
	it("单元格五态文案与档位", () => {
		expect(Object.keys(EXTRACT_CELL_STATUSES)).toEqual(["ok", "unverified", "invalid", "missing", "edited"]);
		expect(cellStatusLabel("ok")).toBe("已核对");
		expect(cellStatusLabel("unverified")).toBe("待核对");
		expect(cellStatusLabel("invalid")).toBe("类型不符");
		expect(cellStatusLabel("missing")).toBe("缺失");
		expect(cellStatusLabel("edited")).toBe("已修改");
		expect(cellStatusLabel("unknown")).toBe("缺失");
		expect(cellStatusTone("ok")).toBe("ok");
		expect(cellStatusTone("unverified")).toBe("warn");
		expect(cellStatusTone("invalid")).toBe("error");
		expect(cellStatusTone("edited")).toBe("edited");
		expect(cellStatusMeta(null).label).toBe("缺失");
	});

	it("cellDisplayText：有值显示值，缺失显示状态占位", () => {
		expect(cellDisplayText({ value: "甲公司", status: "ok" })).toBe("甲公司");
		expect(cellDisplayText({ value: "", status: "missing" })).toBe("缺失");
		expect(cellDisplayText({ value: "  ", status: "invalid" })).toBe("类型不符");
		expect(cellDisplayText({ value: "2026-01-05", status: "edited" })).toBe("2026-01-05");
		expect(cellDisplayText(null)).toBe("缺失");
	});

	it("行状态文案与档位", () => {
		expect(Object.keys(EXTRACT_FILE_STATUSES)).toEqual(["queued", "running", "done", "failed", "cancelled"]);
		expect(fileStatusLabel("queued")).toBe("排队");
		expect(fileStatusLabel("running")).toBe("抽取中");
		expect(fileStatusLabel("done")).toBe("完成");
		expect(fileStatusLabel("failed")).toBe("失败");
		expect(fileStatusLabel("cancelled")).toBe("已取消");
		expect(fileStatusLabel("weird")).toBe("排队");
		expect(fileStatusTone("running")).toBe("running");
		expect(fileStatusTone("failed")).toBe("error");
		expect(fileStatusMeta("done")).toEqual({ label: "完成", tone: "ok" });
	});

	it("extractionColumns：文档列在前，字段保留类型并回落文本", () => {
		expect(
			extractionColumns({
				name: "方案",
				fields: [
					{ key: "party", label: "甲方", type: "text" },
					{ key: "amount", label: "", type: "number" },
					{ key: "weird", label: "怪", type: "money" },
					{ key: "" },
					null,
				],
			}),
		).toEqual([
			{ key: "__document", label: "文档", kind: "document" },
			{ key: "party", label: "甲方", kind: "field", type: "text" },
			{ key: "amount", label: "amount", kind: "field", type: "number" },
			{ key: "weird", label: "怪", kind: "field", type: "text" },
		]);
		expect(extractionColumns(null)).toEqual([{ key: "__document", label: "文档", kind: "document" }]);
	});
});

describe("作业进度、计数与事件归并", () => {
	const job = {
		id: "extract-1",
		status: "running",
		counts: { total: 2, queued: 1, running: 1, done: 0, failed: 0, cancelled: 0, included: 2 },
		files: [
			{ index: 0, status: "running", included: true, cells: {} },
			{ index: 1, status: "queued", included: true, cells: {} },
		],
	};

	it("进度百分比与状态摘要", () => {
		expect(jobProgressPercent(job)).toBe(0);
		expect(jobSummaryText(job)).toBe("正在抽取第 1 / 2 份文档");
		const half = { ...job, counts: { ...job.counts, queued: 1, running: 0, done: 1 } };
		expect(jobProgressPercent(half)).toBe(50);
		expect(jobSummaryText(half)).toBe("正在抽取第 2 / 2 份文档");
		const done = {
			...job,
			status: "done",
			counts: { total: 2, queued: 0, running: 0, done: 1, failed: 1, cancelled: 0, included: 1 },
		};
		expect(jobProgressPercent(done)).toBe(100);
		expect(jobSummaryText(done)).toBe("已完成 1 / 2 份文档，1 份失败");
		const cancelled = {
			...job,
			status: "cancelled",
			counts: { total: 2, queued: 0, running: 0, done: 1, failed: 0, cancelled: 1, included: 2 },
		};
		expect(jobProgressPercent(cancelled)).toBe(100);
		expect(jobSummaryText(cancelled)).toBe("已取消：完成 1 / 2 份");
		expect(jobSummaryText(null)).toBe("");
		expect(jobProgressPercent(null)).toBe(0);
		expect(jobProgressPercent({ ...job, counts: { ...job.counts, total: 0 } })).toBe(0);
	});

	it("计数文案", () => {
		expect(formatExtractionCounts(job.counts)).toBe("共 2 份 · 完成 0 · 失败 0 · 已取消 0 · 纳入 2");
		expect(formatExtractionCounts(null)).toBe("共 0 份 · 完成 0 · 失败 0 · 已取消 0 · 纳入 0");
		expect(formatCellCounts({ ok: 4, unverified: 1, invalid: 2, edited: 1, missing: 1 })).toBe(
			"已核对 4 · 待核对 1 · 类型不符 2 · 已修改 1 · 缺失 1",
		);
		expect(formatCellCounts(null)).toBe("已核对 0 · 待核对 0 · 类型不符 0 · 已修改 0 · 缺失 0");
	});

	it("applyExtractEvent：只认当前 jobId；文件事件替换对应行；未知事件返回原引用", () => {
		const fileEvent = {
			type: "file",
			jobId: "extract-1",
			index: 0,
			file: { index: 0, status: "done", included: true, cells: { a: { value: "x", status: "ok", evidence: "" } } },
		};
		const next = applyExtractEvent(job, fileEvent);
		expect(next).not.toBe(job);
		expect(next.files[0]).toBe(fileEvent.file);
		expect(next.files[1]).toBe(job.files[1]);
		expect(applyExtractEvent(job, { ...fileEvent, jobId: "other" })).toBe(job);
		expect(applyExtractEvent(job, { ...fileEvent, index: 5 })).toBe(job);
		expect(applyExtractEvent(job, { ...fileEvent, index: -1 })).toBe(job);
		expect(applyExtractEvent(job, { type: "unknown", jobId: "extract-1" })).toBe(job);
		expect(applyExtractEvent(job, null)).toBe(job);
		expect(applyExtractEvent(null, fileEvent)).toBeNull();
	});

	it("applyExtractEvent：作业事件更新状态与计数；终态不回退、相反终态不覆盖、编辑后的同终态计数可更新", () => {
		const doneEvent = {
			type: "job",
			jobId: "extract-1",
			status: "done",
			counts: { total: 2, queued: 0, running: 0, done: 2, failed: 0, cancelled: 0, included: 2 },
		};
		const doneJob = applyExtractEvent(job, doneEvent);
		expect(doneJob.status).toBe("done");
		expect(doneJob.counts.done).toBe(2);
		// 终态后迟到的 running / cancelled 不回写；同终态（编辑后重算计数）照常更新。
		expect(applyExtractEvent(doneJob, { ...doneEvent, status: "running" })).toBe(doneJob);
		expect(applyExtractEvent(doneJob, { ...doneEvent, status: "cancelled" })).toBe(doneJob);
		const editedCounts = { ...doneEvent.counts, included: 1 };
		const editedJob = applyExtractEvent(doneJob, { ...doneEvent, counts: editedCounts });
		expect(editedJob.counts).toBe(editedCounts);
		expect(editedJob.status).toBe("done");
		// 进行中到取消是合法转换。
		const cancelledJob = applyExtractEvent(job, { ...doneEvent, status: "cancelled" });
		expect(cancelledJob.status).toBe("cancelled");
	});

	it("applyExtractEvent：文件终态后迟到的 queued / running 事件被忽略", () => {
		const doneFile = { index: 0, status: "done", included: true, cells: {} };
		const doneJob = { ...job, files: [doneFile, job.files[1]] };
		expect(
			applyExtractEvent(doneJob, {
				type: "file",
				jobId: "extract-1",
				index: 0,
				file: { index: 0, status: "running", included: true, cells: {} },
			}),
		).toBe(doneJob);
		expect(
			applyExtractEvent(doneJob, {
				type: "file",
				jobId: "extract-1",
				index: 0,
				file: { index: 0, status: "queued", included: true, cells: {} },
			}),
		).toBe(doneJob);
		const editedFile = { ...doneFile, cells: { a: { value: "改", status: "edited", evidence: "" } } };
		const updated = applyExtractEvent(doneJob, {
			type: "file",
			jobId: "extract-1",
			index: 0,
			file: editedFile,
		});
		expect(updated.files[0]).toBe(editedFile);
		// 作业已终态时，迟到的 running 文件事件也不回写。
		const finished = applyExtractEvent(doneJob, { type: "job", jobId: "extract-1", status: "done", counts: doneJob.counts });
		expect(
			applyExtractEvent(finished, {
				type: "file",
				jobId: "extract-1",
				index: 1,
				file: { index: 1, status: "running", included: true, cells: {} },
			}),
		).toBe(finished);
	});

	it("exportResultSummary", () => {
		expect(
			exportResultSummary({
				ok: true,
				relPath: "抽取结果/抽取-合同-20260105-0907.csv",
				rows: 2,
				bytes: 2048,
			}),
		).toBe("已导出：抽取结果/抽取-合同-20260105-0907.csv（2 行，2.0 KB）");
		expect(exportResultSummary({ ok: true, fileName: "a.xlsx", rows: 1, bytes: 10 })).toBe("已导出：a.xlsx（1 行，10 B）");
		expect(exportResultSummary({ ok: true, rows: 1, bytes: 10 })).toBe("已导出：导出文件（1 行，10 B）");
		expect(exportResultSummary({ ok: false, message: "失败" })).toBe("");
		expect(exportResultSummary(null)).toBe("");
	});
});
