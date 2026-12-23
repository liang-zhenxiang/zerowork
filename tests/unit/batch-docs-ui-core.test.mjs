/**
 * 批量文档工作台的界面侧纯逻辑（`src/renderer/src/batch-docs-core.js`）单元测试（#737）。
 *
 * 守五件事：
 *   1. 状态文案与视觉档位（未知状态不露英文枚举名、不出现 undefined）；
 *   2. 文件过滤（关键词查名称与路径、类型筛选、非法入参）；
 *   3. 前置校验与 daemon / 剧本输入规则同口径（模式、2–30 份、指令、必填输入）；
 *   4. 事件归并（jobId 过滤、index 越界、不可变、终态不回退、未知事件返回原引用）；
 *   5. 大小 / 计数 / 进度 / 差异摘要与行类格式化。
 */
import { describe, expect, it } from "vitest";
import {
	BATCH_MAX_FILES,
	BATCH_MIN_FILES,
	BATCH_TYPE_FILTERS,
	applyBatchEvent,
	batchDiffSummary,
	batchFileKind,
	batchFileTypeLabel,
	batchProgress,
	batchStatusLabel,
	batchStatusTone,
	batchTruncatedText,
	canStartBatch,
	diffRowClass,
	filterBatchFiles,
	formatBatchCountsText,
	formatBatchFileSize,
	mergeBatchFile,
	originalTextFromDiff,
} from "../../src/renderer/src/batch-docs-core.js";

const FILES = [
	{ path: "docs/季度总结.md", name: "季度总结.md", dir: "docs", size: 2048, mtime: 300 },
	{ path: "会议纪要.txt", name: "会议纪要.txt", dir: ".", size: 512, mtime: 200 },
	{ path: "archive/年度计划.markdown", name: "年度计划.markdown", dir: "archive", size: 4096, mtime: 100 },
	{ path: "projects/合同.docx", name: "合同.docx", dir: "projects", size: 10240, mtime: 50 },
];

function makeJob(overrides = {}) {
	return {
		id: "batch-1",
		mode: "report",
		instruction: "提炼要点",
		createdAt: 1000,
		status: "running",
		counts: { total: 2, done: 0, failed: 0, accepted: 0, rejected: 0, stale: 0 },
		files: [
			{ index: 0, relPath: "a.md", name: "a.md", ext: ".md", size: 10, status: "queued" },
			{ index: 1, relPath: "b.txt", name: "b.txt", ext: ".txt", size: 20, status: "queued" },
		],
		...overrides,
	};
}

describe("状态文案与类型标签", () => {
	it("八种状态各有中文文案与档位", () => {
		expect(batchStatusLabel("queued")).toBe("排队");
		expect(batchStatusLabel("running")).toBe("生成中");
		expect(batchStatusLabel("done")).toBe("完成");
		expect(batchStatusLabel("failed")).toBe("失败");
		expect(batchStatusLabel("cancelled")).toBe("已取消");
		expect(batchStatusLabel("accepted")).toBe("已接受");
		expect(batchStatusLabel("rejected")).toBe("已拒绝");
		expect(batchStatusLabel("stale")).toBe("已过期");

		expect(batchStatusTone("running")).toBe("running");
		expect(batchStatusTone("done")).toBe("ok");
		expect(batchStatusTone("accepted")).toBe("ok");
		expect(batchStatusTone("failed")).toBe("error");
		expect(batchStatusTone("stale")).toBe("warn");
		expect(batchStatusTone("queued")).toBe("muted");
	});

	it("未知状态原样显示，空值给「未知状态」", () => {
		expect(batchStatusLabel("mystery")).toBe("mystery");
		expect(batchStatusLabel("")).toBe("未知状态");
		expect(batchStatusLabel(undefined)).toBe("未知状态");
		expect(batchStatusTone("mystery")).toBe("muted");
		expect(batchStatusTone(undefined)).toBe("muted");
	});

	it("文件类型同时认对象与字符串，未知扩展名归「文档」", () => {
		expect(batchFileKind({ name: "a.md" })).toBe("markdown");
		expect(batchFileKind({ path: "dir/B.MARKDOWN" })).toBe("markdown");
		expect(batchFileKind({ name: "c.txt" })).toBe("text");
		expect(batchFileKind({ name: "d.docx" })).toBe("word");
		expect(batchFileKind({ name: "e.pdf" })).toBe("other");
		expect(batchFileTypeLabel({ name: "a.md" })).toBe("Markdown");
		expect(batchFileTypeLabel("c.txt")).toBe("文本");
		expect(batchFileTypeLabel("d.docx")).toBe("Word");
		expect(batchFileTypeLabel("e.pdf")).toBe("文档");
	});

	it("截断原因翻译成可读文案，未知原因不露英文枚举名", () => {
		expect(batchTruncatedText("text-limit")).toBe("原文过长，仅提供了前部分内容。");
		expect(batchTruncatedText("diff-budget")).toContain("内联高亮可能不精确");
		expect(batchTruncatedText("weird")).toBe("结果已被截断，只处理了文档的一部分。");
		expect(batchTruncatedText(undefined)).toBe("结果已被截断，只处理了文档的一部分。");
	});
});

