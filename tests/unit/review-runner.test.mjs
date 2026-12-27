/**
 * 文档审阅规则台执行器（`src/main/daemon/review-runner.js`，#783）单元测试。
 *
 * 守八件事：
 *   1. 工作区文件清单与路径校验（1–20 份、20 MiB、非空、逐层拒绝符号链接、越界）；
 *   2. 开始前的规则包校验、模型门与单作业互斥（busy）；
 *   3. 一次性无工具内存宿主与引文核验发现（严重级别取规则定义、未知规则跳过）；
 *   4. 单份失败 / 超时 / 取消（取消后不再发起下一份）；
 *   5. 逐条采纳 / 忽略（仅作业非 running；索引校验）；
 *   6. 报告导出：默认 `审阅报告/`、只输出已采纳发现、重名追加编号不覆盖、排他写；
 *   7. 审计只记相对路径 / 文档数 / 采纳发现数 / 字节数，不记引文 / 评论 / 建议 / 正文；
 *   8. 作业上限 10 个与按工作区隔离状态。
 */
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
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, describe, expect, it } from "vitest";
import {
	REVIEW_MAX_FILE_BYTES,
	REVIEW_MAX_FILES,
	normalizeReviewRuleset,
} from "../../src/main/daemon/review-core.js";
import {
	REVIEW_FILE_EXTENSIONS,
	REVIEW_RUNNER_REASONS,
	createReviewRunner,
	formatReviewCounts,
	listReviewFiles,
	resolveReviewFiles,
} from "../../src/main/daemon/review-runner.js";

const ROOT = mkdtempSync(join(tmpdir(), "zw-review-runner-"));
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

const RULESET = normalizeReviewRuleset({
	name: "合同风险审阅",
	description: "检查合同主要风险",
	instruction: "只报告确实存在的问题",
	rules: [
		{ id: "payment_terms", title: "付款条款", severity: "high", instruction: "检查付款节点与账期" },
		{ id: "liability", title: "违约责任", severity: "medium", instruction: "检查违约责任是否对等" },
		{ id: "typo", title: "", severity: "low", instruction: "检查错别字与标点" },
	],
}).ruleset;

const SOURCE_A = "甲方应在验收后 30 日内支付全部货款。\n如逾期，乙方应承担相应责任。\n本协议自双方签字之日起生效。";
const SOURCE_B = "乙方应在收到发票后 15 日内付款。\n本协议一式两份。";

const OUTPUT_A = JSON.stringify({
	findings: [
		{
			rule_id: "payment_terms",
			quote: "甲方应在验收后 30 日内支付全部货款。",
			comment: "付款节点不完整",
			suggestion: "补充验收标准与逾期利息",
		},
		{ rule_id: "liability", quote: "原文没有这句", comment: "责任不对等", suggestion: "明确赔偿方式" },
		{ rule_id: "unknown_rule", quote: "x", comment: "跳过", suggestion: "跳过" },
	],
});

const OUTPUT_B = JSON.stringify({
	findings: [
		{
			rule_id: "typo",
			quote: "本协议一式两份。",
			comment: "标点误用",
			suggestion: "补全标点",
			severity: "high",
		},
	],
});

function makeHostFactory(behaviors = []) {
	const calls = [];
	let index = 0;
	const createHost = async (options) => {
		const behavior = typeof behaviors === "function" ? behaviors(options, index) : behaviors[index] ?? {};
		const record = { options, behavior, prompts: [], aborts: 0, disposes: 0, marked: false };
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
				releaseWait?.();
			},
			dispose() {
				record.disposes += 1;
			},
		};
		return host;
	};
	return { createHost, calls };
}

