/**
 * 资料抽取执行器（`src/main/daemon/extract-runner.js`，#771）单元测试。
 *
 * 守八件事：
 *   1. 工作区文件清单（含 pdf）与路径校验（1–30 份、20 MiB、非空、逐层拒绝符号链接、越界）；
 *   2. 开始前的方案校验、模型门与单作业互斥（busy）；
 *   3. 一次性无工具内存宿主（toolsOverride[] / extensions[] / inMemorySession / markCompareRun）；
 *   4. 解析与引文核验落成四态单元格；单份失败不拖垮其它份；超时 / 取消；
 *   5. 单元格编辑（trim / 截断 2000 / 保留引文 / running 拒绝）与纳入开关；
 *   6. 导出 CSV / XLSX：默认 `抽取结果/`、只含勾选行、重名追加编号绝不覆盖、排他写；
 *   7. 审计只记相对路径 / 行数 / 字节数，不记字段值或正文；
 *   8. 作业上限 10 个与按工作区隔离状态。
 */
import { setTimeout as delay } from "node:timers/promises";
import JSZip from "jszip";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	EXTRACT_MAX_FILE_BYTES,
	EXTRACT_MAX_FILES,
	EXTRACT_MAX_VALUE_CHARS,
	normalizeExtractSchema,
} from "../../src/main/daemon/extract-core.js";
import {
	EXTRACT_FILE_EXTENSIONS,
	EXTRACT_RUNNER_REASONS,
	createExtractRunner,
	formatExtractCounts,
	listExtractionFiles,
	resolveExtractionFiles,
} from "../../src/main/daemon/extract-runner.js";

const ROOT = mkdtempSync(join(tmpdir(), "zw-extract-runner-"));
afterAll(() => {
	rmSync(ROOT, { recursive: true, force: true });
});

function makeWorkspace(name, files = {}) {
	const dir = join(ROOT, name);
	mkdirSync(dir, { recursive: true });
	for (const [relative, content] of Object.entries(files)) {
		const full = join(dir, relative);
		mkdirSync(join(full, ".."), { recursive: true });
		writeFileSync(full, content);
	}
	return dir;
}

const SCHEMA = {
	name: "合同信息",
	description: "抽取合同基础字段",
	instruction: "金额只取合同总金额",
	fields: [
		{ key: "party", label: "甲方", type: "text", description: "甲方名称", required: true },
		{ key: "amount", label: "金额", type: "number", description: "", required: true },
		{ key: "sign_date", label: "签署日期", type: "date", description: "", required: false },
		{ key: "renewal", label: "是否续签", type: "boolean", description: "", required: false },
	],
};

const SOURCE_A = "甲方：甲公司\n合同总金额：1,234.50 元\n签署日期：2026 年 1 月 5 日\n是否续签：否";
const SOURCE_B = "甲方：乙公司\n合同总金额：500 元\n签署日期：2026/2/1";

const OUTPUT_A = JSON.stringify({
	party: { value: "甲公司", evidence: "甲方：甲公司" },
	amount: { value: "100", evidence: "不存在的引文" },
	sign_date: { value: null, evidence: "" },
	renewal: { value: "yes", evidence: "是否续签：否" },
});

const OUTPUT_B = JSON.stringify({
	party: { value: "乙公司", evidence: "甲方：乙公司" },
	amount: { value: "约五千", evidence: "合同总金额：500 元" },
	sign_date: { value: "2026/2/1", evidence: "签署日期：2026/2/1" },
	renewal: { value: "maybe", evidence: "" },
});

/**
 * 假宿主：按调用顺序消费 behaviors。
 * 支持 `output`（assistant_done 文本）、`emitError`、`waitForAbort`（prompt 挂起直到 abort）。
 */
function makeHostFactory(behaviors = []) {
	const calls = [];
	let index = 0;
	const createHost = async (options) => {
		const behavior = typeof behaviors === "function" ? behaviors(options, index) : behaviors[index] ?? {};
		const record = {
			options,
			behavior,
			prompts: [],
			aborts: 0,
			disposes: 0,
			marked: false,
			aborted: false,
		};
		calls.push(record);
		index += 1;
		let releaseWait;
		const host = {
			markCompareRun() {
				record.marked = true;
			},
			async prompt(text) {
				record.prompts.push(text);
				if (behavior.waitForAbort === true) {
					await new Promise((resolve) => {
						releaseWait = resolve;
					});
					return;
				}
				if (typeof behavior.emitError === "string") {
					options.emit?.({ type: "run_error", message: behavior.emitError });
				}
				if (behavior.output !== undefined) {
					options.emit?.({ type: "assistant_done", message: { text: behavior.output } });
				}
				if (typeof behavior.streamedText === "string") {
					options.emit?.({ type: "assistant_text_delta", delta: behavior.streamedText });
				}
				options.emit?.({ type: "run_finished", outcome: "completed" });
			},
			abort() {
				record.aborts += 1;
				record.aborted = true;
				releaseWait?.();
			},
			dispose() {
				record.disposes += 1;
			},
		};
		record.host = host;
		return host;
	};
	return { createHost, calls };
}

