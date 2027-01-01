/**
 * 双语对照翻译台界面纯逻辑（`src/renderer/src/translation-core.js`，#818）单元测试。
 */
import { describe, expect, it } from "vitest";
import {
	TRANSLATION_MAX_FILES,
	TRANSLATION_PARAGRAPH_FILTERS,
	TRANSLATION_SOURCE_LANGUAGES,
	TRANSLATION_STEPS,
	TRANSLATION_TARGET_LANGUAGES,
	TRANSLATION_TYPE_FILTERS,
	applyTranslationEvent,
	canProceedStep1,
	exportSummary,
	fileStatusLabel,
	fileStatusTone,
	filterParagraphs,
	filterTranslationFiles,
	formatParagraphCounts,
	formatTranslationBytes,
	glossaryToDraft,
	jobProgressPercent,
	jobSummaryText,
	newGlossaryDraft,
	paragraphCounts,
	paragraphStatusLabel,
	paragraphStatusTone,
	sampleToDraft,
	selectionSummary,
	translationFileKind,
	translationFileTypeLabel,
	translationLanguageLabel,
	validateGlossaryDraft,
} from "../../src/renderer/src/translation-core.js";

describe("常量与语言", () => {
	it("步骤、语言、筛选与上限", () => {
		expect(TRANSLATION_STEPS.map((item) => item.id)).toEqual([1, 2, 3]);
		expect(TRANSLATION_TARGET_LANGUAGES.map((item) => item.code)).toEqual([
			"zh-CN",
			"en",
			"ja",
			"ko",
			"fr",
			"de",
			"es",
		]);
		expect(TRANSLATION_SOURCE_LANGUAGES[0]).toEqual({ code: "auto", label: "自动识别" });
		expect(TRANSLATION_TYPE_FILTERS.map((item) => item.id)).toEqual(["all", "word", "markdown", "text"]);
		expect(TRANSLATION_PARAGRAPH_FILTERS.map((item) => item.id)).toEqual(["all", "translated", "missing"]);
		expect(TRANSLATION_MAX_FILES).toBe(10);
	});

	it("语言标签：已知代码映射，未知原样返回", () => {
		expect(translationLanguageLabel("zh-CN")).toBe("简体中文");
		expect(translationLanguageLabel("en")).toBe("English");
		expect(translationLanguageLabel("auto")).toBe("自动识别");
		expect(translationLanguageLabel("xx")).toBe("xx");
		expect(translationLanguageLabel(null)).toBe("");
	});
});

describe("文件筛选与状态", () => {
	const files = [
		{ name: "合同.docx", path: "合同.docx", size: 2048 },
		{ name: "说明.md", path: "docs/说明.md", dir: "docs", size: 512 },
		{ name: "笔记.markdown", path: "笔记.markdown", size: 100 },
		{ name: "记录.txt", path: "记录.txt", size: 10 },
		{ name: "其它.pdf", path: "其它.pdf", size: 10 },
	];

	it("按关键词与类型筛选", () => {
		expect(filterTranslationFiles(files, { query: "说明" }).map((f) => f.name)).toEqual(["说明.md"]);
		expect(filterTranslationFiles(files, { query: "DOCS" }).map((f) => f.name)).toEqual(["说明.md"]);
		expect(filterTranslationFiles(files, { typeFilter: "word" }).map((f) => f.name)).toEqual(["合同.docx"]);
		expect(filterTranslationFiles(files, { typeFilter: "markdown" }).map((f) => f.name)).toEqual([
			"说明.md",
			"笔记.markdown",
		]);
		expect(filterTranslationFiles(files, { typeFilter: "text" }).map((f) => f.name)).toEqual(["记录.txt"]);
		expect(filterTranslationFiles(files, { query: "不存在" })).toEqual([]);
		expect(filterTranslationFiles(null)).toEqual([]);
	});

	it("类型与字节格式化", () => {
		expect(translationFileKind(files[0])).toBe("word");
		expect(translationFileKind(files[1])).toBe("markdown");
		expect(translationFileKind(files[3])).toBe("text");
		expect(translationFileTypeLabel(files[0])).toBe("Word");
		expect(formatTranslationBytes(512)).toBe("512 B");
		expect(formatTranslationBytes(2048)).toBe("2.0 KB");
		expect(formatTranslationBytes(2 * 1024 * 1024)).toBe("2.0 MB");
		expect(formatTranslationBytes(-1)).toBe("—");
	});

	it("文件与段落状态标签", () => {
		expect(fileStatusLabel("running")).toBe("翻译中");
		expect(fileStatusTone("done")).toBe("ok");
		expect(fileStatusTone("failed")).toBe("error");
		expect(fileStatusLabel("unknown")).toBe("排队");
		expect(paragraphStatusLabel("done")).toBe("已翻译");
		expect(paragraphStatusLabel("missing")).toBe("未翻译");
		expect(paragraphStatusTone("missing")).toBe("warning");
	});
});