function makeRunner(hostFactory, overrides = {}) {
	const events = [];
	const audits = [];
	const errors = [];
	const catalogCalls = [];
	const runner = createReviewRunner({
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
	it("listReviewFiles 列出 pdf/docx/md/markdown/txt，跳过符号链接、.zerowork 与其它格式", () => {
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
		const listed = listReviewFiles(ws);
		expect(REVIEW_FILE_EXTENSIONS).toEqual([".pdf", ".docx", ".md", ".markdown", ".txt"]);
		expect(listed.files.map((file) => file.path.replace(/\\/g, "/")).sort()).toEqual(
			["a.pdf", "b.docx", "c.md", "d.txt", "nested/e.markdown"].sort(),
		);
		expect(listed.truncated).toBe(false);
		expect(listReviewFiles("")).toEqual({ files: [], truncated: false, skipped: 0 });
	});

	it("resolveReviewFiles：1–20 份、扩展名、重复、越界、缺失、空文件、纯空白、符号链接、超限", () => {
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
		truncateSync(big, REVIEW_MAX_FILE_BYTES + 1);

		expect(resolveReviewFiles({ workspaceDir: ws, paths: [] })).toMatchObject({
			ok: false,
			reason: "invalid-selection",
		});
		expect(resolveReviewFiles({ workspaceDir: "", paths: ["ok.md"] })).toMatchObject({
			ok: false,
			reason: "invalid-selection",
		});
		const many = Array.from({ length: REVIEW_MAX_FILES + 1 }, () => "ok.md");
		expect(resolveReviewFiles({ workspaceDir: ws, paths: many })).toMatchObject({ ok: false, reason: "too-many" });
		expect(resolveReviewFiles({ workspaceDir: ws, paths: ["note.json"] })).toMatchObject({
			ok: false,
			reason: "unsupported-ext",
		});
		expect(resolveReviewFiles({ workspaceDir: ws, paths: ["ok.md", "./ok.md"] })).toMatchObject({
			ok: false,
			reason: "duplicate",
		});
		expect(resolveReviewFiles({ workspaceDir: ws, paths: ["../outside.md"] })).toMatchObject({
			ok: false,
			reason: "outside-workspace",
		});
		expect(resolveReviewFiles({ workspaceDir: ws, paths: [outside] })).toMatchObject({
			ok: false,
			reason: "outside-workspace",
		});
		expect(resolveReviewFiles({ workspaceDir: ws, paths: ["missing.md"] })).toMatchObject({
			ok: false,
			reason: "missing",
		});
		expect(resolveReviewFiles({ workspaceDir: ws, paths: ["empty.md"] })).toMatchObject({
			ok: false,
			reason: "empty-file",
		});
		expect(resolveReviewFiles({ workspaceDir: ws, paths: ["blank.txt"] })).toMatchObject({
			ok: false,
			reason: "empty-file",
		});
		expect(resolveReviewFiles({ workspaceDir: ws, paths: ["link.md"] })).toMatchObject({ ok: false, reason: "symlink" });
		expect(resolveReviewFiles({ workspaceDir: ws, paths: ["linkdir/outside.md"] })).toMatchObject({
			ok: false,
			reason: "symlink",
		});
		expect(resolveReviewFiles({ workspaceDir: ws, paths: ["big.txt"] })).toMatchObject({
			ok: false,
			reason: "too-large",
		});
		const resolved = resolveReviewFiles({ workspaceDir: ws, paths: ["ok.md", "./doc.pdf"] });
		expect(resolved.ok).toBe(true);
		expect(resolved.files.map((file) => file.relPath)).toEqual(["ok.md", "doc.pdf"]);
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
			expect(REVIEW_RUNNER_REASONS).toContain(reason);
		}
	});
});