describe("filterBatchFiles", () => {
	it("默认返回全部文件的新数组", () => {
		const result = filterBatchFiles(FILES);
		expect(result).toEqual(FILES);
		expect(result).not.toBe(FILES);
	});

	it("关键词不区分大小写，名称与相对路径都参与", () => {
		expect(filterBatchFiles(FILES, { query: "季度" }).map((f) => f.name)).toEqual(["季度总结.md"]);
		expect(filterBatchFiles(FILES, { query: "ARCHIVE" }).map((f) => f.name)).toEqual([
			"年度计划.markdown",
		]);
		expect(filterBatchFiles(FILES, { query: "  " })).toHaveLength(FILES.length);
		expect(filterBatchFiles(FILES, { query: "不存在" })).toEqual([]);
	});

	it("类型筛选按 Markdown / 文本 / Word 分类", () => {
		expect(filterBatchFiles(FILES, { typeFilter: "markdown" }).map((f) => f.name)).toEqual([
			"季度总结.md",
			"年度计划.markdown",
		]);
		expect(filterBatchFiles(FILES, { typeFilter: "text" }).map((f) => f.name)).toEqual(["会议纪要.txt"]);
		expect(filterBatchFiles(FILES, { typeFilter: "word" }).map((f) => f.name)).toEqual(["合同.docx"]);
		expect(filterBatchFiles(FILES, { typeFilter: "unknown" })).toHaveLength(FILES.length);
	});

	it("关键词与类型可叠加；非法入参不抛错", () => {
		expect(filterBatchFiles(FILES, { query: "计划", typeFilter: "markdown" }).map((f) => f.name)).toEqual([
			"年度计划.markdown",
		]);
		expect(filterBatchFiles(null)).toEqual([]);
		expect(filterBatchFiles([null, "x", ...FILES])).toEqual(FILES);
		expect(BATCH_TYPE_FILTERS.map((item) => item.id)).toEqual(["all", "markdown", "text", "word"]);
	});
});