function makeRunner(hostFactory, overrides = {}) {
	const events = [];
	const audits = [];
	const errors = [];
	const catalogCalls = [];
	const runner = createExtractRunner({
		getModelKey: () => "mock-model",
		getCatalog: async () => {
			catalogCalls.push(1);
			return { isUsable: (key) => key === "mock-model" };
		},
		getThinkingLevel: () => "medium",
		createHost: hostFactory.createHost,
		audit: (record) => audits.push(record),
		pushEvent: (event) => events.push(event),
		reportError: (message) => errors.push(message),
		now: new Date(2026, 0, 5, 9, 7, 0),
		...overrides,
	});
	return { runner, events, audits, errors, catalogCalls };
}

async function waitFor(predicate, desc = "条件", timeoutMs = 3000) {
	const started = Date.now();
	for (;;) {
		const value = await predicate();
		if (value) return value;
		if (Date.now() - started > timeoutMs) throw new Error(`等待超时：${desc}`);
		await delay(5);
	}
}

function waitForJob(runner, jobId, workspaceDir) {
	return waitFor(async () => {
		const state = runner.getState(jobId, workspaceDir === undefined ? undefined : { workspaceDir });
		const job = state.job;
		return job !== null && job.status !== "running" ? job : null;
	}, `作业 ${jobId} 结束`);
}

function filesMap(job) {
	return Object.fromEntries(job.files.map((file) => [file.name, file]));
}

describe("文件清单与路径校验", () => {
	it("listExtractionFiles 列出 pdf/docx/md/markdown/txt，跳过符号链接、.zerowork 与其它格式", () => {
		const ws = makeWorkspace("list", {
			"a.pdf": "%PDF-1.4",
			"b.docx": "PK",
			"c.md": "# 标题",
			"d.txt": "文本",
			"nested/e.markdown": "内容",
			"skip.json": "{}",
			".zerowork/ignored.md": "忽略",
		});
		symlinkSync(join(ws, "c.md"), join(ws, "link.md"));
		const listed = listExtractionFiles(ws);
		expect(EXTRACT_FILE_EXTENSIONS).toEqual([".pdf", ".docx", ".md", ".markdown", ".txt"]);
		expect(listed.files.map((file) => file.path.replace(/\\/g, "/")).sort()).toEqual(
			["a.pdf", "b.docx", "c.md", "d.txt", "nested/e.markdown"].sort(),
		);
		expect(listed.truncated).toBe(false);
		expect(listExtractionFiles("")).toEqual({ files: [], truncated: false, skipped: 0 });
	});

	it("resolveExtractionFiles：1–30 份、扩展名、重复、越界、缺失、空文件、纯空白、符号链接、超限", () => {
		const ws = makeWorkspace("resolve", {
			"ok.md": "有内容",
			"blank.txt": "  \n\t ",
			"empty.md": "",
			"note.json": "{}",
			"doc.pdf": "%PDF-1.4",
		});
		const outside = join(ROOT, "outside.md");
		writeFileSync(outside, "外部");
		symlinkSync(outside, join(ws, "link.md"));
		symlinkSync(ROOT, join(ws, "linkdir"));
		const big = join(ws, "big.txt");
		writeFileSync(big, "");
		truncateSync(big, EXTRACT_MAX_FILE_BYTES + 1);

		expect(resolveExtractionFiles({ workspaceDir: ws, paths: [] })).toMatchObject({
			ok: false,
			reason: "invalid-selection",
		});
		expect(resolveExtractionFiles({ workspaceDir: "", paths: ["ok.md"] })).toMatchObject({
			ok: false,
			reason: "invalid-selection",
		});
		const many = Array.from({ length: EXTRACT_MAX_FILES + 1 }, () => "ok.md");
		expect(resolveExtractionFiles({ workspaceDir: ws, paths: many })).toMatchObject({
			ok: false,
			reason: "too-many",
		});
		expect(resolveExtractionFiles({ workspaceDir: ws, paths: ["note.json"] })).toMatchObject({
			ok: false,
			reason: "unsupported-ext",
		});
		expect(resolveExtractionFiles({ workspaceDir: ws, paths: ["ok.md", "./ok.md"] })).toMatchObject({
			ok: false,
			reason: "duplicate",
		});
		expect(resolveExtractionFiles({ workspaceDir: ws, paths: ["../outside.md"] })).toMatchObject({
			ok: false,
			reason: "outside-workspace",
		});
		expect(resolveExtractionFiles({ workspaceDir: ws, paths: [outside] })).toMatchObject({
			ok: false,
			reason: "outside-workspace",
		});
		expect(resolveExtractionFiles({ workspaceDir: ws, paths: ["missing.md"] })).toMatchObject({
			ok: false,
			reason: "missing",
		});
		expect(resolveExtractionFiles({ workspaceDir: ws, paths: ["empty.md"] })).toMatchObject({
			ok: false,
			reason: "empty-file",
		});
		expect(resolveExtractionFiles({ workspaceDir: ws, paths: ["blank.txt"] })).toMatchObject({
			ok: false,
			reason: "empty-file",
		});
		expect(resolveExtractionFiles({ workspaceDir: ws, paths: ["link.md"] })).toMatchObject({
			ok: false,
			reason: "symlink",
		});
		expect(resolveExtractionFiles({ workspaceDir: ws, paths: ["linkdir/outside.md"] })).toMatchObject({
			ok: false,
			reason: "symlink",
		});
		expect(resolveExtractionFiles({ workspaceDir: ws, paths: ["big.txt"] })).toMatchObject({
			ok: false,
			reason: "too-large",
		});

		const resolved = resolveExtractionFiles({ workspaceDir: ws, paths: ["ok.md", "./doc.pdf"] });
		expect(resolved.ok).toBe(true);
		expect(resolved.files.map((file) => file.relPath)).toEqual(["ok.md", "doc.pdf"]);
		expect(resolved.files[1]).toMatchObject({ name: "doc.pdf", ext: ".pdf" });
		for (const reason of [
			"invalid-selection",
			"too-many",
			"duplicate",
			"unsupported-ext",
			"outside-workspace",
			"symlink",
			"missing",
			"too-large",
			"empty-file",
		]) {
			expect(EXTRACT_RUNNER_REASONS).toContain(reason);
		}
	});
});