describe("开始前的校验与模型门", () => {
	it("非法规则包 / 非法路径 / 模型门都在创建作业前拒绝", async () => {
		const ws = makeWorkspace("gates", { "a.md": SOURCE_A });
		const hostFactory = makeHostFactory([]);
		const { runner, catalogCalls } = makeRunner(hostFactory);
		expect(await runner.start(null)).toMatchObject({ ok: false, reason: "invalid-selection" });
		expect(await runner.start({ workspaceDir: ws, paths: ["a.md"] })).toMatchObject({
			ok: false,
			reason: "invalid-ruleset",
		});
		expect(
			await runner.start({ workspaceDir: ws, paths: ["a.md"], ruleset: { name: "x", rules: [] } }),
		).toMatchObject({ ok: false, reason: "too-few-rules" });
		expect(await runner.start({ workspaceDir: ws, paths: [], ruleset: RULESET })).toMatchObject({
			ok: false,
			reason: "invalid-selection",
		});
		expect(await runner.start({ workspaceDir: ws, paths: ["../x.md"], ruleset: RULESET })).toMatchObject({
			ok: false,
			reason: "outside-workspace",
		});
		expect(catalogCalls).toHaveLength(0);

		const noModel = makeRunner(hostFactory, { getModelKey: () => undefined });
		expect(await noModel.runner.start({ workspaceDir: ws, paths: ["a.md"], ruleset: RULESET })).toMatchObject({
			ok: false,
			reason: "no-model",
		});
		expect(noModel.catalogCalls).toHaveLength(0);
		const catalogError = makeRunner(hostFactory, {
			getCatalog: async () => {
				throw new Error("目录坏了");
			},
		});
		expect(await catalogError.runner.start({ workspaceDir: ws, paths: ["a.md"], ruleset: RULESET })).toMatchObject({
			ok: false,
			reason: "catalog-error",
		});
		const unavailable = makeRunner(hostFactory, {
			getModelKey: () => "other-model",
			getCatalog: async () => ({ isUsable: () => false }),
		});
		expect(await unavailable.runner.start({ workspaceDir: ws, paths: ["a.md"], ruleset: RULESET })).toMatchObject({
			ok: false,
			reason: "model-unavailable",
		});
		for (const made of [noModel, catalogError, unavailable]) {
			expect(made.runner.getState().job).toBeNull();
			expect(made.runner.getState().jobs).toEqual([]);
		}
		expect(hostFactory.calls).toHaveLength(0);
	});

	it("补充说明与规则包说明合并，超长拒绝", async () => {
		const ws = makeWorkspace("instruction", { "a.md": SOURCE_A });
		const hostFactory = makeHostFactory([{ output: OUTPUT_A }]);
		const { runner } = makeRunner(hostFactory);
		const started = await runner.start({
			workspaceDir: ws,
			paths: ["a.md"],
			ruleset: RULESET,
			instruction: "额外补充：先看付款条款",
		});
		expect(started.ok).toBe(true);
		await waitForJob(runner, started.jobId);
		const prompt = hostFactory.calls[0].prompts[0];
		expect(prompt).toContain("只报告确实存在的问题");
		expect(prompt).toContain("额外补充：先看付款条款");
		const tooLong = await runner.start({
			workspaceDir: ws,
			paths: ["a.md"],
			ruleset: RULESET,
			instruction: "x".repeat(2001),
		});
		expect(tooLong).toMatchObject({ ok: false, reason: "invalid-ruleset" });
	});
});

