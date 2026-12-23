/**
 * 批量文档执行器（#736）单元测试。
 *
 * 不启动 Electron、不调用真实模型：假宿主 / 假提取 / 假转换器 / 假运行时 /
 * 假版本存储 + 临时工作区。重点钉住设计稿里最容易写错的几条：
 *
 *   1. 状态机与顺序：排队 → 生成中 → 完成/失败/取消；一次只有一份在跑；
 *   2. 取消后不再发起新的模型请求，已完成的文件仍可审阅 / 接受；
 *   3. 单文件失败 / 超时不拖垮其它文件；
 *   4. 文本接受写回顺序：哈希守卫 → 存旧版本 → 临时文件 + rename；
 *   5. 过期 / 缺失 / 符号链接不写盘；`recordVersion` 未记录也拒绝写；
 *   6. docx 接受不改原文件、重名编号、运行时未就绪明确失败、转换失败清理半成品；
 *   7. report 模式接受只改状态；导出汇总 Markdown 重名编号与审计不带正文。
 */
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { createBatchRunner } from "../../src/main/daemon/batch-docs-runner.js";

const FIXED_NOW = new Date(2023, 10, 14, 9, 30, 0).getTime();

let roots = [];

function tempDir(prefix = "zerowork-batch-runner-") {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of roots) rmSync(dir, { recursive: true, force: true });
	roots = [];
});

function writeText(dir, name, content) {
	const path = join(dir, name);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
	return path;
}

async function waitUntil(predicate, { timeout = 5000, interval = 5, desc = "条件" } = {}) {
	const deadline = Date.now() + timeout;
	for (;;) {
		const value = await predicate();
		if (value) return value;
		if (Date.now() > deadline) throw new Error(`等待超时：${desc}`);
		await delay(interval);
	}
}

function dryRun() {
	return { code: 0, stdout: "", stderr: "", timedOut: false, outputTruncated: false, error: null };
}

/**
 * 造一个执行器环境。
 *
 * `respond` 接收提示词，返回该文件的模型剧本：
 *   - `{ kind:"ok", text? }`     正常答完（可带 delta）
 *   - `{ kind:"error", error? }` 上游报错（空 assistant_done → run_error）
 *   - `{ kind:"throw", error? }` `prompt` 直接抛
 *   - `{ kind:"hang" }`          挂着直到被 abort
 *   - `{ kind:"silent" }`        什么都不发
 */
function buildEnv(options = {}) {
	const workspaceDir = options.workspaceDir ?? tempDir();
	const events = [];
	const audits = [];
	const log = [];
	const recorded = [];
	const converted = [];
	const state = {
		created: 0,
		alive: 0,
		maxAlive: 0,
		inPrompt: 0,
		maxInPrompt: 0,
		hostOptions: undefined,
		prompts: [],
		aborted: [],
	};
	const modelKey = Object.prototype.hasOwnProperty.call(options, "modelKey")
		? options.modelKey
		: "test/model";
	const respond =
		options.respond ??
		((prompt) => {
			const match = /^- 路径：(.+)$/m.exec(prompt);
			return { kind: "ok", text: `结果：${match ? match[1] : "文档"}` };
		});

	const defaultRecordVersion = (input) => {
		recorded.push(input);
		return { recorded: true, skipped: false, id: String(input.at), at: input.at, count: 1, dropped: 0 };
	};

	const runner = createBatchRunner({
		getModelKey: () => modelKey,
		getCatalog: async () => {
			if (options.catalogError !== undefined) throw new Error(options.catalogError);
			return { isUsable: (key) => !(options.unusable ?? []).includes(key) };
		},
		getThinkingLevel: () => undefined,
		resources: { modes: [] },
		isTempCwd: () => options.isTempCwd === true,
		timeoutMs: options.timeoutMs,
		now: () => FIXED_NOW,
		engineDir: "/fake/engine",
		homeDir: "/fake/home",
		platform: "linux",
		maxChars: options.maxChars,
		extractDocument:
			options.extractDocument ??
			(async () => ({ text: "默认提取正文", truncated: false })),
		ensureRuntime:
			options.ensureRuntime ??
			(async () => ({ status: "ready", python: "/fake/python" })),
		defaultRuntimeOptions:
			options.defaultRuntimeOptions ??
			((overrides) => ({ ...overrides, engineDir: overrides.engineDir ?? "/fake/engine" })),
		convertDocx:
			options.convertDocx ??
			(async (req) => {
				converted.push(req);
				writeFileSync(req.outputPath, "DOCX-BYTES");
			}),
		run: async () => dryRun(),
		recordVersion: options.recordVersion ?? defaultRecordVersion,
		audit: (record) => audits.push(record),
		pushEvent: (event) => events.push(event),
		reportError: (message) => log.push(message),
		createHost: async (hostOpts) => {
			state.created += 1;
			state.alive += 1;
			state.maxAlive = Math.max(state.maxAlive, state.alive);
			state.hostOptions = hostOpts;
			let aborted = false;
			let release;
			const host = {
				disposed: false,
				markCompareRun(key) {
					log.push(`mark ${key}`);
				},
				async prompt(promptText) {
					state.prompts.push(promptText);
					state.inPrompt += 1;
					state.maxInPrompt = Math.max(state.maxInPrompt, state.inPrompt);
					try {
						await Promise.resolve();
						const script =
							typeof respond === "function" ? await respond(promptText) : respond;
						if (script.kind === "throw") throw new Error(script.error ?? "宿主崩了");
						if (script.kind === "hang") {
							hostOpts.emit({
								type: "assistant_text_delta",
								messageId: "m",
								delta: script.delta ?? "片段",
							});
							await new Promise((resolve) => {
								release = resolve;
								if (aborted) resolve();
							});
						}
						if (aborted) {
							hostOpts.emit({
								type: "assistant_done",
								message: {
									id: "m",
									role: "assistant",
									text: script.partial ?? "部分结果",
									at: 0,
								},
							});
							hostOpts.emit({ type: "run_finished", runId: "r", outcome: "cancelled" });
							return;
						}
						if (script.kind === "error") {
							hostOpts.emit({
								type: "assistant_done",
								message: { id: "m", role: "assistant", text: "", at: 0 },
							});
							hostOpts.emit({
								type: "run_error",
								runId: "r",
								message: script.error ?? "上游 500",
							});
							return;
						}
						if (script.kind === "silent") return;
						if (typeof script.delta === "string") {
							hostOpts.emit({
								type: "assistant_text_delta",
								messageId: "m",
								delta: script.delta,
							});
						}
						hostOpts.emit({
							type: "assistant_done",
							message: { id: "m", role: "assistant", text: script.text ?? "", at: 0 },
						});
						hostOpts.emit({ type: "run_finished", runId: "r", outcome: "completed" });
					} finally {
						state.inPrompt -= 1;
					}
				},
				async abort() {
					aborted = true;
					state.aborted.push(state.prompts[state.prompts.length - 1]);
					release?.();
				},
				dispose() {
					if (host.disposed) return;
					host.disposed = true;
					state.alive -= 1;
				},
			};
			return host;
		},
	});

	return { runner, workspaceDir, events, audits, log, recorded, converted, state };
}