describe("开始前的校验与模型门", () => {
	it("非法方案 / 非法路径 / 模型门都在创建作业前拒绝", async () => {
		const ws = makeWorkspace("gates", { "a.md": SOURCE_A });
		const hostFactory = makeHostFactory([]);
		const { runner, catalogCalls } = makeRunner(hostFactory);

		expect(await runner.start(null)).toMatchObject({ ok: false, reason: "invalid-selection" });
		expect(await runner.start({ workspaceDir: ws, paths: ["a.md"] })).toMatchObject({
			ok: false,
			reason: "invalid-schema",
		});
		expect(
			await runner.start({ workspaceDir: ws, paths: ["a.md"], schema: { name: "", fields: [] } }),
		).toMatchObject({ ok: false, reason: "invalid-schema" });
		expect(
			await runner.start({ workspaceDir: ws, paths: [], schema: SCHEMA }),
		).toMatchObject({ ok: false, reason: "invalid-selection" });
		expect(
			await runner.start({ workspaceDir: ws, paths: ["../x.md"], schema: SCHEMA }),
		).toMatchObject({ ok: false, reason: "outside-workspace" });
		expect(catalogCalls).toHaveLength(0);

		const noModel = makeRunner(hostFactory, { getModelKey: () => undefined });
		expect(
			await noModel.runner.start({ workspaceDir: ws, paths: ["a.md"], schema: SCHEMA }),
		).toMatchObject({ ok: false, reason: "no-model" });
		expect(noModel.catalogCalls).toHaveLength(0);

		const catalogError = makeRunner(hostFactory, {
			getCatalog: async () => {
				throw new Error("目录坏了");
			},
		});
		expect(
			await catalogError.runner.start({ workspaceDir: ws, paths: ["a.md"], schema: SCHEMA }),
		).toMatchObject({ ok: false, reason: "catalog-error" });

		const unavailable = makeRunner(hostFactory, {
			getModelKey: () => "other-model",
			getCatalog: async () => ({ isUsable: () => false }),
		});
		expect(
			await unavailable.runner.start({ workspaceDir: ws, paths: ["a.md"], schema: SCHEMA }),
		).toMatchObject({ ok: false, reason: "model-unavailable" });

		for (const made of [noModel, catalogError, unavailable]) {
			expect(made.runner.getState().job).toBeNull();
			expect(made.runner.getState().jobs).toEqual([]);
		}
		expect(hostFactory.calls).toHaveLength(0);
	});

	it("补充说明与方案说明合并，超长拒绝", async () => {
		const ws = makeWorkspace("instruction", { "a.md": SOURCE_A });
		const hostFactory = makeHostFactory([{ output: OUTPUT_A }]);
		const { runner } = makeRunner(hostFactory);
		const started = await runner.start({
			workspaceDir: ws,
			paths: ["a.md"],
			schema: SCHEMA,
			instruction: "额外补充：只取大写金额",
		});
		expect(started.ok).toBe(true);
		await waitForJob(runner, started.jobId);
		const prompt = hostFactory.calls[0].prompts[0];
		expect(prompt).toContain("金额只取合同总金额");
		expect(prompt).toContain("额外补充：只取大写金额");

		const tooLong = await runner.start({
			workspaceDir: ws,
			paths: ["a.md"],
			schema: SCHEMA,
			instruction: "x".repeat(2001),
		});
		expect(tooLong).toMatchObject({ ok: false, reason: "invalid-schema" });
	});
});