describe("顺序执行、宿主契约、引文核验与失败隔离", () => {
	it("两份文档顺序审阅：一次性无工具内存宿主；发现规整与计数正确；公开状态脱敏", async () => {
		const ws = makeWorkspace("full", { "a.md": SOURCE_A, "b.md": SOURCE_B });
		const hostFactory = makeHostFactory([{ output: OUTPUT_A }, { output: OUTPUT_B }]);
		const { runner, events, errors } = makeRunner(hostFactory);
		const started = await runner.start({
			workspaceDir: ws,
			paths: ["a.md", "b.md"],
			ruleset: RULESET,
		});
		expect(started.ok).toBe(true);
		expect(started.jobId).toBe("review-1");
		expect(started.job).toMatchObject({ id: "review-1", status: "running", ruleset: { name: "合同风险审阅" } });
		expect(started.job.files.map((file) => file.status)).toEqual(["queued", "queued"]);
		expect(started.job.files[0]).toMatchObject({
			index: 0,
			relPath: "a.md",
			name: "a.md",
			ext: ".md",
			findings: [],
		});
		expect(JSON.stringify(started.job)).not.toContain(ws);
		expect(started.job.files[0]).not.toHaveProperty("absPath");

		const job = await waitForJob(runner, started.jobId);
		expect(job.status).toBe("done");
		expect(job.counts).toEqual({
			total: 2,
			queued: 0,
			running: 0,
			done: 2,
			failed: 0,
			cancelled: 0,
			findings: { total: 3, verified: 2, unverified: 1, accepted: 3, ignored: 0 },
		});
		expect(formatReviewCounts([])).toMatchObject({ total: 0, findings: { total: 0 } });
		const a = filesMap(job)["a.md"];
		expect(a.status).toBe("done");
		expect(a.findings).toEqual([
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
				quote: "原文没有这句",
				comment: "责任不对等",
				suggestion: "明确赔偿方式",
				status: "unverified",
				message: "引文未在原文中找到",
				included: true,
			},
		]);
		expect(a.counts).toEqual({ total: 2, verified: 1, unverified: 1, accepted: 2, ignored: 0 });
		const b = filesMap(job)["b.md"];
		expect(b.findings[0]).toMatchObject({
			ruleId: "typo",
			ruleTitle: "typo",
			severity: "low",
			status: "verified",
			included: true,
		});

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
			expect(call.disposes).toBe(1);
		}
		const promptA = hostFactory.calls[0].prompts[0];
		expect(promptA).toContain("只报告确实存在的问题");
		expect(promptA).toContain("- payment_terms（付款条款）[严重级别：高]：检查付款节点与账期");
		expect(promptA).toContain("名称：a.md");
		expect(promptA).toContain(SOURCE_A);
		expect(hostFactory.calls[1].prompts[0]).toContain(SOURCE_B);

		const fileEvents = events.filter((event) => event.type === "file");
		expect(fileEvents.some((event) => event.index === 0 && event.file.status === "done")).toBe(true);
		expect(events.filter((event) => event.type === "job").at(-1)).toMatchObject({
			jobId: "review-1",
			status: "done",
		});
		expect(JSON.stringify(events)).not.toContain(ws);
		expect(errors).toEqual([]);
	});

	it("单份失败不拖垮其它份（宿主报错 / 非法 JSON / 无返回）；pdf 提取失败只记该份", async () => {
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
			{ output: undefined },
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
			ruleset: RULESET,
		});
		expect(started.ok).toBe(true);
		const job = await waitForJob(runner, started.jobId);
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
		expect(files["good.docx"].findings).toHaveLength(2);
		expect(hostFactory.calls).toHaveLength(4);
		expect(hostFactory.calls[3].prompts[0]).toContain("页数：共 2 页");
		expect(job.counts).toMatchObject({ total: 5, done: 1, failed: 4 });
	});

	it("pdf 无文本层（文本为空）与文本文件截断标注", async () => {
		const ws = makeWorkspace("empty-pdf", { "scan.pdf": "%PDF-1.4", "long.md": "0123456789ABC" });
		const hostFactory = makeHostFactory([{ output: JSON.stringify({ findings: [] }) }]);
		const { runner } = makeRunner(hostFactory, {
			extractDocument: async () => ({ text: "   " }),
			maxChars: 8,
		});
		const pdfStarted = await runner.start({ workspaceDir: ws, paths: ["scan.pdf"], ruleset: RULESET });
		const pdfJob = await waitForJob(runner, pdfStarted.jobId);
		expect(pdfJob.files[0].status).toBe("failed");
		expect(pdfJob.files[0].error).toContain("扫描版 PDF");
		const started = await runner.start({ workspaceDir: ws, paths: ["long.md"], ruleset: RULESET });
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
		const started = await runner.start({ workspaceDir: ws, paths: ["slow.md", "fast.md"], ruleset: RULESET });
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
	it("运行中拒绝第二个 start / 改采纳状态 / 导出；取消后不再发起下一份请求", async () => {
		const ws = makeWorkspace("cancel", { "a.md": SOURCE_A, "b.md": SOURCE_B, "c.md": SOURCE_A });
		const hostFactory = makeHostFactory([{ waitForAbort: true }, { output: OUTPUT_B }]);
		const { runner } = makeRunner(hostFactory);
		const started = await runner.start({ workspaceDir: ws, paths: ["a.md", "b.md", "c.md"], ruleset: RULESET });
		expect(started.ok).toBe(true);
		const jobId = started.jobId;
		expect(await runner.start({ workspaceDir: ws, paths: ["c.md"], ruleset: RULESET })).toMatchObject({
			ok: false,
			reason: "busy",
		});
		expect(runner.setFindingIncluded({ jobId, fileIndex: 0, findingIndex: 0, included: false })).toMatchObject({
			ok: false,
			reason: "busy",
		});
		expect(runner.exportReport({ jobId })).toMatchObject({ ok: false, reason: "busy" });
		await waitFor(() => hostFactory.calls.length === 1 && hostFactory.calls[0].prompts.length === 1, "第一份开始");
		expect(runner.cancel(jobId)).toEqual({ ok: true });
		expect(runner.cancel(jobId)).toEqual({ ok: true });
		expect(runner.cancel("review-999")).toMatchObject({ ok: false, reason: "not-found" });
		const job = await waitForJob(runner, jobId);
		expect(job.status).toBe("cancelled");
		expect(job.files.map((file) => file.status)).toEqual(["cancelled", "cancelled", "cancelled"]);
		expect(hostFactory.calls).toHaveLength(1);
		expect(hostFactory.calls[0].aborts).toBe(1);
		expect(hostFactory.calls[0].disposes).toBe(1);
		expect(runner.getState().activeJobId).toBeUndefined();
		const next = await runner.start({ workspaceDir: ws, paths: ["b.md"], ruleset: RULESET });
		expect(next.ok).toBe(true);
		await waitForJob(runner, next.jobId);
	});

	it("已完成的行在取消后保留 done 并可改采纳状态 / 导出", async () => {
		const ws = makeWorkspace("cancel-partial", { "a.md": SOURCE_A, "b.md": SOURCE_B });
		const hostFactory = makeHostFactory([{ output: OUTPUT_A }, { waitForAbort: true }]);
		const { runner } = makeRunner(hostFactory);
		const started = await runner.start({ workspaceDir: ws, paths: ["a.md", "b.md"], ruleset: RULESET });
		await waitFor(() => hostFactory.calls.length === 2 && hostFactory.calls[1].prompts.length === 1, "第二份开始");
		expect(runner.cancel(started.jobId)).toEqual({ ok: true });
		const job = await waitForJob(runner, started.jobId);
		expect(job.status).toBe("cancelled");
		expect(filesMap(job)["a.md"].status).toBe("done");
		expect(filesMap(job)["b.md"].status).toBe("cancelled");
		const toggled = runner.setFindingIncluded({
			jobId: started.jobId,
			fileIndex: 0,
			findingIndex: 0,
			included: false,
		});
		expect(toggled.ok).toBe(true);
		expect(toggled.job.files[0].findings[0].included).toBe(false);
		const exported = runner.exportReport({ jobId: started.jobId });
		expect(exported.ok).toBe(true);
		expect(exported.documents).toBe(2);
		expect(exported.findings).toBe(1);
	});
});