async function waitForJob(env, jobId, expectedStatus) {
	return waitUntil(
		() => {
			const job = env.runner.getState(jobId).job;
			if (job === null) return null;
			if (expectedStatus !== undefined) return job.status === expectedStatus ? job : null;
			return job.status !== "running" ? job : null;
		},
		{ desc: `作业 ${jobId} 到达 ${expectedStatus ?? "终态"}`, timeout: 8000 },
	);
}

async function startJob(env, paths, options = {}) {
	const started = await env.runner.start({
		workspaceDir: env.workspaceDir,
		paths,
		mode: options.mode ?? "rewrite",
		instruction: options.instruction ?? "请按统一风格改写",
	});
	expect(started.ok, JSON.stringify(started)).toBe(true);
	return started;
}

async function runToDone(env, paths, options = {}) {
	const started = await startJob(env, paths, options);
	const job = await waitForJob(env, started.jobId, "done");
	return { started, job };
}

/* ── ① 校验、模型门与 busy ───────────────────────────────────────── */

describe("start —— 校验与模型门", () => {
	it("请求校验失败原样返回，不建宿主", async () => {
		const env = buildEnv();
		writeText(env.workspaceDir, "a.md", "原文A");
		writeText(env.workspaceDir, "b.md", "原文B");

		const tooFew = await env.runner.start({
			workspaceDir: env.workspaceDir,
			paths: ["a.md"],
			mode: "rewrite",
			instruction: "改写",
		});
		expect(tooFew).toMatchObject({ ok: false, reason: "too-few" });

		const badMode = await env.runner.start({
			workspaceDir: env.workspaceDir,
			paths: ["a.md", "b.md"],
			mode: "explode",
			instruction: "改写",
		});
		expect(badMode).toMatchObject({ ok: false, reason: "invalid-mode" });

		const emptyInstruction = await env.runner.start({
			workspaceDir: env.workspaceDir,
			paths: ["a.md", "b.md"],
			mode: "rewrite",
			instruction: "   ",
		});
		expect(emptyInstruction).toMatchObject({ ok: false, reason: "empty-instruction" });

		const missing = await env.runner.start({
			workspaceDir: env.workspaceDir,
			paths: ["a.md", "missing.md"],
			mode: "rewrite",
			instruction: "改写",
		});
		expect(missing).toMatchObject({ ok: false, reason: "missing" });
		expect(missing.message).toContain("missing.md");

		expect(env.state.created).toBe(0);
		expect(env.events).toEqual([]);
	});

	it("没有模型 / 模型目录错误 / 模型不可用：明确拒绝且不建宿主", async () => {
		const noModel = buildEnv({ modelKey: undefined });
		writeText(noModel.workspaceDir, "a.md", "原文A");
		writeText(noModel.workspaceDir, "b.md", "原文B");
		const missing = await noModel.runner.start({
			workspaceDir: noModel.workspaceDir,
			paths: ["a.md", "b.md"],
			mode: "rewrite",
			instruction: "改写",
		});
		expect(missing).toMatchObject({ ok: false, reason: "no-model" });
		expect(noModel.state.created).toBe(0);

		const catalogBroken = buildEnv({ catalogError: "auth.json 损坏" });
		writeText(catalogBroken.workspaceDir, "a.md", "原文A");
		writeText(catalogBroken.workspaceDir, "b.md", "原文B");
		const catalogError = await catalogBroken.runner.start({
			workspaceDir: catalogBroken.workspaceDir,
			paths: ["a.md", "b.md"],
			mode: "rewrite",
			instruction: "改写",
		});
		expect(catalogError).toMatchObject({ ok: false, reason: "catalog-error" });
		expect(catalogError.message).toContain("auth.json 损坏");

		const unavailable = buildEnv({ unusable: ["test/model"] });
		writeText(unavailable.workspaceDir, "a.md", "原文A");
		writeText(unavailable.workspaceDir, "b.md", "原文B");
		const rejected = await unavailable.runner.start({
			workspaceDir: unavailable.workspaceDir,
			paths: ["a.md", "b.md"],
			mode: "rewrite",
			instruction: "改写",
		});
		expect(rejected).toMatchObject({ ok: false, reason: "model-unavailable" });
		expect(rejected.message).toContain("test/model");
		expect(unavailable.state.created).toBe(0);
	});

	it("同时只允许一个 running 作业：第二次 start 返回 busy", async () => {
		const env = buildEnv({
			respond: (prompt) => (/a\.md/.test(prompt) ? { kind: "hang" } : { kind: "ok", text: "好" }),
		});
		writeText(env.workspaceDir, "a.md", "原文A");
		writeText(env.workspaceDir, "b.md", "原文B");

		const first = await startJob(env, ["a.md", "b.md"]);
		await waitUntil(() => env.state.prompts.length >= 1, { desc: "第一份开始生成" });

		const second = await env.runner.start({
			workspaceDir: env.workspaceDir,
			paths: ["a.md", "b.md"],
			mode: "rewrite",
			instruction: "另一个批次",
		});
		expect(second).toMatchObject({ ok: false, reason: "busy" });
		expect(second.message).toContain("运行");
		expect(env.state.created).toBe(1);

		expect(env.runner.cancel(first.jobId)).toEqual({ ok: true });
		await waitForJob(env, first.jobId, "cancelled");
	});
});

/* ── ② 顺序执行、事件与公开状态脱敏 ──────────────────────────────── */