describe("术语表草稿与校验", () => {
	it("新建 / 编辑 / 示例草稿互相隔离", () => {
		const draft = newGlossaryDraft();
		expect(draft).toEqual({ mode: "new", id: "", name: "", description: "", entries: [{ source: "", target: "" }] });
		const edited = glossaryToDraft({ id: "g1", name: "产品", description: "d", entries: [{ source: "用户", target: "User" }] });
		expect(edited).toMatchObject({ mode: "edit", id: "g1", name: "产品" });
		expect(edited.entries).toEqual([{ source: "用户", target: "User" }]);
		edited.entries[0].source = "改掉了";
		const again = glossaryToDraft({ id: "g1", name: "产品", entries: [{ source: "用户", target: "User" }] });
		expect(again.entries[0].source).toBe("用户");
		const sample = sampleToDraft({ name: "示例", description: "", entries: [{ source: "甲方", target: "Party A" }] });
		expect(sample).toMatchObject({ mode: "new", id: "", name: "示例" });
	});

	it("校验：名称 / 描述 / 空行忽略 / 缺词 / 超长 / 控制字符 / 重复 / 至少一条", () => {
		expect(validateGlossaryDraft({ name: "", entries: [{ source: "a", target: "b" }] })).toMatchObject({
			ok: false,
			message: "请填写术语表名称",
		});
		expect(validateGlossaryDraft({ name: "x".repeat(61), entries: [{ source: "a", target: "b" }] })).toMatchObject({
			ok: false,
		});
		expect(
			validateGlossaryDraft({ name: "表", description: "d".repeat(201), entries: [{ source: "a", target: "b" }] }),
		).toMatchObject({ ok: false });
		expect(validateGlossaryDraft({ name: "表", entries: [{ source: "", target: "" }] })).toMatchObject({
			ok: false,
			message: "至少填写 1 条术语",
		});
		expect(
			validateGlossaryDraft({
				name: "表",
				entries: [
					{ source: "甲方", target: "Party A" },
					{ source: "", target: "" },
				],
			}),
		).toMatchObject({
			ok: true,
			payload: { name: "表", description: "", entries: [{ source: "甲方", target: "Party A" }] },
			blankRowCount: 1,
		});
		expect(validateGlossaryDraft({ name: "表", entries: [{ source: "甲方", target: "" }] })).toMatchObject({
			ok: false,
			message: "第 1 行缺少译文词",
			entryIndex: 0,
		});
		expect(validateGlossaryDraft({ name: "表", entries: [{ source: "", target: "Party A" }] })).toMatchObject({
			ok: false,
			message: "第 1 行缺少原文词",
		});
		expect(
			validateGlossaryDraft({
				name: "表",
				entries: [
					{ source: "a", target: "1" },
					{ source: "a".repeat(61), target: "2" },
				],
			}),
		).toMatchObject({ ok: false, entryIndex: 1 });
		expect(
			validateGlossaryDraft({
				name: "表",
				entries: [
					{ source: "a", target: "1" },
					{ source: "a\nb", target: "2" },
				],
			}),
		).toMatchObject({ ok: false, entryIndex: 1 });
		expect(
			validateGlossaryDraft({
				name: "表",
				entries: [
					{ source: "API", target: "接口" },
					{ source: "api", target: "API" },
				],
			}),
		).toMatchObject({ ok: false, entryIndex: 1 });
		const edited = validateGlossaryDraft({
			mode: "edit",
			id: "g1",
			name: " 商务 ",
			entries: [{ source: " 甲方 ", target: " Party A " }],
		});
		expect(edited).toMatchObject({
			ok: true,
			payload: { id: "g1", name: "商务", entries: [{ source: "甲方", target: "Party A" }] },
		});
	});
});