describe("顺序执行、宿主契约、四态与失败隔离", () => {
	it("两份文档顺序执行：一次性无工具内存宿主；四态单元格与计数正确；公开状态脱敏", async () => {
		const ws = makeWorkspace("full", { "a.md": SOURCE_A, "b.md": SOURCE_B });
		const hostFactory = makeHostFactory([{ output: OUTPUT_A }, { output: OUTPUT_B }]);
		const { runner, events, errors } = makeRunner(hostFactory);
		const normalized = normalizeExtractSchema(SCHEMA);
		expect(normalized.ok).toBe(true);

		const started = await runner.start({ workspaceDir: ws, paths: ["a.md", "b.md"], schema: SCHEMA });
		expect(started.ok).toBe(true);
		expect(started.jobId).toBe("extract-1");
		expect(started.job).toMatchObject({
			id: "extract-1",
			status: "running",
			schema: { name: "合同信息" },
		});
		expect(started.job.schema.fields.map((field) => field.key)).toEqual([
			"party",
			"amount",
			"sign_date",
			"renewal",
		]);
		expect(started.job.files.map((file) => file.status)).toEqual(["queued", "queued"]);
		expect(started.job.files[0]).toMatchObject({
			index: 0,
			relPath: "a.md",
			name: "a.md",
			ext: ".md",
			included: true,
			cells: {
				party: { value: "", status: "missing", evidence: "" },
				amount: { value: "", status: "missing", evidence: "" },
				sign_date: { value: "", status: "missing", evidence: "" },
				renewal: { value: "", status: "missing", evidence: "" },
			},
		});
		expect(started.job.files[0]).not.toHaveProperty("absPath");
		expect(started.job).not.toHaveProperty("workspaceDir");
		expect(JSON.stringify(started.job)).not.toContain(ws);

		const job = await waitForJob(runner, started.jobId);
		expect(job.status).toBe("done");
		expect(job.counts).toEqual({
			total: 2,
			queued: 0,
			running: 0,
			done: 2,
			failed: 0,
			cancelled: 0,
			included: 2,
			cells: { ok: 4, unverified: 1, invalid: 2, edited: 0, missing: 1 },
		});
		expect(formatExtractCounts([])).toMatchObject({ total: 0, cells: { ok: 0 } });

		const a = filesMap(job)["a.md"];
		expect(a.status).toBe("done");
		expect(a.cells).toEqual({
			party: { value: "甲公司", status: "ok", evidence: "甲方：甲公司" },
			amount: {
				value: "100",
				status: "unverified",
				evidence: "不存在的引文",
				message: "引文未在原文中找到",
			},
			sign_date: {
				value: "",
				status: "missing",
				evidence: "",
				message: "模型未给出该字段的值",
			},
			renewal: { value: "是", status: "ok", evidence: "是否续签：否" },
		});
		expect(a.counts).toEqual({ ok: 2, unverified: 1, invalid: 0, edited: 0, missing: 1 });

		const b = filesMap(job)["b.md"];
		expect(b.status).toBe("done");
		expect(b.cells.party).toMatchObject({ value: "乙公司", status: "ok" });
		expect(b.cells.amount).toMatchObject({ value: "约五千", status: "invalid" });
		expect(b.cells.amount.message).toContain("不是有效数字");
		expect(b.cells.sign_date).toMatchObject({ value: "2026-02-01", status: "ok" });
		expect(b.cells.renewal).toMatchObject({ value: "maybe", status: "invalid" });

		expect(hostFactory.calls).toHaveLength(2);
		for (const call of hostFactory.calls) {
			expect(call.options).toMatchObject({
				modelKey: "mock-model",
				cwd: ws,
				sceneId: "work",
				interactionId: "craft",
				toolsOverride: [],
				extensions: [],
				inMemorySession: true,
				thinkingLevel: "medium",
			});
			expect(call.marked).toBe(true);
			expect(call.aborts).toBe(0);
			expect(call.disposes).toBe(1);
		}
		const promptA = hostFactory.calls[0].prompts[0];
		expect(promptA).toContain("金额只取合同总金额");
		expect(promptA).toContain("- party（甲方）[text，必填]：甲方名称");
		expect(promptA).toContain("名称：a.md");
		expect(promptA).toContain(SOURCE_A);
		expect(hostFactory.calls[1].prompts[0]).toContain(SOURCE_B);

		const fileEvents = events.filter((event) => event.type === "file");
		expect(fileEvents.some((event) => event.index === 0 && event.file.status === "done")).toBe(true);
		const jobEvents = events.filter((event) => event.type === "job");
		expect(jobEvents.at(-1)).toMatchObject({ jobId: "extract-1", status: "done" });
		expect(JSON.stringify(events)).not.toContain(ws);
		expect(errors).toEqual([]);
	});

	it("单份失败不拖垮其它份（宿主报错 / 非法 JSON / 无返回）；pdf 提取失败也只记该份", async () => {
		const ws = makeWorkspace("failures", {
			"a.md": SOURCE_A,
			"b.md": SOURCE_B,
			"c.md": SOURCE_A,
			"scan.pdf": "%PDF-1.4",
			"good.docx": "PK",
		});
		const hostFactory = makeHostFactory([
			{ emitError: "厂商接口 500" },
			{ output: "完全不是 JSON 的输出" },
			{ output: undefined, streamedText: "" },
			{ output: OUTPUT_A },
		]);
		const extractDocument = async (absPath) => {
			if (absPath.endsWith(".pdf")) throw new Error("PDF 没有可提取的文本层");
			return { text: SOURCE_A, totalPages: 2 };
		};
		const { runner } = makeRunner(hostFactory, { extractDocument });
		const started = await runner.start({
			workspaceDir: ws,
			paths: ["a.md", "b.md", "c.md", "scan.pdf", "good.docx"],
			schema: SCHEMA,
		});
		expect(started.ok).toBe(true);
		const job = await waitForJob(runner, started.jobId);
		expect(job.status).toBe("done");
		const files = filesMap(job);
		expect(files["a.md"]).toMatchObject({ status: "failed", error: "厂商接口 500" });
		expect(files["b.md"].status).toBe("failed");
		expect(files["b.md"].error).toContain("不是合法的 JSON");
		expect(files["c.md"].status).toBe("failed");
		expect(files["c.md"].error).toContain("没有返回任何内容");
		expect(files["scan.pdf"].status).toBe("failed");
		expect(files["scan.pdf"].error).toContain("读取文档失败：scan.pdf");
		expect(files["scan.pdf"].error).toContain("PDF 没有可提取的文本层");
		expect(files["good.docx"].status).toBe("done");
		expect(files["good.docx"].cells.party).toMatchObject({ value: "甲公司", status: "ok" });
		expect(hostFactory.calls).toHaveLength(4);
		expect(hostFactory.calls[3].prompts[0]).toContain("页数：共 2 页");
		expect(job.counts).toMatchObject({ total: 5, done: 1, failed: 4, included: 5 });
	});

	it("pdf 无文本层（文本为空）与文本文件截断标注", async () => {
		const ws = makeWorkspace("empty-pdf", { "scan.pdf": "%PDF-1.4", "long.md": "0123456789ABC" });
		const hostFactory = makeHostFactory([{ output: OUTPUT_A }]);
		const { runner } = makeRunner(hostFactory, {
			extractDocument: async () => ({ text: "   " }),
			maxChars: 8,
		});
		const pdfStarted = await runner.start({ workspaceDir: ws, paths: ["scan.pdf"], schema: SCHEMA });
		const pdfJob = await waitForJob(runner, pdfStarted.jobId);
		expect(pdfJob.files[0].status).toBe("failed");
		expect(pdfJob.files[0].error).toContain("扫描版 PDF");

		const started = await runner.start({ workspaceDir: ws, paths: ["long.md"], schema: SCHEMA });
		const job = await waitForJob(runner, started.jobId);
		expect(job.files[0].status).toBe("done");
		expect(job.files[0].truncated).toBe(true);
		const prompt = hostFactory.calls[0].prompts[0];
		expect(prompt).toContain("01234567");
		expect(prompt).not.toContain("012345678");
		expect(prompt).toContain("原文过长已截断");
	});

	it("超时：中断宿主并记该份失败，继续下一份；超时信息含上限时长", async () => {
		const ws = makeWorkspace("timeout", { "slow.md": SOURCE_A, "fast.md": SOURCE_B });
		const hostFactory = makeHostFactory([{ waitForAbort: true }, { output: OUTPUT_B }]);
		const { runner } = makeRunner(hostFactory, { timeoutMs: 15 });
		const started = await runner.start({ workspaceDir: ws, paths: ["slow.md", "fast.md"], schema: SCHEMA });
		const job = await waitForJob(runner, started.jobId);
		const files = filesMap(job);
		expect(files["slow.md"].status).toBe("failed");
		expect(files["slow.md"].error).toContain("超时");
		expect(files["slow.md"].error).toContain("毫秒上限");
		expect(files["fast.md"].status).toBe("done");
		expect(hostFactory.calls[0].aborts).toBe(1);
		expect(hostFactory.calls[0].disposes).toBe(1);
	});
});