describe("后台执行 —— 状态、事件与脱敏", () => {
	it("逐份顺序执行，事件与结果齐全，公开载荷不含绝对路径与原文", async () => {
		const env = buildEnv();
		writeText(env.workspaceDir, "a.md", "原文唯一标记A");
		writeText(env.workspaceDir, "b.txt", "原文唯一标记B");
		writeText(env.workspaceDir, "sub/c.markdown", "原文唯一标记C");

		const started = await startJob(env, ["a.md", "b.txt", "sub/c.markdown"], {
			instruction: "请统一语气",
		});
		// 初始快照：全部排队，且不暴露绝对路径 / 原文
		expect(started.job.status).toBe("running");
		expect(started.job.files.map((file) => file.status)).toEqual([
			"queued",
			"queued",
			"queued",
		]);
		expect("workspaceDir" in started.job).toBe(false);
		for (const file of started.job.files) {
			expect("absPath" in file).toBe(false);
			expect("originalText" in file).toBe(false);
		}
		expect(JSON.stringify(started.job)).not.toContain(env.workspaceDir);

		const job = await waitForJob(env, started.jobId, "done");
		expect(job.status).toBe("done");
		expect(job.counts).toMatchObject({ total: 3, done: 3, failed: 0 });
		expect(job.files.map((file) => file.status)).toEqual(["done", "done", "done"]);
		expect(job.files[0].resultText).toBe("结果：a.md");
		expect(job.files[0].diff).toBeDefined();
		for (const file of job.files) {
			expect("absPath" in file).toBe(false);
			expect("originalText" in file).toBe(false);
		}

		// 宿主装配：无工具、无扩展、内存会话，并打上对比运行标记
		expect(env.state.hostOptions.toolsOverride).toEqual([]);
		expect(env.state.hostOptions.extensions).toEqual([]);
		expect(env.state.hostOptions.inMemorySession).toBe(true);
		expect(env.log).toContain("mark test/model");

		// 顺序执行：同时最多一份在跑，按选择顺序发请求
		expect(env.state.maxInPrompt).toBe(1);
		expect(env.state.created).toBe(3);
		expect(env.state.alive).toBe(0);
		expect(env.state.prompts[0]).toContain("- 路径：a.md");
		expect(env.state.prompts[1]).toContain("- 路径：b.txt");
		expect(env.state.prompts[2]).toContain("- 路径：sub/c.markdown");
		expect(env.state.prompts[0]).toContain("请统一语气");
		expect(env.state.prompts[0]).toContain("原文唯一标记A");

		// 事件：逐份 file 事件与 job 事件；最终 counts 为完成态
		const fileEvents = env.events.filter((event) => event.type === "file");
		expect(fileEvents.filter((event) => event.file.status === "done")).toHaveLength(3);
		const jobEvents = env.events.filter((event) => event.type === "job");
		expect(jobEvents.length).toBeGreaterThanOrEqual(2);
		expect(jobEvents[jobEvents.length - 1]).toMatchObject({
			type: "job",
			jobId: started.jobId,
			status: "done",
			counts: { total: 3, done: 3, failed: 0 },
		});
		for (const event of env.events) {
			if (event.file !== undefined) {
				expect("absPath" in event.file).toBe(false);
				expect("originalText" in event.file).toBe(false);
			}
			expect(JSON.stringify(event)).not.toContain(env.workspaceDir);
		}
	});

	it("单份提取 / 模型失败不影响其它文件，错误可读", async () => {
		const env = buildEnv({
			respond: (prompt) => {
				if (/c\.md/.test(prompt)) return { kind: "error", error: "上游返回 500" };
				if (/d\.txt/.test(prompt)) return { kind: "throw", error: "连接被重置" };
				if (/e\.md/.test(prompt)) return { kind: "silent" };
				return { kind: "ok", text: "完成" };
			},
			extractDocument: async (path) => {
				if (path.endsWith("b.docx")) throw new Error("文档解析失败（文件可能已损坏）");
				return { text: "docx 正文", truncated: false };
			},
		});
		writeText(env.workspaceDir, "a.md", "原文A");
		writeText(env.workspaceDir, "b.docx", "FAKE-DOCX");
		writeText(env.workspaceDir, "c.md", "原文C");
		writeText(env.workspaceDir, "d.txt", "原文D");
		writeText(env.workspaceDir, "e.md", "原文E");

		const { job } = await runToDone(env, ["a.md", "b.docx", "c.md", "d.txt", "e.md"]);
		expect(job.status).toBe("done");
		expect(job.files.map((file) => file.status)).toEqual([
			"done",
			"failed",
			"failed",
			"failed",
			"failed",
		]);
		expect(job.files[1].error).toContain("读取文档失败");
		expect(job.files[1].error).toContain("文档解析失败");
		expect(job.files[2].error).toBe("上游返回 500");
		expect(job.files[3].error).toBe("连接被重置");
		expect(job.files[4].error).toContain("没有返回任何内容");
		expect(job.counts).toMatchObject({ total: 5, done: 1, failed: 4 });
		expect(env.state.created).toBe(4);
		expect(env.state.alive).toBe(0);
	});

	it("原文超长时截断并标明，不把半份原文当完整文档", async () => {
		const env = buildEnv({ maxChars: 10 });
		writeText(env.workspaceDir, "a.md", "一二三四五六七八九十十一十二");
		writeText(env.workspaceDir, "b.md", "短原文");

		const { job } = await runToDone(env, ["a.md", "b.md"]);
		expect(job.files[0]).toMatchObject({ status: "done", truncated: true, truncatedReason: "text-limit" });
		expect(job.files[1].truncated).toBeUndefined();
		expect(env.state.prompts[0]).toContain("仅提供前 10 字");
		expect(env.state.prompts[0]).not.toContain("一二三四五六七八九十十一十二");
		expect("originalText" in job.files[0]).toBe(false);
	});

	it("docx 提取结果带 totalPages 与截断标记，并注入提示词", async () => {
		const env = buildEnv({
			respond: () => ({ kind: "ok", text: "<html><body><p>改写后</p></body></html>" }),
			extractDocument: async () => ({ text: "文档正文", truncated: true, totalPages: 3 }),
		});
		writeText(env.workspaceDir, "doc.docx", "ORIGINAL-DOCX");
		writeText(env.workspaceDir, "b.md", "原文B");

		const { job } = await runToDone(env, ["doc.docx", "b.md"]);
		expect(job.files[0]).toMatchObject({ status: "done", truncated: true, truncatedReason: "text-limit" });
		expect(env.state.prompts[0]).toContain("页数：共 3 页");
		expect(env.state.prompts[0]).toContain("仅提供前");
		expect(env.state.prompts[0]).toContain("<html><body>");
	});

	it("docx 改写输出不是 HTML 时明确失败", async () => {
		const env = buildEnv({ respond: () => ({ kind: "ok", text: "纯文本没有标签" }) });
		writeText(env.workspaceDir, "doc.docx", "ORIGINAL-DOCX");
		writeText(env.workspaceDir, "b.md", "原文B");

		const { job } = await runToDone(env, ["doc.docx", "b.md"]);
		expect(job.files[0].status).toBe("failed");
		expect(job.files[0].error).toContain("HTML");
		expect(job.files[1].status).toBe("done");
	});
});

/* ── ③ 取消与超时 ────────────────────────────────────────────────── */