describe("大小、计数与进度", () => {
	it("大小按 B / KB / MB 分档，非法值给「—」", () => {
		expect(formatBatchFileSize(0)).toBe("0 B");
		expect(formatBatchFileSize(512)).toBe("512 B");
		expect(formatBatchFileSize(1024)).toBe("1.0 KB");
		expect(formatBatchFileSize(1536)).toBe("1.5 KB");
		expect(formatBatchFileSize(100 * 1024)).toBe("100 KB");
		expect(formatBatchFileSize(2 * 1024 * 1024)).toBe("2.0 MB");
		expect(formatBatchFileSize(-1)).toBe("—");
		expect(formatBatchFileSize(Number.NaN)).toBe("—");
		expect(formatBatchFileSize("12")).toBe("—");
	});

	it("计数文案固定四项，缺字段按 0", () => {
		expect(
			formatBatchCountsText({ total: 4, done: 1, accepted: 2, rejected: 0, failed: 1, stale: 0 }),
		).toBe("已接受 2 · 已拒绝 0 · 失败 1 · 已过期 0");
		expect(formatBatchCountsText({})).toBe("已接受 0 · 已拒绝 0 · 失败 0 · 已过期 0");
		expect(formatBatchCountsText(null)).toBe("已接受 0 · 已拒绝 0 · 失败 0 · 已过期 0");
	});

	it("进度按 counts 求和；给了 files 时把已取消也算完成", () => {
		const counts = { total: 4, done: 1, failed: 1, accepted: 1, rejected: 0, stale: 0 };
		expect(batchProgress(counts)).toEqual({ completed: 3, total: 4, percent: 75 });
		expect(batchProgress({ total: 0 })).toEqual({ completed: 0, total: 0, percent: 0 });
		expect(batchProgress({ total: 2, done: 2 })).toEqual({ completed: 2, total: 2, percent: 100 });

		const files = [
			{ status: "done" },
			{ status: "cancelled" },
			{ status: "queued" },
			{ status: "running" },
		];
		expect(batchProgress({ total: 4 }, files)).toEqual({ completed: 2, total: 4, percent: 50 });
	});
});

describe("canStartBatch", () => {
	const base = {
		selectedCount: 2,
		mode: "report",
		source: "custom",
		instruction: "提炼要点",
	};

	it("合法自定义指令通过", () => {
		expect(canStartBatch(base)).toEqual({ ok: true });
	});

	it("模式不支持 / 数量不在 2–30 / 指令为空分别拒绝", () => {
		expect(canStartBatch({ ...base, mode: "delete" })).toMatchObject({
			ok: false,
			reason: "invalid-mode",
		});
		expect(canStartBatch({ ...base, selectedCount: BATCH_MIN_FILES - 1 })).toMatchObject({
			ok: false,
			reason: "too-few",
		});
		expect(canStartBatch({ ...base, selectedCount: BATCH_MAX_FILES + 1 })).toMatchObject({
			ok: false,
			reason: "too-many",
		});
		expect(canStartBatch({ ...base, selectedCount: BATCH_MIN_FILES })).toEqual({ ok: true });
		expect(canStartBatch({ ...base, selectedCount: BATCH_MAX_FILES })).toEqual({ ok: true });
		expect(canStartBatch({ ...base, instruction: "   " })).toMatchObject({
			ok: false,
			reason: "empty-instruction",
		});
	});

	it("工作区剧本：缺剧本 / 必填未填拒绝，default 可回填，选填可空", () => {
		const playbook = {
			id: "weekly",
			inputs: [
				{ key: "focus", label: "关注点", required: true, default: "" },
				{ key: "audience", label: "对象", required: false, default: "" },
			],
		};
		expect(canStartBatch({ ...base, source: "playbook" })).toMatchObject({
			ok: false,
			reason: "no-playbook",
		});
		expect(
			canStartBatch({
				...base,
				source: "playbook",
				playbook,
				playbookInputs: {},
			}),
		).toMatchObject({ ok: false, reason: "missing-input" });
		expect(
			canStartBatch({
				...base,
				source: "playbook",
				playbook,
				playbookInputs: { focus: "   " },
			}),
		).toMatchObject({ ok: false, reason: "missing-input" });
		expect(
			canStartBatch({
				...base,
				source: "playbook",
				playbook,
				playbookInputs: { focus: "风险项" },
			}),
		).toEqual({ ok: true });
		// default 回填：值缺失时用剧本里的默认值
		const withDefault = {
			id: "weekly",
			inputs: [{ key: "focus", label: "关注点", required: true, default: "本周进展" }],
		};
		expect(
			canStartBatch({
				...base,
				source: "playbook",
				playbook: withDefault,
				playbookInputs: {},
			}),
		).toEqual({ ok: true });
		// 自定义指令切到剧本时不看 instruction
		expect(
			canStartBatch({
				...base,
				source: "playbook",
				instruction: "",
				playbook: { id: "p", inputs: [] },
				playbookInputs: {},
			}),
		).toEqual({ ok: true });
	});
});