describe("取消与单作业互斥", () => {
	it("运行中拒绝第二个 start / 编辑 / 导出；取消后不再发起下一份请求", async () => {
		const ws = makeWorkspace("cancel", { "a.md": SOURCE_A, "b.md": SOURCE_B, "c.md": SOURCE_A });
		const hostFactory = makeHostFactory([{ waitForAbort: true }, { output: OUTPUT_B }]);
		const { runner } = makeRunner(hostFactory);
		const started = await runner.start({ workspaceDir: ws, paths: ["a.md", "b.md", "c.md"], schema: SCHEMA });
		expect(started.ok).toBe(true);
		const jobId = started.jobId;

		const second = await runner.start({ workspaceDir: ws, paths: ["c.md"], schema: SCHEMA });
		expect(second).toMatchObject({ ok: false, reason: "busy" });
		expect(runner.updateCell({ jobId, rowIndex: 0, fieldKey: "party", value: "改" })).toMatchObject({
			ok: false,
			reason: "busy",
		});
		expect(await runner.exportResult({ jobId, format: "csv" })).toMatchObject({
			ok: false,
			reason: "busy",
		});
		await waitFor(() => hostFactory.calls.length === 1 && hostFactory.calls[0].prompts.length === 1, "第一份开始");

		expect(runner.cancel(jobId)).toEqual({ ok: true });
		expect(runner.cancel(jobId)).toEqual({ ok: true });
		expect(runner.cancel("extract-999")).toMatchObject({ ok: false, reason: "not-found" });
		expect(runner.cancel("")).toMatchObject({ ok: false, reason: "not-found" });

		const job = await waitForJob(runner, jobId);
		expect(job.status).toBe("cancelled");
		expect(job.files.map((file) => file.status)).toEqual(["cancelled", "cancelled", "cancelled"]);
		expect(hostFactory.calls).toHaveLength(1);
		expect(hostFactory.calls[0].aborts).toBe(1);
		expect(hostFactory.calls[0].disposes).toBe(1);
		expect(runner.getState().activeJobId).toBeUndefined();

		// 取消后仍可再开新作业。
		const next = await runner.start({ workspaceDir: ws, paths: ["b.md"], schema: SCHEMA });
		expect(next.ok).toBe(true);
		await waitForJob(runner, next.jobId);
	});

	it("已完成的行在取消后保留 done 并可编辑 / 导出", async () => {
		const ws = makeWorkspace("cancel-partial", { "a.md": SOURCE_A, "b.md": SOURCE_B });
		const hostFactory = makeHostFactory([{ output: OUTPUT_A }, { waitForAbort: true }]);
		const { runner } = makeRunner(hostFactory);
		const started = await runner.start({ workspaceDir: ws, paths: ["a.md", "b.md"], schema: SCHEMA });
		await waitFor(() => hostFactory.calls.length === 2 && hostFactory.calls[1].prompts.length === 1, "第二份开始");
		expect(runner.cancel(started.jobId)).toEqual({ ok: true });
		const job = await waitForJob(runner, started.jobId);
		expect(job.status).toBe("cancelled");
		expect(filesMap(job)["a.md"].status).toBe("done");
		expect(filesMap(job)["b.md"].status).toBe("cancelled");

		const edited = runner.updateCell({
			jobId: started.jobId,
			rowIndex: 0,
			fieldKey: "amount",
			value: " 100 ",
		});
		expect(edited.ok).toBe(true);
		expect(edited.job.files[0].cells.amount).toMatchObject({
			value: "100",
			status: "edited",
			evidence: "不存在的引文",
		});
		const exported = await runner.exportResult({ jobId: started.jobId, format: "csv" });
		expect(exported.ok).toBe(true);
		expect(exported.rows).toBe(2);
	});
});