describe("取消与超时", () => {
	it("取消会 abort 当前宿主、不再发起下一份请求，剩余标为已取消", async () => {
		const env = buildEnv({
			respond: (prompt) => (/a\.md/.test(prompt) ? { kind: "hang" } : { kind: "ok", text: "好" }),
		});
		writeText(env.workspaceDir, "a.md", "原文A");
		writeText(env.workspaceDir, "b.md", "原文B");
		writeText(env.workspaceDir, "c.md", "原文C");

		const started = await startJob(env, ["a.md", "b.md", "c.md"]);
		await waitUntil(() => env.state.prompts.length === 1, { desc: "第一份开始生成" });

		expect(env.runner.cancel(started.jobId)).toEqual({ ok: true });
		const job = await waitForJob(env, started.jobId, "cancelled");
		expect(job.status).toBe("cancelled");
		expect(job.files.map((file) => file.status)).toEqual(["cancelled", "cancelled", "cancelled"]);
		expect(env.state.prompts).toHaveLength(1);
		expect(env.state.aborted).toHaveLength(1);
		expect(env.state.alive).toBe(0);
		expect(env.state.created).toBe(1);
		const lastJobEvent = env.events.filter((event) => event.type === "job").at(-1);
		expect(lastJobEvent.status).toBe("cancelled");
	});

	it("已完成的文件在取消后仍可审阅 / 接受；未完成的不能接受", async () => {
		const env = buildEnv({
			respond: (prompt) => (/a\.md/.test(prompt) ? { kind: "ok", text: "改写A" } : { kind: "hang" }),
		});
		writeText(env.workspaceDir, "a.md", "原文A");
		writeText(env.workspaceDir, "b.md", "原文B");

		const started = await startJob(env, ["a.md", "b.md"]);
		await waitUntil(
			() => env.runner.getState(started.jobId).job?.files[0]?.status === "done" && env.state.prompts.length >= 2,
			{ desc: "第一份完成、第二份开始" },
		);
		env.runner.cancel(started.jobId);
		const job = await waitForJob(env, started.jobId, "cancelled");
		expect(job.files[0].status).toBe("done");
		expect(job.files[1].status).toBe("cancelled");

		const accepted = await env.runner.accept({ jobId: started.jobId, index: 0 });
		expect(accepted).toMatchObject({ ok: true, index: 0, acceptedPath: "a.md" });
		expect(readFileSync(join(env.workspaceDir, "a.md"), "utf8")).toBe("改写A");

		const refused = await env.runner.accept({ jobId: started.jobId, index: 1 });
		expect(refused).toMatchObject({ ok: false, index: 1, reason: "not-ready" });
	});

	it("取消不存在的作业 / 空编号返回 not-found；已完成作业返回 ok", async () => {
		const env = buildEnv();
		writeText(env.workspaceDir, "a.md", "原文A");
		writeText(env.workspaceDir, "b.md", "原文B");
		expect(env.runner.cancel("batch-unknown")).toMatchObject({ ok: false, reason: "not-found" });
		expect(env.runner.cancel("")).toMatchObject({ ok: false, reason: "not-found" });

		const started = await startJob(env, ["a.md", "b.md"]);
		await waitForJob(env, started.jobId, "done");
		expect(env.runner.cancel(started.jobId)).toEqual({ ok: true });
	});

	it("单文件超时记失败（不是取消），后续文件照常处理", async () => {
		const env = buildEnv({
			timeoutMs: 30,
			respond: (prompt) => (/a\.md/.test(prompt) ? { kind: "hang" } : { kind: "ok", text: "好" }),
		});
		writeText(env.workspaceDir, "a.md", "原文A");
		writeText(env.workspaceDir, "b.md", "原文B");

		const { job } = await runToDone(env, ["a.md", "b.md"]);
		expect(job.files[0].status).toBe("failed");
		expect(job.files[0].error).toContain("超时");
		expect(job.files[1].status).toBe("done");
		expect(env.state.aborted).toHaveLength(1);
		expect(env.state.alive).toBe(0);
	});
});

/* ── ④ 接受写回（.md / .txt）与拒绝 ─────────────────────────────── */