describe("事件归并", () => {
	it("jobId 不匹配 / 未知事件 / 非法事件一律返回原引用", () => {
		const job = makeJob();
		expect(applyBatchEvent(job, { type: "file", jobId: "other", index: 0, file: { status: "done" } })).toBe(job);
		expect(applyBatchEvent(job, { type: "unknown", jobId: "batch-1" })).toBe(job);
		expect(applyBatchEvent(job, null)).toBe(job);
		expect(applyBatchEvent(job, { type: "job", jobId: "batch-1" })).toBe(job);
	});

	it("file 事件只改对应 index 且不修改原对象", () => {
		const job = makeJob();
		const next = applyBatchEvent(job, {
			type: "file",
			jobId: "batch-1",
			index: 1,
			file: { index: 1, status: "done", resultText: "结果" },
		});
		expect(next).not.toBe(job);
		expect(next.files[1]).toMatchObject({ index: 1, status: "done", resultText: "结果" });
		expect(next.files[0]).toBe(job.files[0]);
		expect(job.files[1].status).toBe("queued");
	});

	it("index 越界 / 非整数时原引用返回", () => {
		const job = makeJob();
		expect(mergeBatchFile(job, -1, { status: "done" })).toBe(job);
		expect(mergeBatchFile(job, 9, { status: "done" })).toBe(job);
		expect(mergeBatchFile(job, 1.5, { status: "done" })).toBe(job);
		expect(mergeBatchFile(job, 0, null)).toBe(job);
		expect(
			applyBatchEvent(job, { type: "file", jobId: "batch-1", index: 5, file: { status: "done" } }),
		).toBe(job);
	});

	it("job 事件更新状态与 counts", () => {
		const job = makeJob();
		const next = applyBatchEvent(job, {
			type: "job",
			jobId: "batch-1",
			status: "done",
			counts: { total: 2, done: 2, failed: 0, accepted: 0, rejected: 0, stale: 0 },
		});
		expect(next).not.toBe(job);
		expect(next.status).toBe("done");
		expect(next.counts).toEqual({ total: 2, done: 2, failed: 0, accepted: 0, rejected: 0, stale: 0 });
		// counts 是新对象，不与事件共享引用
		expect(next.counts).not.toBe(job.counts);
	});

	it("终态不回退：done 作业迟到的 running 事件被忽略", () => {
		const job = makeJob({ status: "done", counts: { total: 2, done: 2 } });
		const runningJobEvent = { type: "job", jobId: "batch-1", status: "running" };
		expect(applyBatchEvent(job, runningJobEvent)).toBe(job);

		const lateFile = {
			type: "file",
			jobId: "batch-1",
			index: 0,
			file: { index: 0, status: "running" },
		};
		expect(applyBatchEvent(job, lateFile)).toBe(job);
		// 终态后仍允许 accept / reject 的终态文件事件
		const accepted = applyBatchEvent(job, {
			type: "file",
			jobId: "batch-1",
			index: 0,
			file: { index: 0, status: "accepted", acceptedPath: "a.md" },
		});
		expect(accepted.files[0]).toMatchObject({ status: "accepted", acceptedPath: "a.md" });
		// 终态作业的 counts 更新（accept 之后）仍被接受
		const counted = applyBatchEvent(job, {
			type: "job",
			jobId: "batch-1",
			status: "done",
			counts: { total: 2, done: 1, accepted: 1 },
		});
		expect(counted.counts).toEqual({ total: 2, done: 1, accepted: 1 });
	});

	it("文件已接受 / 已拒绝后，迟到的 done / running 不覆盖", () => {
		const job = makeJob({
			status: "done",
			files: [
				{ index: 0, status: "accepted", acceptedPath: "a.md" },
				{ index: 1, status: "rejected" },
			],
		});
		expect(
			applyBatchEvent(job, { type: "file", jobId: "batch-1", index: 0, file: { status: "done" } }),
		).toBe(job);
		expect(
			applyBatchEvent(job, { type: "file", jobId: "batch-1", index: 1, file: { status: "running" } }),
		).toBe(job);
		// 保留其它字段的浅合并
		const next = applyBatchEvent(job, {
			type: "file",
			jobId: "batch-1",
			index: 0,
			file: { status: "accepted", acceptedPath: "new/path.md" },
		});
		expect(next.files[0]).toMatchObject({ status: "accepted", acceptedPath: "new/path.md" });
	});
});