describe("采纳 / 忽略与报告导出", () => {
	it("setFindingIncluded 校验：任务 / 文件 / 发现索引与非法入参", async () => {
		const ws = makeWorkspace("toggle", { "a.md": SOURCE_A });
		const hostFactory = makeHostFactory([{ output: OUTPUT_A }]);
		const { runner } = makeRunner(hostFactory);
		const started = await runner.start({ workspaceDir: ws, paths: ["a.md"], ruleset: RULESET });
		await waitForJob(runner, started.jobId);
		expect(runner.setFindingIncluded({ jobId: "review-404", fileIndex: 0, findingIndex: 0, included: false })).toMatchObject({
			ok: false,
			reason: "not-found",
		});
		expect(runner.setFindingIncluded({ jobId: started.jobId, fileIndex: 5, findingIndex: 0, included: false })).toMatchObject({
			ok: false,
			reason: "invalid-file",
		});
		expect(runner.setFindingIncluded({ jobId: started.jobId, fileIndex: 0, findingIndex: 9, included: false })).toMatchObject({
			ok: false,
			reason: "invalid-finding",
		});
		expect(runner.setFindingIncluded(null)).toMatchObject({ ok: false, reason: "invalid-finding" });
		const ignored = runner.setFindingIncluded({ jobId: started.jobId, fileIndex: 0, findingIndex: 0, included: false });
		expect(ignored.job.counts.findings).toMatchObject({ total: 2, accepted: 1, ignored: 1 });
		const accepted = runner.setFindingIncluded({ jobId: started.jobId, fileIndex: 0, findingIndex: 0, included: true });
		expect(accepted.job.counts.findings).toMatchObject({ accepted: 2, ignored: 0 });
	});

	it("导出报告：默认 审阅报告/、只输出已采纳发现与核对状态、重名（2）不覆盖、审计不记引文/正文", async () => {
		const ws = makeWorkspace("export", { "a.md": SOURCE_A, "b.md": SOURCE_B });
		const hostFactory = makeHostFactory([{ output: OUTPUT_A }, { output: OUTPUT_B }]);
		const { runner, audits } = makeRunner(hostFactory);
		const started = await runner.start({ workspaceDir: ws, paths: ["a.md", "b.md"], ruleset: RULESET });
		const jobId = started.jobId;
		await waitForJob(runner, jobId);
		runner.setFindingIncluded({ jobId, fileIndex: 0, findingIndex: 0, included: false });
		expect(runner.exportReport(null)).toMatchObject({ ok: false, reason: "invalid-export" });
		expect(runner.exportReport({ jobId: "review-404" })).toMatchObject({ ok: false, reason: "not-found" });

		const first = runner.exportReport({ jobId });
		expect(first).toMatchObject({
			ok: true,
			fileName: "审阅报告-合同风险审阅-20260105-0907.md",
			relPath: "审阅报告/审阅报告-合同风险审阅-20260105-0907.md",
			documents: 2,
			findings: 2,
		});
		const firstPath = join(ws, "审阅报告", first.fileName);
		expect(existsSync(firstPath)).toBe(true);
		const content = readFileSync(firstPath, "utf8");
		expect(first.bytes).toBe(Buffer.byteLength(content, "utf8"));
		expect(content).toContain("# 审阅报告 · 合同风险审阅");
		expect(content).toContain("## 1. a.md");
		expect(content).toContain("## 2. b.md");
		expect(content).toContain("- 发现：已采纳 2 条（已核对 1 · 待核对 1） · 已忽略 1 条");
		expect(content).toContain("### [中] 违约责任（liability）");
		expect(content).toContain("- 引文核对：待核对（引文未在原文中找到）");
		expect(content).toContain("**问题**：责任不对等");
		expect(content).toContain("**建议**：明确赔偿方式");
		expect(content).not.toContain("付款节点不完整");
		expect(content).not.toContain("补充验收标准与逾期利息");
		expect(content).toContain("### [低] typo（typo）");
		expect(content).toContain("> 本协议一式两份。");

		const second = runner.exportReport({ jobId });
		expect(second.ok).toBe(true);
		expect(second.fileName).toBe("审阅报告-合同风险审阅-20260105-0907（2）.md");
		expect(readFileSync(firstPath, "utf8")).toBe(content);

		const exportAudits = audits.filter((record) => record.detail.startsWith("审阅报告导出："));
		expect(exportAudits).toHaveLength(2);
		expect(exportAudits[0]).toMatchObject({ category: "file", outcome: "allowed" });
		expect(exportAudits[0].detail).toBe(
			`审阅报告导出：审阅报告/审阅报告-合同风险审阅-20260105-0907.md，2 份文档，2 条已采纳发现，${first.bytes} 字节`,
		);
		for (const secret of ["甲方应在验收后", "责任不对等", "明确赔偿方式", "付款节点不完整", "本协议一式两份"]) {
			expect(exportAudits[0].detail).not.toContain(secret);
		}
	});

	it("导出目录边界：越界 / 绝对路径 / 符号链接 / 非目录 / NUL 都拒绝且不写文件；自定义目录可用", async () => {
		const ws = makeWorkspace("export-boundary", { "a.md": SOURCE_A, "file.txt": "占位" });
		const outside = join(ROOT, "outside-report");
		mkdirSync(outside, { recursive: true });
		symlinkSync(outside, join(ws, "链接目录"));
		const hostFactory = makeHostFactory([{ output: OUTPUT_A }]);
		const { runner } = makeRunner(hostFactory);
		const started = await runner.start({ workspaceDir: ws, paths: ["a.md"], ruleset: RULESET });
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
			expect(runner.exportReport({ jobId, outputDir }), outputDir).toMatchObject({ ok: false, reason });
		}
		expect(existsSync(join(ws, "审阅报告"))).toBe(false);
		const custom = runner.exportReport({ jobId, outputDir: "自定义/报告" });
		expect(custom.ok).toBe(true);
		expect(custom.relPath).toBe("自定义/报告/审阅报告-合同风险审阅-20260105-0907.md");
		expect(existsSync(join(ws, "自定义", "报告", custom.fileName))).toBe(true);
	});
});