describe("accept / reject —— 文本写回", () => {
	it("先存旧版本、再原子写回；审计只记路径与字节数，不记正文", async () => {
		const diskAtRecord = [];
		const envRecorded = [];
		const env = buildEnv({
			respond: () => ({ kind: "ok", text: "新内容唯一标记NEW" }),
			recordVersion: (input) => {
				envRecorded.push(input);
				diskAtRecord.push(readFileSync(input.path, "utf8"));
				return { recorded: true, skipped: false, id: String(input.at), at: input.at, count: 1, dropped: 0 };
			},
		});
		writeText(env.workspaceDir, "a.md", "旧内容唯一标记OLD");
		writeText(env.workspaceDir, "b.txt", "原文B");

		const { started, job } = await runToDone(env, ["a.md", "b.txt"]);
		expect(job.files[0].status).toBe("done");
		expect("originalText" in job.files[0]).toBe(false);

		const result = await env.runner.accept({ jobId: started.jobId, index: 0 });
		expect(result).toEqual({ ok: true, index: 0, acceptedPath: "a.md" });

		// 记录旧版本时磁盘上还是旧内容（顺序先于写盘）
		expect(envRecorded).toHaveLength(1);
		expect(envRecorded[0].path).toBe(join(env.workspaceDir, "a.md"));
		expect(envRecorded[0].content).toBe("旧内容唯一标记OLD");
		expect(envRecorded[0].at).toBe(FIXED_NOW);
		expect(diskAtRecord[0]).toBe("旧内容唯一标记OLD");

		expect(readFileSync(join(env.workspaceDir, "a.md"), "utf8")).toBe("新内容唯一标记NEW");
		expect(readFileSync(join(env.workspaceDir, "b.txt"), "utf8")).toBe("原文B");

		expect(env.audits).toHaveLength(1);
		expect(env.audits[0].category).toBe("file");
		expect(env.audits[0].outcome).toBe("allowed");
		expect(env.audits[0].detail).toContain("a.md");
		expect(env.audits[0].detail).toContain(String(Buffer.byteLength("新内容唯一标记NEW", "utf8")));
		expect(env.audits[0].detail).not.toContain("新内容唯一标记NEW");
		expect(env.audits[0].detail).not.toContain("旧内容唯一标记OLD");

		const state = env.runner.getState(started.jobId).job;
		expect(state.files[0].status).toBe("accepted");
		expect(state.files[0].acceptedPath).toBe("a.md");
		expect(typeof state.files[0].acceptedAt).toBe("number");
		expect("originalText" in state.files[0]).toBe(false);

		// 重复接受：幂等成功，不再写版本 / 审计
		const again = await env.runner.accept({ jobId: started.jobId, index: 0 });
		expect(again).toEqual({ ok: true, index: 0, acceptedPath: "a.md" });
		expect(envRecorded).toHaveLength(1);
		expect(env.audits).toHaveLength(1);

		// 已接受不可撤回
		const rejectAccepted = env.runner.reject({ jobId: started.jobId, index: 0 });
		expect(rejectAccepted).toMatchObject({ ok: false, reason: "already-accepted" });
	});

	it("recordVersion 未记录（或抛错）时拒绝写回，原文件不动", async () => {
		const env = buildEnv({
			respond: () => ({ kind: "ok", text: "新内容" }),
			recordVersion: () => ({ recorded: false, skipped: true, reason: "too-large" }),
		});
		writeText(env.workspaceDir, "a.md", "旧内容A");
		writeText(env.workspaceDir, "b.md", "旧内容B");

		const { started } = await runToDone(env, ["a.md", "b.md"]);
		const refused = await env.runner.accept({ jobId: started.jobId, index: 0 });
		expect(refused).toMatchObject({ ok: false, index: 0, reason: "version-failed" });
		expect(refused.message).toContain("too-large");
		expect(refused.message).toContain("原文件未改动");
		expect(readFileSync(join(env.workspaceDir, "a.md"), "utf8")).toBe("旧内容A");
		expect(env.audits).toHaveLength(0);
		expect(env.runner.getState(started.jobId).job.files[0].status).toBe("done");

		const throwing = buildEnv({
			respond: () => ({ kind: "ok", text: "新内容" }),
			recordVersion: () => {
				throw new Error("磁盘写满");
			},
		});
		writeText(throwing.workspaceDir, "c.md", "旧内容C");
		writeText(throwing.workspaceDir, "d.md", "旧内容D");
		const rejected = await (async () => {
			const s = await startJob(throwing, ["c.md", "d.md"]);
			await waitForJob(throwing, s.jobId, "done");
			return throwing.runner.accept({ jobId: s.jobId, index: 0 });
		})();
		expect(rejected).toMatchObject({ ok: false, reason: "version-failed" });
		expect(rejected.message).toContain("磁盘写满");
		expect(readFileSync(join(throwing.workspaceDir, "c.md"), "utf8")).toBe("旧内容C");
		expect(throwing.audits).toHaveLength(0);
	});

	it("原文在运行后变化：接受被拒、标 stale、不写盘", async () => {
		const env = buildEnv({ respond: () => ({ kind: "ok", text: "模型改写" }) });
		writeText(env.workspaceDir, "a.md", "原始内容");
		writeText(env.workspaceDir, "b.md", "原文B");

		const { started } = await runToDone(env, ["a.md", "b.md"]);
		writeFileSync(join(env.workspaceDir, "a.md"), "用户后来的修改");

		const refused = await env.runner.accept({ jobId: started.jobId, index: 0 });
		expect(refused).toMatchObject({ ok: false, index: 0, reason: "stale" });
		expect(refused.message).toContain("已被修改");
		expect(readFileSync(join(env.workspaceDir, "a.md"), "utf8")).toBe("用户后来的修改");
		expect(env.recorded).toHaveLength(0);
		expect(env.audits).toHaveLength(0);

		const state = env.runner.getState(started.jobId).job;
		expect(state.files[0].status).toBe("stale");
		expect(state.files[0].staleReason).toContain("已被修改");

		// 再次接受仍被拒
		const again = await env.runner.accept({ jobId: started.jobId, index: 0 });
		expect(again).toMatchObject({ ok: false, reason: "stale" });

		// 过期文件可以拒绝
		const rejected = env.runner.reject({ jobId: started.jobId, index: 0 });
		expect(rejected).toEqual({ ok: true, index: 0 });
		expect(env.runner.getState(started.jobId).job.files[0].status).toBe("rejected");
	});

	it("文件已被删除：接受标 stale 并拒绝写回", async () => {
		const env = buildEnv({ respond: () => ({ kind: "ok", text: "模型改写" }) });
		writeText(env.workspaceDir, "a.md", "原始内容");
		writeText(env.workspaceDir, "b.md", "原文B");

		const { started } = await runToDone(env, ["a.md", "b.md"]);
		rmSync(join(env.workspaceDir, "a.md"));

		const refused = await env.runner.accept({ jobId: started.jobId, index: 0 });
		expect(refused).toMatchObject({ ok: false, index: 0, reason: "stale" });
		expect(refused.message).toContain("不在工作区");
		expect(env.runner.getState(started.jobId).job.files[0].status).toBe("stale");
		expect(env.audits).toHaveLength(0);
	});

	it("文件被换成符号链接时拒绝接受（工作区边界不被绕过）", async () => {
		const env = buildEnv({ respond: () => ({ kind: "ok", text: "模型改写" }) });
		writeText(env.workspaceDir, "a.md", "原始内容");
		writeText(env.workspaceDir, "b.md", "原文B");
		const outside = tempDir("zerowork-batch-outside-");
		const outsideTarget = join(outside, "secret.md");
		writeFileSync(outsideTarget, "外部文件内容");

		const { started } = await runToDone(env, ["a.md", "b.md"]);
		const target = join(env.workspaceDir, "a.md");
		rmSync(target);
		symlinkSync(outsideTarget, target);

		const refused = await env.runner.accept({ jobId: started.jobId, index: 0 });
		expect(refused).toMatchObject({ ok: false, reason: "symlink" });
		expect(readFileSync(outsideTarget, "utf8")).toBe("外部文件内容");
		expect(env.audits).toHaveLength(0);
	});

	it("reject 只改状态不碰磁盘；重复拒绝幂等", async () => {
		const env = buildEnv({ respond: () => ({ kind: "ok", text: "模型改写" }) });
		writeText(env.workspaceDir, "a.md", "原始内容");
		writeText(env.workspaceDir, "b.md", "原文B");

		const { started } = await runToDone(env, ["a.md", "b.md"]);
		const rejected = env.runner.reject({ jobId: started.jobId, index: 0 });
		expect(rejected).toEqual({ ok: true, index: 0 });
		expect(readFileSync(join(env.workspaceDir, "a.md"), "utf8")).toBe("原始内容");
		expect(env.audits).toHaveLength(0);
		expect(env.recorded).toHaveLength(0);
		const file = env.runner.getState(started.jobId).job.files[0];
		expect(file.status).toBe("rejected");
		expect(typeof file.rejectedAt).toBe("number");

		expect(env.runner.reject({ jobId: started.jobId, index: 0 })).toEqual({ ok: true, index: 0 });
		const acceptRejected = await env.runner.accept({ jobId: started.jobId, index: 0 });
		expect(acceptRejected).toMatchObject({ ok: false, reason: "already-rejected" });
	});

	it("全部接受：逐份执行，单份过期不影响其它份，也不回滚已接受的", async () => {
		const env = buildEnv({ respond: () => ({ kind: "ok", text: "模型改写" }) });
		writeText(env.workspaceDir, "a.md", "原文A");
		writeText(env.workspaceDir, "b.md", "原文B");
		writeText(env.workspaceDir, "c.md", "原文C");

		const { started } = await runToDone(env, ["a.md", "b.md", "c.md"]);
		writeFileSync(join(env.workspaceDir, "b.md"), "用户改动B");

		const result = await env.runner.accept({ jobId: started.jobId, all: true });
		expect(result.ok).toBe(true);
		expect(result.results).toHaveLength(3);
		expect(result.results.map((item) => item.ok)).toEqual([true, false, true]);
		expect(result.results[1]).toMatchObject({ index: 1, ok: false, reason: "stale" });
		expect(readFileSync(join(env.workspaceDir, "a.md"), "utf8")).toBe("模型改写");
		expect(readFileSync(join(env.workspaceDir, "b.md"), "utf8")).toBe("用户改动B");
		expect(readFileSync(join(env.workspaceDir, "c.md"), "utf8")).toBe("模型改写");
		expect(env.audits).toHaveLength(2);

		const job = env.runner.getState(started.jobId).job;
		expect(job.files.map((file) => file.status)).toEqual(["accepted", "stale", "accepted"]);

		// 全部拒绝：只处理未接受的文件；已接受的不参与
		const rejected = env.runner.reject({ jobId: started.jobId, all: true });
		expect(rejected.ok).toBe(true);
		expect(rejected.results.map((item) => item.index)).toEqual([1]);
		expect(env.runner.getState(started.jobId).job.files.map((file) => file.status)).toEqual([
			"accepted",
			"rejected",
			"accepted",
		]);
	});

	it("accept / reject 的 jobId 或 index 不存在时返回可读失败", async () => {
		const env = buildEnv({ respond: () => ({ kind: "ok", text: "好" }) });
		writeText(env.workspaceDir, "a.md", "原文A");
		writeText(env.workspaceDir, "b.md", "原文B");

		expect(await env.runner.accept({ jobId: "batch-nope", index: 0 })).toMatchObject({
			ok: false,
			reason: "not-found",
		});
		expect(env.runner.reject({ jobId: "batch-nope", all: true })).toMatchObject({
			ok: false,
			reason: "not-found",
		});

		const { started } = await runToDone(env, ["a.md", "b.md"]);
		expect(await env.runner.accept({ jobId: started.jobId, index: 9 })).toMatchObject({
			ok: false,
			reason: "not-found",
		});
		expect(env.runner.reject({ jobId: started.jobId })).toMatchObject({
			ok: false,
			reason: "not-found",
		});
	});
});