describe("编辑、纳入与导出", () => {
	it("编辑校验：字段 / 行号 / trim / 换行 / 截断 2000 / 保留引文", async () => {
		const ws = makeWorkspace("edit", { "a.md": SOURCE_A });
		const hostFactory = makeHostFactory([{ output: OUTPUT_A }]);
		const { runner } = makeRunner(hostFactory);
		const started = await runner.start({ workspaceDir: ws, paths: ["a.md"], schema: SCHEMA });
		await waitForJob(runner, started.jobId);

		expect(runner.updateCell({ jobId: "extract-404", rowIndex: 0, fieldKey: "party", value: "x" })).toMatchObject({
			ok: false,
			reason: "not-found",
		});
		expect(runner.updateCell({ jobId: started.jobId, rowIndex: 5, fieldKey: "party", value: "x" })).toMatchObject({
			ok: false,
			reason: "invalid-row",
		});
		expect(runner.updateCell({ jobId: started.jobId, rowIndex: -1, fieldKey: "party", value: "x" })).toMatchObject({
			ok: false,
			reason: "invalid-row",
		});
		expect(
			runner.updateCell({ jobId: started.jobId, rowIndex: 0, fieldKey: "nope", value: "x" }),
		).toMatchObject({ ok: false, reason: "invalid-field" });
		expect(runner.updateCell(null)).toMatchObject({ ok: false, reason: "invalid-row" });

		const edited = runner.updateCell({
			jobId: started.jobId,
			rowIndex: 0,
			fieldKey: "party",
			value: "  甲公司（修订）\r\n第二行  ",
		});
		expect(edited.ok).toBe(true);
		expect(edited.job.files[0].cells.party).toEqual({
			value: "甲公司（修订）\n第二行",
			status: "edited",
			evidence: "甲方：甲公司",
			message: "已手动修改",
		});
		expect(edited.job.counts.cells).toMatchObject({ edited: 1, ok: 1, unverified: 1, invalid: 0, missing: 1 });

		const longValue = "字".repeat(EXTRACT_MAX_VALUE_CHARS + 5);
		const truncated = runner.updateCell({
			jobId: started.jobId,
			rowIndex: 0,
			fieldKey: "amount",
			value: longValue,
		});
		expect(truncated.job.files[0].cells.amount.value.length).toBe(EXTRACT_MAX_VALUE_CHARS);
		expect(truncated.job.files[0].cells.amount.status).toBe("edited");
		expect(truncated.job.files[0].cells.amount.message).toContain("已截断");
		expect(truncated.job.files[0].cells.amount.evidence).toBe("不存在的引文");

		// 非字符串值按字符串处理。
		const numeric = runner.updateCell({
			jobId: started.jobId,
			rowIndex: 0,
			fieldKey: "sign_date",
			value: 20260105,
		});
		expect(numeric.job.files[0].cells.sign_date.value).toBe("20260105");
	});

	it("导出 CSV：默认 抽取结果/、只含勾选行、BOM、重名（2）不覆盖、审计不记值", async () => {
		const ws = makeWorkspace("export-csv", { "a.md": SOURCE_A, "b.md": SOURCE_B });
		const hostFactory = makeHostFactory([{ output: OUTPUT_A }, { output: OUTPUT_B }]);
		const { runner, audits } = makeRunner(hostFactory);
		const started = await runner.start({ workspaceDir: ws, paths: ["a.md", "b.md"], schema: SCHEMA });
		const jobId = started.jobId;
		await waitForJob(runner, jobId);
		runner.updateCell({ jobId, rowIndex: 0, fieldKey: "party", value: "甲公司（改）" });
		expect(runner.setIncluded({ jobId, rowIndex: 1, included: false }).ok).toBe(true);
		expect(runner.getState(jobId).job.files[1].included).toBe(false);
		expect(runner.setIncluded({ jobId, rowIndex: 1, included: false }).job.counts.included).toBe(1);
		expect(runner.setIncluded(null)).toMatchObject({ ok: false, reason: "invalid-row" });
		expect(runner.setIncluded({ jobId, rowIndex: 9, included: true })).toMatchObject({
			ok: false,
			reason: "invalid-row",
		});
		expect(runner.setIncluded({ jobId: "extract-404", rowIndex: 0, included: false })).toMatchObject({
			ok: false,
			reason: "not-found",
		});

		expect(await runner.exportResult({ jobId, format: "pdf" })).toMatchObject({
			ok: false,
			reason: "invalid-export",
		});
		expect(await runner.exportResult({ jobId: "extract-404" })).toMatchObject({
			ok: false,
			reason: "not-found",
		});
		expect(await runner.exportResult(null)).toMatchObject({ ok: false, reason: "invalid-export" });

		const first = await runner.exportResult({ jobId, format: "csv" });
		expect(first).toMatchObject({
			ok: true,
			fileName: "抽取-合同信息-20260105-0907.csv",
			relPath: "抽取结果/抽取-合同信息-20260105-0907.csv",
			rows: 1,
			format: "csv",
		});
		const firstPath = join(ws, "抽取结果", first.fileName);
		expect(existsSync(firstPath)).toBe(true);
		const content = readFileSync(firstPath, "utf8");
		expect(first.bytes).toBe(Buffer.byteLength(content, "utf8"));
		expect(content.startsWith("﻿")).toBe(true);
		const lines = content.slice(1).split("\n");
		expect(lines[0]).toBe("文档,甲方,金额,签署日期,是否续签");
		expect(content).toContain("a.md,甲公司（改）,100,,是");
		expect(content).not.toContain("b.md");
		expect(content).not.toContain("乙公司");

		const second = await runner.exportResult({ jobId });
		expect(second.ok).toBe(true);
		expect(second.fileName).toBe("抽取-合同信息-20260105-0907（2）.csv");
		expect(readFileSync(firstPath, "utf8")).toBe(content);

		const exportAudits = audits.filter((record) => record.detail.startsWith("抽取导出："));
		expect(exportAudits).toHaveLength(2);
		expect(exportAudits[0]).toMatchObject({ category: "file", outcome: "allowed" });
		expect(exportAudits[0].detail).toBe(
			`抽取导出：抽取结果/抽取-合同信息-20260105-0907.csv，1 行，${first.bytes} 字节`,
		);
		for (const record of exportAudits) {
			expect(record.detail).not.toContain("甲公司（改）");
			expect(record.detail).not.toContain("甲公司");
			expect(record.detail).not.toContain("乙公司");
		}
	});

	it("导出 XLSX：最小合法包、值来自编辑后的单元格；勾选全部取消回 empty-selection", async () => {
		const ws = makeWorkspace("export-xlsx", { "a.md": SOURCE_A, "b.md": SOURCE_B });
		const hostFactory = makeHostFactory([{ output: OUTPUT_A }, { output: OUTPUT_B }]);
		const { runner, audits } = makeRunner(hostFactory);
		const started = await runner.start({ workspaceDir: ws, paths: ["a.md", "b.md"], schema: SCHEMA });
		const jobId = started.jobId;
		await waitForJob(runner, jobId);
		runner.updateCell({ jobId, rowIndex: 0, fieldKey: "party", value: "甲<&>公司" });
		runner.setIncluded({ jobId, rowIndex: 1, included: false });

		const exported = await runner.exportResult({
			jobId,
			format: "xlsx",
			outputDir: "自定义/导出",
		});
		expect(exported.ok).toBe(true);
		expect(exported.fileName).toBe("抽取-合同信息-20260105-0907.xlsx");
		expect(exported.relPath).toBe("自定义/导出/抽取-合同信息-20260105-0907.xlsx");
		expect(exported.rows).toBe(1);
		const buffer = readFileSync(join(ws, "自定义", "导出", exported.fileName));
		expect(exported.bytes).toBe(buffer.length);
		const zip = await JSZip.loadAsync(buffer);
		const sheet = await zip.file("xl/worksheets/sheet1.xml").async("string");
		expect(sheet).toContain("甲&lt;&amp;&gt;公司");
		expect(sheet).toContain('state="frozen"');
		expect(sheet).not.toContain("乙公司");
		const workbook = await zip.file("xl/workbook.xml").async("string");
		expect(workbook).toContain('name="合同信息"');
		const auditRecord = audits.find((record) => record.detail.startsWith("抽取导出："));
		expect(auditRecord.detail).toBe(
			`抽取导出：自定义/导出/抽取-合同信息-20260105-0907.xlsx，1 行，${exported.bytes} 字节`,
		);
		expect(auditRecord.detail).not.toContain("甲<&>公司");

		runner.setIncluded({ jobId, rowIndex: 0, included: false });
		expect(await runner.exportResult({ jobId, format: "csv" })).toMatchObject({
			ok: false,
			reason: "empty-selection",
		});
	});

	it("导出目录边界：越界 / 绝对路径 / 符号链接 / 非目录 / NUL 都拒绝且不写文件", async () => {
		const ws = makeWorkspace("export-boundary", { "a.md": SOURCE_A, "file.txt": "占位" });
		const outside = join(ROOT, "outside-export");
		mkdirSync(outside, { recursive: true });
		symlinkSync(outside, join(ws, "链接目录"));
		const hostFactory = makeHostFactory([{ output: OUTPUT_A }]);
		const { runner } = makeRunner(hostFactory);
		const started = await runner.start({ workspaceDir: ws, paths: ["a.md"], schema: SCHEMA });
		await waitForJob(runner, started.jobId);
		const jobId = started.jobId;

		for (const [outputDir, reason] of [
			["../out", "outside-workspace"],
			["/tmp/out", "outside-workspace"],
			[".", "outside-workspace"],
			["a\0b", "invalid-output-dir"],
			["file.txt/sub", "invalid-output-dir"],
			["链接目录", "symlink"],
			["链接目录/子目录", "symlink"],
		]) {
			const result = await runner.exportResult({ jobId, format: "csv", outputDir });
			expect(result, outputDir).toMatchObject({ ok: false, reason });
		}
		expect(existsSync(join(ws, "抽取结果"))).toBe(false);
		expect(existsSync(join(ws, "file.txt"))).toBe(true);
		expect(readFileSync(join(ws, "file.txt"), "utf8")).toBe("占位");
	});
});