describe("步骤校验与摘要", () => {
	it("canProceedStep1：文档数 / 语言 / 术语表", () => {
		expect(canProceedStep1({ selectedCount: 0, targetLanguage: "en" })).toMatchObject({ ok: false });
		expect(canProceedStep1({ selectedCount: 11, targetLanguage: "en" })).toMatchObject({ ok: false });
		expect(canProceedStep1({ selectedCount: 1, targetLanguage: "auto" })).toMatchObject({ ok: false });
		expect(canProceedStep1({ selectedCount: 1, targetLanguage: "en", sourceLanguage: "xx" })).toMatchObject({
			ok: false,
		});
		expect(
			canProceedStep1({
				selectedCount: 1,
				targetLanguage: "en",
				glossary: { name: "", entries: [{ source: "a", target: "b" }] },
			}),
		).toMatchObject({ ok: false });
		expect(canProceedStep1({ selectedCount: 1, targetLanguage: "en", sourceLanguage: "auto" })).toEqual({ ok: true });
		expect(
			canProceedStep1({
				selectedCount: 2,
				targetLanguage: "en",
				glossary: { name: "表", entries: [{ source: "a", target: "b" }] },
			}),
		).toEqual({ ok: true });
	});

	it("selectionSummary 与导出摘要", () => {
		expect(selectionSummary({ selectedCount: 2, targetLanguage: "en", glossary: { name: "术语", entries: [{}, {}] } })).toBe(
			"已选 2 份文档 · 目标语言 English · 术语（2 条）",
		);
		expect(selectionSummary({ selectedCount: 1, targetLanguage: "xx" })).toContain("未选择语言");
		expect(selectionSummary({ selectedCount: 0, targetLanguage: "ja" })).toContain("未使用术语表");
		expect(
			exportSummary({
				ok: true,
				documents: 1,
				translated: 2,
				missing: 1,
				bytes: 2048,
				files: [{ relPath: "双语结果/a.md", bytes: 2048 }],
			}),
		).toBe("已导出：双语结果/（1 份文档，2 段已翻译，1 段未翻译，2.0 KB）");
		expect(exportSummary({ ok: false })).toBe("");
	});
});

describe("段落、进度与事件归并", () => {
	const paragraphs = [
		{ id: 1, source: "a", translation: "A", status: "done" },
		{ id: 2, source: "b", translation: "", status: "missing" },
		{ id: 3, source: "c", translation: "  ", status: "done" },
		{ id: 4, source: "d", translation: "D", status: "done" },
	];

	it("计数与筛选", () => {
		expect(paragraphCounts(paragraphs)).toEqual({ total: 4, translated: 2, missing: 2 });
		expect(paragraphCounts(null)).toEqual({ total: 0, translated: 0, missing: 0 });
		expect(filterParagraphs(paragraphs, { statusFilter: "all" })).toHaveLength(4);
		expect(filterParagraphs(paragraphs, { statusFilter: "translated" }).map((p) => p.id)).toEqual([1, 4]);
		expect(filterParagraphs(paragraphs, { statusFilter: "missing" }).map((p) => p.id)).toEqual([2, 3]);
		expect(formatParagraphCounts({ total: 4, translated: 2, missing: 2 })).toBe("段落：共 4 · 已翻译 2 · 未翻译 2");
	});

	it("进度与摘要", () => {
		const runningJob = {
			id: "translate-1",
			status: "running",
			counts: { total: 3, queued: 1, running: 1, done: 1, failed: 0, cancelled: 0 },
		};
		expect(jobProgressPercent(runningJob)).toBe(33);
		expect(jobSummaryText(runningJob)).toBe("正在翻译第 2 / 3 份文档");
		expect(jobProgressPercent(null)).toBe(0);
		expect(
			jobSummaryText({
				status: "done",
				counts: { total: 3, queued: 0, running: 0, done: 2, failed: 1, cancelled: 0 },
			}),
		).toBe("已完成 2 / 3 份文档，1 份失败");
		expect(
			jobSummaryText({
				status: "cancelled",
				counts: { total: 3, queued: 0, running: 0, done: 1, failed: 0, cancelled: 0 },
			}),
		).toBe("已取消：完成 1 / 3 份");
	});

	it("applyTranslationEvent：只认当前 job，文件与作业事件更新，终态不回退", () => {
		const job = {
			id: "translate-1",
			status: "running",
			counts: { total: 1, done: 0, failed: 0, cancelled: 0, queued: 1 },
			files: [{ index: 0, status: "queued", paragraphs: [] }],
		};
		expect(applyTranslationEvent(job, { type: "file", jobId: "other", index: 0, file: { status: "done" } })).toBe(job);
		const fileEvent = {
			type: "file",
			jobId: "translate-1",
			index: 0,
			file: { index: 0, status: "done", paragraphs: [{ id: 1, translation: "x", status: "done" }] },
		};
		const afterFile = applyTranslationEvent(job, fileEvent);
		expect(afterFile.files[0].status).toBe("done");
		const afterJob = applyTranslationEvent(afterFile, {
			type: "job",
			jobId: "translate-1",
			status: "done",
			counts: { total: 1, done: 1, failed: 0, cancelled: 0, queued: 0, paragraphs: { total: 1, translated: 1, missing: 0 } },
		});
		expect(afterJob.status).toBe("done");
		expect(afterJob.counts.paragraphs.translated).toBe(1);
		expect(
			applyTranslationEvent(afterJob, {
				type: "job",
				jobId: "translate-1",
				status: "running",
				counts: {},
			}).status,
		).toBe("done");
		expect(
			applyTranslationEvent(afterFile, {
				type: "file",
				jobId: "translate-1",
				index: 0,
				file: { index: 0, status: "running", paragraphs: [] },
			}).files[0].status,
		).toBe("done");
		expect(applyTranslationEvent(job, null)).toBe(job);
	});
});