/* ── ⑤ docx 接受：新文件、重名、运行时与清理 ─────────────────────── */

describe("accept —— .docx 生成新文件", () => {
	it("生成 <名>（改写）.docx，原文件不动；审计只记文件名与字节数", async () => {
		const env = buildEnv({
			respond: () => ({ kind: "ok", text: "<html><body><p>改写后内容唯一标记</p></body></html>" }),
			extractDocument: async () => ({ text: "原文档正文", truncated: false }),
		});
		const originalBytes = "ORIGINAL-DOCX-BYTES-123";
		writeText(env.workspaceDir, "doc.docx", originalBytes);
		writeText(env.workspaceDir, "b.md", "原文B");

		const { started } = await runToDone(env, ["doc.docx", "b.md"]);
		const result = await env.runner.accept({ jobId: started.jobId, index: 0 });
		expect(result).toEqual({ ok: true, index: 0, acceptedPath: "doc（改写）.docx" });

		expect(readFileSync(join(env.workspaceDir, "doc.docx"), "utf8")).toBe(originalBytes);
		const newPath = join(env.workspaceDir, "doc（改写）.docx");
		expect(existsSync(newPath)).toBe(true);
		expect(readFileSync(newPath, "utf8")).toBe("DOCX-BYTES");

		// 转换入参：python / engineDir / 临时 HTML / A4
		expect(env.converted).toHaveLength(1);
		expect(env.converted[0]).toMatchObject({
			python: "/fake/python",
			engineDir: "/fake/engine",
			outputPath: newPath,
			options: { pageSize: "A4" },
		});
		expect(basename(env.converted[0].inputPath)).toMatch(/^\.batch-[0-9a-f]+\.html$/);
		// 临时 HTML 已清理
		expect(readdirSync(env.workspaceDir).some((name) => name.startsWith(".batch-"))).toBe(false);

		expect(env.recorded).toHaveLength(0);
		expect(env.audits).toHaveLength(1);
		expect(env.audits[0].category).toBe("file");
		expect(env.audits[0].outcome).toBe("allowed");
		expect(env.audits[0].detail).toContain("doc.docx → doc（改写）.docx");
		expect(env.audits[0].detail).toContain(String(Buffer.byteLength("DOCX-BYTES", "utf8")));
		expect(env.audits[0].detail).not.toContain("改写后内容唯一标记");

		const file = env.runner.getState(started.jobId).job.files[0];
		expect(file.status).toBe("accepted");
		expect(file.acceptedPath).toBe("doc（改写）.docx");
	});

	it("目标名已存在时追加编号，不覆盖已有文件", async () => {
		const env = buildEnv({
			respond: () => ({ kind: "ok", text: "<html><body><p>改写</p></body></html>" }),
			extractDocument: async () => ({ text: "原文档正文", truncated: false }),
		});
		writeText(env.workspaceDir, "doc.docx", "ORIGINAL");
		writeText(env.workspaceDir, "doc（改写）.docx", "EXISTING");
		writeText(env.workspaceDir, "b.md", "原文B");

		const { started } = await runToDone(env, ["doc.docx", "b.md"]);
		const result = await env.runner.accept({ jobId: started.jobId, index: 0 });
		expect(result).toEqual({ ok: true, index: 0, acceptedPath: "doc（改写）（2）.docx" });
		expect(readFileSync(join(env.workspaceDir, "doc（改写）.docx"), "utf8")).toBe("EXISTING");
		expect(existsSync(join(env.workspaceDir, "doc（改写）（2）.docx"))).toBe(true);
		expect(readFileSync(join(env.workspaceDir, "doc.docx"), "utf8")).toBe("ORIGINAL");
	});

	it("内置 Python 运行时未就绪：明确失败、不改原文件、不留任何新文件", async () => {
		const env = buildEnv({
			respond: () => ({ kind: "ok", text: "<html><body><p>改写</p></body></html>" }),
			extractDocument: async () => ({ text: "原文档正文", truncated: false }),
			ensureRuntime: async () => ({ status: "failed", phase: "not-installed", error: "未安装" }),
		});
		writeText(env.workspaceDir, "doc.docx", "ORIGINAL");
		writeText(env.workspaceDir, "b.md", "原文B");
		const before = readdirSync(env.workspaceDir).sort();

		const { started } = await runToDone(env, ["doc.docx", "b.md"]);
		const refused = await env.runner.accept({ jobId: started.jobId, index: 0 });
		expect(refused).toMatchObject({ ok: false, index: 0, reason: "runtime-not-ready" });
		expect(refused.message).toContain("not-installed");
		expect(refused.message).toContain("内置运行时");
		expect(readdirSync(env.workspaceDir).sort()).toEqual(before);
		expect(env.converted).toHaveLength(0);
		expect(env.audits).toHaveLength(0);
		expect(env.runner.getState(started.jobId).job.files[0].status).toBe("done");
	});

	it("转换失败（含半成品）时清理临时文件与输出，原文件不动", async () => {
		const env = buildEnv({
			respond: () => ({ kind: "ok", text: "<html><body><p>改写</p></body></html>" }),
			extractDocument: async () => ({ text: "原文档正文", truncated: false }),
			convertDocx: async (req) => {
				writeFileSync(req.outputPath, "PARTIAL");
				throw new Error("引擎崩了");
			},
		});
		writeText(env.workspaceDir, "doc.docx", "ORIGINAL");
		writeText(env.workspaceDir, "b.md", "原文B");
		const before = readdirSync(env.workspaceDir).sort();

		const { started } = await runToDone(env, ["doc.docx", "b.md"]);
		const refused = await env.runner.accept({ jobId: started.jobId, index: 0 });
		expect(refused).toMatchObject({ ok: false, index: 0, reason: "convert-failed" });
		expect(refused.message).toContain("引擎崩了");
		expect(refused.message).toContain("原文件未改动");
		expect(readdirSync(env.workspaceDir).sort()).toEqual(before);
		expect(readFileSync(join(env.workspaceDir, "doc.docx"), "utf8")).toBe("ORIGINAL");
		expect(env.audits).toHaveLength(0);
	});

	it("转换器报告成功但没有产出 / 产出为空：明确失败并清理", async () => {
		const noOutput = buildEnv({
			respond: () => ({ kind: "ok", text: "<html><body><p>改写</p></body></html>" }),
			extractDocument: async () => ({ text: "原文档正文", truncated: false }),
			convertDocx: async () => {},
		});
		writeText(noOutput.workspaceDir, "doc.docx", "ORIGINAL");
		writeText(noOutput.workspaceDir, "b.md", "原文B");
		const before = readdirSync(noOutput.workspaceDir).sort();

		const startedA = await startJob(noOutput, ["doc.docx", "b.md"]);
		await waitForJob(noOutput, startedA.jobId, "done");
		const refusedA = await noOutput.runner.accept({ jobId: startedA.jobId, index: 0 });
		expect(refusedA).toMatchObject({ ok: false, reason: "convert-failed" });
		expect(refusedA.message).toContain("没有产出目标文件");
		expect(readdirSync(noOutput.workspaceDir).sort()).toEqual(before);

		const emptyOutput = buildEnv({
			respond: () => ({ kind: "ok", text: "<html><body><p>改写</p></body></html>" }),
			extractDocument: async () => ({ text: "原文档正文", truncated: false }),
			convertDocx: async (req) => {
				writeFileSync(req.outputPath, "");
			},
		});
		writeText(emptyOutput.workspaceDir, "doc.docx", "ORIGINAL");
		writeText(emptyOutput.workspaceDir, "b.md", "原文B");
		const beforeB = readdirSync(emptyOutput.workspaceDir).sort();

		const startedB = await startJob(emptyOutput, ["doc.docx", "b.md"]);
		await waitForJob(emptyOutput, startedB.jobId, "done");
		const refusedB = await emptyOutput.runner.accept({ jobId: startedB.jobId, index: 0 });
		expect(refusedB).toMatchObject({ ok: false, reason: "convert-failed" });
		expect(refusedB.message).toContain("为空");
		expect(readdirSync(emptyOutput.workspaceDir).sort()).toEqual(beforeB);
	});

	it("docx 原文在运行后变化：接受前哈希守卫拒绝写回", async () => {
		const env = buildEnv({
			respond: () => ({ kind: "ok", text: "<html><body><p>改写</p></body></html>" }),
			extractDocument: async () => ({ text: "原文档正文", truncated: false }),
		});
		writeText(env.workspaceDir, "doc.docx", "ORIGINAL");
		writeText(env.workspaceDir, "b.md", "原文B");

		const { started } = await runToDone(env, ["doc.docx", "b.md"]);
		writeFileSync(join(env.workspaceDir, "doc.docx"), "CHANGED");
		const refused = await env.runner.accept({ jobId: started.jobId, index: 0 });
		expect(refused).toMatchObject({ ok: false, reason: "stale" });
		expect(env.converted).toHaveLength(0);
		expect(readFileSync(join(env.workspaceDir, "doc.docx"), "utf8")).toBe("CHANGED");
		expect(existsSync(join(env.workspaceDir, "doc（改写）.docx"))).toBe(false);
	});
});