describe("差异摘要与行类", () => {
	const diff = {
		identical: false,
		truncated: true,
		truncatedReason: "paragraph-limit",
		stats: { added: 2, removed: 1, changed: 3 },
		rows: [
			{ kind: "equal" },
			{ kind: "insert" },
			{ kind: "delete" },
			{ kind: "change" },
			{ kind: "change" },
			{ kind: "change" },
		],
	};

	it("摘要使用引擎 stats，不重算", () => {
		expect(batchDiffSummary(diff)).toEqual({
			identical: false,
			truncated: true,
			truncatedReason: "paragraph-limit",
			added: 2,
			removed: 1,
			changed: 3,
			rowCount: 6,
			changes: 5,
			summary: "+2 −1 ~3",
		});
	});

	it("相同 / 空 / 非法 diff 都有稳定形态", () => {
		expect(batchDiffSummary({ identical: true, stats: { added: 0, removed: 0, changed: 0 }, rows: [] })).toMatchObject({
			identical: true,
			truncated: false,
			summary: "没有差异",
			changes: 0,
		});
		expect(batchDiffSummary(null)).toMatchObject({
			identical: false,
			truncated: false,
			added: 0,
			removed: 0,
			changed: 0,
			rowCount: 0,
			changes: 0,
			summary: "+0 −0 ~0",
		});
	});

	it("行类按 kind 映射，未知 kind 只给基础类", () => {
		expect(diffRowClass("insert")).toBe("batch-diff-row batch-diff-row-insert");
		expect(diffRowClass("delete")).toBe("batch-diff-row batch-diff-row-delete");
		expect(diffRowClass("change")).toBe("batch-diff-row batch-diff-row-change");
		expect(diffRowClass("equal")).toBe("batch-diff-row batch-diff-row-equal");
		expect(diffRowClass("weird")).toBe("batch-diff-row");
	});

	it("从差异行左侧重建原文预览：忽略新增行、拼回内联片段、空 diff 返回空串", () => {
		const diff = {
			rows: [
				{ kind: "equal", left: [{ text: "第一段", kind: "same" }], right: [{ text: "第一段", kind: "same" }] },
				{ kind: "change", left: [{ text: "旧", kind: "del" }, { text: "文", kind: "same" }], right: [{ text: "新文", kind: "ins" }] },
				{ kind: "delete", left: [{ text: "删掉的段落", kind: "del" }], right: [] },
				{ kind: "insert", left: [], right: [{ text: "新增的段落", kind: "ins" }] },
			],
		};
		expect(originalTextFromDiff(diff)).toBe("第一段\n旧文\n删掉的段落");
		expect(originalTextFromDiff({ rows: [] })).toBe("");
		expect(originalTextFromDiff(null)).toBe("");
		expect(originalTextFromDiff({ rows: [{ kind: "insert", right: [{ text: "只新增", kind: "ins" }] }] })).toBe("");
	});
});