describe("作业上限与工作区隔离", () => {
	it("最多保留 10 个作业，超出淘汰最旧的非 running 作业", async () => {
		const ws = makeWorkspace("cap", { "a.md": SOURCE_A });
		const hostFactory = makeHostFactory(() => ({ output: OUTPUT_A }));
		const { runner } = makeRunner(hostFactory);
		for (let i = 1; i <= 11; i += 1) {
			const started = await runner.start({ workspaceDir: ws, paths: ["a.md"], schema: SCHEMA });
			expect(started.ok).toBe(true);
			expect(started.jobId).toBe(`extract-${i}`);
			await waitForJob(runner, started.jobId);
		}
		const state = runner.getState();
		expect(state.jobs).toHaveLength(10);
		expect(state.jobs.map((item) => item.id)).not.toContain("extract-1");
		expect(state.jobs.map((item) => item.id)).toContain("extract-11");
		expect(state.job.id).toBe("extract-11");
		expect(runner.getState("extract-1").job).toBeNull();
	});

	it("getState 按工作区隔离：指定 jobId 或列表都不泄漏别的工作区", async () => {
		const wsA = makeWorkspace("iso-a", { "a.md": SOURCE_A });
		const wsB = makeWorkspace("iso-b", { "a.md": SOURCE_B });
		const hostFactory = makeHostFactory(() => ({ output: OUTPUT_A }));
		const { runner } = makeRunner(hostFactory);
		const a = await runner.start({ workspaceDir: wsA, paths: ["a.md"], schema: SCHEMA });
		await waitForJob(runner, a.jobId);
		const b = await runner.start({ workspaceDir: wsB, paths: ["a.md"], schema: SCHEMA });
		await waitForJob(runner, b.jobId);

		const stateA = runner.getState(undefined, { workspaceDir: wsA });
		expect(stateA.job.id).toBe(a.jobId);
		expect(stateA.jobs.map((item) => item.id)).toEqual([a.jobId]);
		expect(runner.getState(b.jobId, { workspaceDir: wsA }).job).toBeNull();
		expect(runner.getState(b.jobId, { workspaceDir: wsB }).job.id).toBe(b.jobId);
		const all = runner.getState();
		expect(all.jobs.map((item) => item.id)).toEqual([b.jobId, a.jobId]);
		expect(all.job.id).toBe(b.jobId);
	});
});