/* ── ⑥ report 模式与汇总导出 ─────────────────────────────────────── */

describe("report 模式与 exportReport", () => {
	it("report 模式接受 / 拒绝只改状态，不写盘也不记审计", async () => {
		const env = buildEnv({
			respond: (prompt) => {
				const match = /^- 路径：(.+)$/m.exec(prompt);
				return { kind: "ok", text: `审阅意见：${match ? match[1] : "文档"}` };
			},
		});
		writeText(env.workspaceDir, "a.md", "原文A");
		writeText(env.workspaceDir, "b.md", "原文B");

		const { started, job } = await runToDone(env, ["a.md", "b.md"], { mode: "report" });
		expect(job.files[0].resultText).toBe("审阅意见：a.md");
		expect(job.files[0].diff).toBeDefined();

		const accepted = await env.runner.accept({ jobId: started.jobId, index: 0 });
		expect(accepted).toEqual({ ok: true, index: 0 });
		expect(readFileSync(join(env.workspaceDir, "a.md"), "utf8")).toBe("原文A");
		expect(env.recorded).toHaveLength(0);
		expect(env.audits).toHaveLength(0);
		expect(env.runner.getState(started.jobId).job.files[0].status).toBe("accepted");

		const rejected = env.runner.reject({ jobId: started.jobId, index: 1 });
		expect(rejected).toEqual({ ok: true, index: 1 });
		expect(readFileSync(join(env.workspaceDir, "b.md"), "utf8")).toBe("原文B");
		expect(env.runner.getState(started.jobId).job.files[1].status).toBe("rejected");
	});

	it("导出汇总 Markdown 到工作区，重名追加编号，审计不含正文", async () => {
		const env = buildEnv({
			respond: (prompt) => {
				const match = /^- 路径：(.+)$/m.exec(prompt);
				return { kind: "ok", text: `审阅结果正文唯一标记-${match ? match[1] : ""}` };
			},
		});
		writeText(env.workspaceDir, "a.md", "原文A");
		writeText(env.workspaceDir, "b.md", "原文B");
		const instruction = "请列出每份文档的风险点";

		const { started } = await runToDone(env, ["a.md", "b.md"], {
			mode: "report",
			instruction,
		});

		const first = env.runner.exportReport({ jobId: started.jobId });
		expect(first.ok).toBe(true);
		expect(first.fileName).toBe("批量审阅-20231114-0930.md");
		expect(first.path).toBe("批量审阅-20231114-0930.md");
		const content = readFileSync(join(env.workspaceDir, first.fileName), "utf8");
		expect(first.bytes).toBe(Buffer.byteLength(content, "utf8"));
		expect(content).toContain("# 批量审阅报告");
		expect(content).toContain(instruction);
		expect(content).toContain("审阅结果正文唯一标记-a.md");
		expect(content).toContain("审阅结果正文唯一标记-b.md");
		expect(content).toContain("a.md");

		expect(env.audits).toHaveLength(1);
		expect(env.audits[0].category).toBe("file");
		expect(env.audits[0].outcome).toBe("allowed");
		expect(env.audits[0].detail).toContain(first.fileName);
		expect(env.audits[0].detail).toContain(String(first.bytes));
		expect(env.audits[0].detail).not.toContain("审阅结果正文唯一标记");
		expect(env.audits[0].detail).not.toContain(instruction);

		// 原文件不被写回
		expect(readFileSync(join(env.workspaceDir, "a.md"), "utf8")).toBe("原文A");
		expect(readFileSync(join(env.workspaceDir, "b.md"), "utf8")).toBe("原文B");

		// 同时间戳再次导出：追加编号，不覆盖
		const second = env.runner.exportReport({ jobId: started.jobId });
		expect(second.ok).toBe(true);
		expect(second.fileName).toBe("批量审阅-20231114-0930（2）.md");
		expect(second.path).toBe("批量审阅-20231114-0930（2）.md");
		expect(existsSync(join(env.workspaceDir, second.fileName))).toBe(true);
		expect(env.audits).toHaveLength(2);
	});

	it("仅 report 模式可导出；无结果 / 未知作业给出可读拒绝", async () => {
		const env = buildEnv({
			respond: (prompt) => {
				if (/b\.md/.test(prompt)) return { kind: "error", error: "上游 500" };
				return { kind: "ok", text: "有结果" };
			},
		});
		writeText(env.workspaceDir, "a.md", "原文A");
		writeText(env.workspaceDir, "b.md", "原文B");

		const rewrite = await runToDone(env, ["a.md", "b.md"], { mode: "rewrite" });
		expect(env.runner.exportReport({ jobId: rewrite.started.jobId })).toMatchObject({
			ok: false,
			reason: "invalid-mode",
		});

		const report = await runToDone(env, ["a.md", "b.md"], { mode: "report" });
		expect(report.job.files.map((file) => file.status)).toEqual(["done", "failed"]);
		const exported = env.runner.exportReport({ jobId: report.started.jobId });
		expect(exported.ok).toBe(true);

		expect(env.runner.exportReport({ jobId: "batch-nope" })).toMatchObject({
			ok: false,
			reason: "not-found",
		});

		// 全部失败 = 没有任何 resultText：拒绝导出空壳
		const emptyEnv = buildEnv({ respond: () => ({ kind: "error", error: "全部失败" }) });
		writeText(emptyEnv.workspaceDir, "x.md", "原文X");
		writeText(emptyEnv.workspaceDir, "y.md", "原文Y");
		const emptyRun = await runToDone(emptyEnv, ["x.md", "y.md"], { mode: "report" });
		const emptyExport = emptyEnv.runner.exportReport({ jobId: emptyRun.started.jobId });
		expect(emptyExport).toMatchObject({ ok: false, reason: "empty-report" });
	});
});