describe("作业上限与工作区隔离", () => {
	it("最多保留 10 个作业，超出淘汰最旧的非 running 作业", async () => {
		const ws = makeWorkspace("cap", { "a.md": SOURCE_A });
		const hostFactory = makeHostFactory(() => ({ output: OUTPUT_A }));
		const { runner } = makeRunner(hostFactory);
		for (let i = 1; i <= 11; i += 1) {
			const started = await runner.start({ workspaceDir: ws, paths: ["a.md"], ruleset: RULESET });
			expect(started.ok).toBe(true);
			expect(started.jobId).toBe(`review-${i}`);
			await waitForJob(runner, started.jobId);
		}
		const state = runner.getState();
		expect(state.jobs).toHaveLength(10);
		expect(state.jobs.map((item) => item.id)).not.toContain("review-1");
		expect(state.jobs.map((item) => item.id)).toContain("review-11");
		expect(runner.getState("review-1").job).toBeNull();
	});

	it("getState 按工作区隔离：指定 jobId 或列表都不泄漏别的工作区", async () => {
		const wsA = makeWorkspace("iso-a", { "a.md": SOURCE_A });
		const wsB = makeWorkspace("iso-b", { "a.md": SOURCE_B });
		const hostFactory = makeHostFactory(() => ({ output: OUTPUT_A }));
		const { runner } = makeRunner(hostFactory);
		const a = await runner.start({ workspaceDir: wsA, paths: ["a.md"], ruleset: RULESET });
		await waitForJob(runner, a.jobId);
		const b = await runner.start({ workspaceDir: wsB, paths: ["a.md"], ruleset: RULESET });
		await waitForJob(runner, b.jobId);
		const stateA = runner.getState(undefined, { workspaceDir: wsA });
		expect(stateA.job.id).toBe(a.jobId);
		expect(stateA.jobs.map((item) => item.id)).toEqual([a.jobId]);
		expect(runner.getState(b.jobId, { workspaceDir: wsA }).job).toBeNull();
		expect(runner.getState(b.jobId, { workspaceDir: wsB }).job.id).toBe(b.jobId);
		expect(runner.getState().jobs.map((item) => item.id)).toEqual([b.jobId, a.jobId]);
	});
});