/* ── ⑦ 作业表与状态查询 ─────────────────────────────────────────── */

describe("getState 与作业上限", () => {
	it("无作业 / 未知 jobId 返回 null，作业摘要齐全", async () => {
		const env = buildEnv({ respond: () => ({ kind: "ok", text: "好" }) });
		const initial = env.runner.getState();
		expect(initial).toEqual({ ok: true, job: null, jobs: [] });
		expect(env.runner.getState("batch-nope").job).toBeNull();

		writeText(env.workspaceDir, "a.md", "原文A");
		writeText(env.workspaceDir, "b.md", "原文B");
		const { started } = await runToDone(env, ["a.md", "b.md"]);
		const state = env.runner.getState();
		expect(state.job.id).toBe(started.jobId);
		expect(state.jobs).toHaveLength(1);
		expect(state.jobs[0]).toMatchObject({
			id: started.jobId,
			status: "done",
			mode: "rewrite",
			total: 2,
		});
		expect(state.activeJobId).toBeUndefined();
		expect(env.runner.getState(started.jobId).job.id).toBe(started.jobId);
	});

	it("已完成作业最多保留 10 个，超出淘汰最旧的", async () => {
		const env = buildEnv({ respond: () => ({ kind: "ok", text: "好" }) });
		writeText(env.workspaceDir, "a.md", "原文A");
		writeText(env.workspaceDir, "b.md", "原文B");

		const ids = [];
		for (let index = 0; index < 11; index += 1) {
			const { started } = await runToDone(env, ["a.md", "b.md"]);
			ids.push(started.jobId);
		}
		const state = env.runner.getState();
		expect(state.jobs).toHaveLength(10);
		expect(state.jobs.map((item) => item.id)).not.toContain(ids[0]);
		expect(state.jobs.map((item) => item.id)).toContain(ids[10]);
		expect(env.runner.getState(ids[0]).job).toBeNull();
		expect(env.runner.getState(ids[10]).job.id).toBe(ids[10]);
	});
});
