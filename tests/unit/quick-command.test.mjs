/**
 * 速令（#707）：提示词、文件名、保存与一次性调用的单元测试。
 *
 * 不启动 Electron、不调用真实模型：纯逻辑直接 import；编排用假 `createHost`
 * （与 compare-runner.test.mjs 同一套写法）覆盖流式拼接、终态、取消、超时、
 * 模型不可用与宿主释放。
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	QUICK_ACTIONS,
	QUICK_INPUT_MAX_CHARS,
	QUICK_MAX_ACTIVE_RUNS,
	QUICK_NOTE_DIR,
	QUICK_OUTPUT_MAX_CHARS,
	buildQuickPrompt,
	createQuickRunner,
	deriveQuickNoteName,
	renderQuickNote,
	saveQuickNote,
} from "../../src/main/daemon/quick-command.js";

/* ── ① 纯逻辑：提示词 ─────────────────────────────────────────────── */

describe("buildQuickPrompt —— 提示词构造", () => {
	it("四个动作都有清晰模板；custom 使用指令，其余动作忽略指令", () => {
		const text = "这是一段待处理的原文";
		const expectations = [
			["summarize", "总结"],
			["translate", "翻译"],
			["rewrite", "改写"],
		];
		for (const [action, keyword] of expectations) {
			const built = buildQuickPrompt({ action, text, instruction: "不应出现的指令" });
			expect(built.ok, action).toBe(true);
			expect(built.prompt).toContain(text);
			expect(built.prompt).toContain(keyword);
			expect(built.prompt).not.toContain("不应出现的指令");
		}
		const custom = buildQuickPrompt({ action: "custom", text, instruction: "改成三条要点" });
		expect(custom.ok).toBe(true);
		expect(custom.prompt).toContain("改成三条要点");
		expect(custom.prompt).toContain(text);
		expect(QUICK_ACTIONS).toEqual(["summarize", "translate", "rewrite", "custom", "playbook"]);
	});

	it("playbook 内部动作使用组装后的提示词拼「待处理文本」，缺提示词则拒绝", () => {
		const text = "待处理的剪贴板文本";
		const prompt = "# 剧本：要点速记\n\n整理成三条要点";
		const built = buildQuickPrompt({ action: "playbook", text, instruction: prompt });
		expect(built.ok).toBe(true);
		expect(built.prompt).toBe(`${prompt}\n\n待处理文本：\n${text}`);

		const missing = buildQuickPrompt({ action: "playbook", text, instruction: "  " });
		expect(missing).toMatchObject({ ok: false, reason: "missing-instruction" });
		expect(missing.message).toContain("剧本");
	});

	it("空文本 / 超长 / custom 缺指令 / 未知动作都明确拒绝（回返回值，不抛）", () => {
		const empty = buildQuickPrompt({ action: "summarize", text: "   \n\t " });
		expect(empty).toMatchObject({ ok: false, reason: "empty-text" });
		expect(empty.message).toContain("输入");

		const over = buildQuickPrompt({
			action: "summarize",
			text: "字".repeat(QUICK_INPUT_MAX_CHARS + 1),
		});
		expect(over).toMatchObject({ ok: false, reason: "too-long" });
		expect(over.message).toContain(String(QUICK_INPUT_MAX_CHARS + 1));
		expect(over.message).toContain(String(QUICK_INPUT_MAX_CHARS));

		const atLimit = buildQuickPrompt({
			action: "summarize",
			text: "字".repeat(QUICK_INPUT_MAX_CHARS),
		});
		expect(atLimit.ok).toBe(true);

		const missingInstruction = buildQuickPrompt({ action: "custom", text: "原文", instruction: "  " });
		expect(missingInstruction).toMatchObject({ ok: false, reason: "missing-instruction" });
		expect(missingInstruction.message).toContain("指令");

		const invalidAction = buildQuickPrompt({ action: "explode", text: "原文" });
		expect(invalidAction).toMatchObject({ ok: false, reason: "invalid-action" });
	});
});

/* ── ② 纯逻辑：文件名与正文 ───────────────────────────────────────── */

describe("deriveQuickNoteName —— 速记文件名", () => {
	const now = new Date(2026, 11, 19, 9, 5);

	it("格式为 `YYYY-MM-DD HHmm <动作标签>-<首行>`", () => {
		expect(deriveQuickNoteName({ action: "summarize", text: "第一行标题\n第二行正文", now })).toBe(
			"2026-12-19 0905 总结-第一行标题",
		);
		expect(deriveQuickNoteName({ action: "translate", text: "hello world", now })).toBe(
			"2026-12-19 0905 翻译-hello world",
		);
		expect(deriveQuickNoteName({ action: "rewrite", text: "改写我", now })).toBe(
			"2026-12-19 0905 改写-改写我",
		);
		expect(deriveQuickNoteName({ action: "custom", text: "自定义", now })).toBe(
			"2026-12-19 0905 自定义-自定义",
		);
		expect(deriveQuickNoteName({ action: "playbook", text: "要点速记", now })).toBe(
			"2026-12-19 0905 剧本-要点速记",
		);
	});

	it("非法文件名字符替换为空格并折叠空白", () => {
		expect(
			deriveQuickNoteName({
				action: "translate",
				text: '  a/b:c*d?e"f<g>h|i\tj  ',
				now,
			}),
		).toBe("2026-12-19 0905 翻译-a b c d e f g h i j");
	});

	it("首行超过 24 字截断，首行为空时取下一个非空行", () => {
		expect(deriveQuickNoteName({ action: "summarize", text: "一".repeat(30), now })).toBe(
			`2026-12-19 0905 总结-${"一".repeat(24)}`,
		);
		expect(deriveQuickNoteName({ action: "summarize", text: "\n\n  \n实际首行\n第二行", now })).toBe(
			"2026-12-19 0905 总结-实际首行",
		);
	});

	it("清洗后为空时回落到「未命名」", () => {
		expect(deriveQuickNoteName({ action: "summarize", text: "///\n???", now })).toBe(
			"2026-12-19 0905 总结-未命名",
		);
		expect(deriveQuickNoteName({ action: "summarize", text: "", now })).toBe(
			"2026-12-19 0905 总结-未命名",
		);
	});
});

describe("renderQuickNote —— Markdown 正文", () => {
	const at = new Date(2026, 11, 19, 9, 5);

	it("包含动作、时间、模型、原文与结果", () => {
		const content = renderQuickNote({
			action: "summarize",
			text: "原文正文",
			result: "结果正文",
			at,
			modelKey: "openai/gpt-4o",
		});
		expect(content).toContain("# 速记 · 总结");
		expect(content).toContain("- 动作：总结");
		expect(content).toContain("- 时间：2026-12-19 09:05");
		expect(content).toContain("- 模型：openai/gpt-4o");
		expect(content).toContain("## 原文\n\n原文正文");
		expect(content).toContain("## 结果\n\n结果正文");
	});

	it("没有模型时省略模型行", () => {
		const content = renderQuickNote({ action: "translate", text: "x", result: "y", at });
		expect(content).toContain("- 动作：翻译");
		expect(content).not.toContain("- 模型：");
	});
});

/* ── ③ 保存速记 ───────────────────────────────────────────────────── */

describe("saveQuickNote —— 写盘、重名与审计", () => {
	let cwd;
	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "quick-note-"));
	});
	afterEach(() => {
		rmSync(cwd, { recursive: true, force: true });
	});

	const at = new Date(2026, 11, 19, 9, 5);

	it("写到 `<cwd>/速记/YYYY-MM-DD HHmm 动作-标题.md`，内容含原文与结果", () => {
		const audits = [];
		const text = "第一行标题\n原文唯一标记ABC";
		const result = "结果唯一标记DEF";
		const saved = saveQuickNote(
			{ cwd, action: "summarize", text, result, modelKey: "a/one" },
			{ now: at, onAudit: (record) => audits.push(record) },
		);
		expect(saved.ok).toBe(true);
		expect(saved.path).toBe(join(cwd, QUICK_NOTE_DIR, "2026-12-19 0905 总结-第一行标题.md"));
		expect(existsSync(saved.path)).toBe(true);
		const content = readFileSync(saved.path, "utf8");
		expect(content).toContain("原文唯一标记ABC");
		expect(content).toContain("结果唯一标记DEF");
		expect(content).toContain("- 模型：a/one");
		expect(saved.bytes).toBe(Buffer.byteLength(content, "utf8"));

		expect(audits).toHaveLength(1);
		expect(audits[0].category).toBe("file");
		expect(audits[0].outcome).toBe("allowed");
		expect(audits[0].detail).toContain("总结");
		expect(audits[0].detail).toContain("2026-12-19 0905 总结-第一行标题.md");
		expect(audits[0].detail).toContain(`原文 ${text.length} 字 / 结果 ${result.length} 字`);
		// 审计只记文件名 / 动作 / 字数，绝不记正文
		expect(audits[0].detail).not.toContain("原文唯一标记ABC");
		expect(audits[0].detail).not.toContain("结果唯一标记DEF");
	});

	it("重名追加（2）（3），不覆盖已有文件", () => {
		const first = saveQuickNote(
			{ cwd, action: "summarize", text: "同名标题", result: "第一次结果" },
			{ now: at },
		);
		const second = saveQuickNote(
			{ cwd, action: "summarize", text: "同名标题", result: "第二次结果" },
			{ now: at },
		);
		const third = saveQuickNote(
			{ cwd, action: "summarize", text: "同名标题", result: "第三次结果" },
			{ now: at },
		);
		expect(first.ok && second.ok && third.ok).toBe(true);
		expect(second.path).toBe(join(cwd, QUICK_NOTE_DIR, "2026-12-19 0905 总结-同名标题（2）.md"));
		expect(third.path).toBe(join(cwd, QUICK_NOTE_DIR, "2026-12-19 0905 总结-同名标题（3）.md"));
		expect(readFileSync(first.path, "utf8")).toContain("第一次结果");
		expect(readFileSync(second.path, "utf8")).toContain("第二次结果");
		expect(readFileSync(third.path, "utf8")).toContain("第三次结果");
	});

	it("写盘失败（速记目录建不出来）返回可诊断错误且不留半成品", () => {
		// 在 `<cwd>/速记` 位置放一个普通文件，mkdirSync 会失败
		writeFileSync(join(cwd, QUICK_NOTE_DIR), "占位", "utf8");
		const audits = [];
		const saved = saveQuickNote(
			{ cwd, action: "summarize", text: "标题\n敏感正文XYZ", result: "结果" },
			{ now: at, onAudit: (record) => audits.push(record) },
		);
		expect(saved.ok).toBe(false);
		expect(saved.reason).toBe("write-failed");
		expect(saved.message).toContain("保存速记失败");
		expect(saved.message).toContain("工作目录");
		expect(audits).toHaveLength(1);
		expect(audits[0].outcome).toBe("failed");
		expect(audits[0].detail).not.toContain("敏感正文XYZ");
		expect(readdirSync(cwd).filter((name) => name.endsWith(".tmp"))).toEqual([]);
	});

	it("重命名失败时清理临时文件，不留下 .tmp", () => {
		const audits = [];
		const saved = saveQuickNote(
			{ cwd, action: "summarize", text: "标题\n敏感正文XYZ", result: "结果" },
			{
				now: at,
				onAudit: (record) => audits.push(record),
				renameSync: () => {
					throw new Error("模拟重命名失败");
				},
			},
		);
		expect(saved.ok).toBe(false);
		expect(saved.reason).toBe("write-failed");
		expect(saved.message).toContain("模拟重命名失败");
		const dir = join(cwd, QUICK_NOTE_DIR);
		expect(readdirSync(dir)).toEqual([]);
		expect(audits).toHaveLength(1);
		expect(audits[0].outcome).toBe("failed");
		expect(audits[0].detail).not.toContain("敏感正文XYZ");
	});

	it("缺 cwd / 未知动作 / 空原文 / 空结果都拒绝（回返回值，不抛）", () => {
		expect(saveQuickNote({ cwd: "", action: "summarize", text: "x", result: "y" })).toMatchObject({
			ok: false,
			reason: "invalid-cwd",
		});
		expect(saveQuickNote({ cwd, action: "nope", text: "x", result: "y" })).toMatchObject({
			ok: false,
			reason: "invalid-action",
		});
		expect(saveQuickNote({ cwd, action: "summarize", text: "  ", result: "y" })).toMatchObject({
			ok: false,
			reason: "empty-text",
		});
		expect(saveQuickNote({ cwd, action: "summarize", text: "x", result: "  " })).toMatchObject({
			ok: false,
			reason: "empty-result",
		});
	});
});

/* ── ④ 编排：createQuickRunner ────────────────────────────────────── */

const RUN_CWD = mkdtempSync(join(tmpdir(), "quick-runner-"));

/**
 * 造一个编排环境：假宿主工厂 + 事件收集 + 宿主生命周期台账。
 *
 * `script` 的剧本：
 *   - `ok`    正常答完（`delta` / `delta2` / `text` 可配）
 *   - `error` 上游报错：`assistant_done`（空）→ `run_error`（无 run_finished）
 *   - `throw` `prompt` 直接抛
 *   - `hang`  挂着直到被 `abort` 才收尾
 */
function buildRunnerEnv(options = {}) {
	const { script = { kind: "ok" }, unusable = [], timeoutMs, catalogError } = options;
	// 允许显式传 `modelKey: undefined`（模拟「还没选模型」），不能用解构默认值。
	const modelKey = Object.prototype.hasOwnProperty.call(options, "modelKey") ? options.modelKey : "a/one";
	const events = [];
	const log = [];
	const state = { created: 0, alive: 0, hostOptions: undefined };

	const runner = createQuickRunner({
		getModelKey: () => modelKey,
		getCatalog: async () => {
			if (catalogError !== undefined) throw new Error(catalogError);
			return { isUsable: (key) => !unusable.includes(key) };
		},
		getCwd: () => RUN_CWD,
		getThinkingLevel: () => undefined,
		resources: { modes: [] },
		isTempCwd: () => true,
		pushEvent: (event) => events.push(event),
		reportError: (message) => log.push(`error ${message}`),
		...(timeoutMs === undefined ? {} : { timeoutMs }),
		createHost: async (options) => {
			state.created += 1;
			state.alive += 1;
			state.hostOptions = options;
			let aborted = false;
			let release;
			const host = {
				disposed: false,
				markCompareRun(key) {
					log.push(`mark ${key}`);
				},
				async prompt(text) {
					log.push(`prompt ${text}`);
					await Promise.resolve();
					if (script.kind === "throw") throw new Error(script.error ?? "宿主崩了");
					if (script.kind === "hang") {
						options.emit({ type: "assistant_text_delta", messageId: "m", delta: script.delta ?? "片段" });
						await new Promise((resolve) => {
							release = resolve;
						});
					}
					if (aborted) {
						options.emit({
							type: "assistant_done",
							message: { id: "m", role: "assistant", text: script.partial ?? "半个回答", at: 0 },
						});
						options.emit({ type: "run_finished", runId: "r", outcome: "cancelled" });
						return;
					}
					if (script.kind === "error") {
						options.emit({
							type: "assistant_done",
							message: { id: "m", role: "assistant", text: "", at: 0 },
						});
						options.emit({ type: "run_error", runId: "r", message: script.error ?? "上游 500" });
						return;
					}
					options.emit({
						type: "assistant_text_delta",
						messageId: "m",
						delta: script.delta ?? "片段",
					});
					if (script.delta2 !== undefined) {
						options.emit({ type: "assistant_text_delta", messageId: "m", delta: script.delta2 });
					}
					options.emit({
						type: "assistant_done",
						message: { id: "m", role: "assistant", text: script.text ?? "答案", at: 0 },
					});
					options.emit({ type: "run_finished", runId: "r", outcome: "completed" });
				},
				async abort() {
					aborted = true;
					log.push("abort");
					release?.();
				},
				dispose() {
					if (host.disposed) return;
					host.disposed = true;
					state.alive -= 1;
					log.push("dispose");
				},
			};
			return host;
		},
	});
	return { runner, events, log, state };
}

const TERMINAL_TYPES = new Set(["done", "error", "cancelled"]);
function terminalsOf(events, runId) {
	return events.filter((event) => event.runId === runId && TERMINAL_TYPES.has(event.type));
}

describe("createQuickRunner —— 一次性调用", () => {
	it("无工具宿主：流式 delta 拼接、done 带完整文本、结束后 dispose", async () => {
		const env = buildRunnerEnv({
			script: { kind: "ok", delta: "前半", delta2: "后半", text: "前半后半" },
		});
		const started = await env.runner.start({ text: "待总结的原文", action: "summarize" });
		expect(started.ok).toBe(true);
		expect(started.runId.startsWith("quick-")).toBe(true);
		const done = await started.done;
		expect(done.outcome).toBe("done");

		// 宿主装配：不挂工具、不装扩展、不写会话文件
		expect(env.state.hostOptions.toolsOverride).toEqual([]);
		expect(env.state.hostOptions.extensions).toEqual([]);
		expect(env.state.hostOptions.inMemorySession).toBe(true);
		expect(env.log).toContain("mark a/one");
		const promptLog = env.log.find((line) => line.startsWith("prompt "));
		expect(promptLog).toContain("待总结的原文");

		// 流式增量拼接结果正确，事件带 runId 与专用 type
		const deltas = env.events.filter((event) => event.type === "delta");
		expect(deltas.map((event) => event.text).join("")).toBe("前半后半");
		for (const event of env.events) {
			expect(event.runId).toBe(started.runId);
		}
		const terminals = terminalsOf(env.events, started.runId);
		expect(terminals).toHaveLength(1);
		expect(terminals[0]).toEqual({ runId: started.runId, type: "done", text: "前半后半" });

		// 宿主释放
		expect(env.state.alive).toBe(0);
		expect(env.log).toContain("dispose");
	});

	it("上游报错：只发 error（不误记 done），宿主 dispose", async () => {
		const env = buildRunnerEnv({ script: { kind: "error", error: "上游返回 500" } });
		const started = await env.runner.start({ text: "原文", action: "translate" });
		expect(started.ok).toBe(true);
		const done = await started.done;
		expect(done.outcome).toBe("error");
		const terminals = terminalsOf(env.events, started.runId);
		expect(terminals).toHaveLength(1);
		expect(terminals[0]).toMatchObject({ type: "error", message: "上游返回 500" });
		expect(env.events.some((event) => event.type === "done")).toBe(false);
		expect(env.state.alive).toBe(0);
	});

	it("宿主 prompt 直接抛：映射成 error 事件并 dispose", async () => {
		const env = buildRunnerEnv({ script: { kind: "throw", error: "连接被重置" } });
		const started = await env.runner.start({ text: "原文", action: "rewrite" });
		const done = await started.done;
		expect(done.outcome).toBe("error");
		expect(terminalsOf(env.events, started.runId)[0]).toMatchObject({
			type: "error",
			message: "连接被重置",
		});
		expect(env.state.alive).toBe(0);
	});

	it("取消：调用宿主 abort，终态为 cancelled，停止并释放宿主", async () => {
		const env = buildRunnerEnv({ script: { kind: "hang", delta: "已流出的片段" } });
		const started = await env.runner.start({ text: "原文", action: "summarize" });
		expect(started.ok).toBe(true);
		await waitFor(() => env.events.some((event) => event.type === "delta"));

		expect(env.runner.cancel(started.runId)).toEqual({ ok: true });
		const done = await started.done;
		expect(done.outcome).toBe("cancelled");
		expect(env.log).toContain("abort");
		const terminals = terminalsOf(env.events, started.runId);
		expect(terminals).toHaveLength(1);
		expect(terminals[0]).toEqual({ runId: started.runId, type: "cancelled" });
		expect(env.events.some((event) => event.type === "error")).toBe(false);
		expect(env.events.some((event) => event.type === "done")).toBe(false);
		expect(env.state.alive).toBe(0);
	});

	it("取消不存在的 runId 是 no-op（返回 ok:true）", () => {
		const env = buildRunnerEnv();
		expect(env.runner.cancel("quick-unknown")).toEqual({ ok: true });
		expect(env.runner.cancel("")).toEqual({ ok: true });
		expect(env.runner.cancel(undefined)).toEqual({ ok: true });
	});

	it("超时：记 error（不是 cancelled），并释放宿主", async () => {
		const env = buildRunnerEnv({ script: { kind: "hang" }, timeoutMs: 30 });
		const started = await env.runner.start({ text: "原文", action: "summarize" });
		const done = await started.done;
		expect(done.outcome).toBe("error");
		const terminals = terminalsOf(env.events, started.runId);
		expect(terminals).toHaveLength(1);
		expect(terminals[0].type).toBe("error");
		expect(terminals[0].message).toContain("超时");
		expect(env.events.some((event) => event.type === "cancelled")).toBe(false);
		expect(env.log).toContain("abort");
		expect(env.state.alive).toBe(0);
	});

	it("输出超过上限时截断并附说明", async () => {
		const huge = "字".repeat(QUICK_OUTPUT_MAX_CHARS + 50);
		const env = buildRunnerEnv({ script: { kind: "ok", delta: huge, text: huge } });
		const started = await env.runner.start({ text: "原文", action: "summarize" });
		const done = await started.done;
		expect(done.outcome).toBe("done");
		const doneEvent = terminalsOf(env.events, started.runId)[0];
		expect(doneEvent.type).toBe("done");
		expect(doneEvent.text.length).toBeLessThanOrEqual(QUICK_OUTPUT_MAX_CHARS);
		expect(doneEvent.text).toContain("已截断");
		const streamed = env.events
			.filter((event) => event.type === "delta")
			.map((event) => event.text)
			.join("");
		expect(streamed.length).toBeLessThanOrEqual(QUICK_OUTPUT_MAX_CHARS);
		expect(env.state.alive).toBe(0);
	});
});

describe("createQuickRunner —— 输入与模型校验", () => {
	it("提示词非法（空文本 / 超长 / custom 缺指令）直接拒绝，不建宿主", async () => {
		const env = buildRunnerEnv();
		const empty = await env.runner.start({ text: "  ", action: "summarize" });
		expect(empty).toMatchObject({ ok: false, reason: "empty-text" });
		const missing = await env.runner.start({ text: "原文", action: "custom" });
		expect(missing).toMatchObject({ ok: false, reason: "missing-instruction" });
		expect(env.state.created).toBe(0);
		expect(env.events).toEqual([]);
	});

	it("没有选择模型 / 模型不可用：明确报错且根本不建宿主", async () => {
		const noModel = buildRunnerEnv({ modelKey: undefined });
		const missing = await noModel.runner.start({ text: "原文", action: "summarize" });
		expect(missing).toMatchObject({ ok: false, reason: "no-model" });
		expect(missing.message).toContain("模型");
		expect(noModel.state.created).toBe(0);

		const unusable = buildRunnerEnv({ unusable: ["a/one"] });
		const unavailable = await unusable.runner.start({ text: "原文", action: "summarize" });
		expect(unavailable).toMatchObject({ ok: false, reason: "model-unavailable" });
		expect(unavailable.message).toContain("a/one");
		expect(unavailable.message).toContain("不可用");
		expect(unusable.state.created).toBe(0);
		expect(unusable.events).toEqual([]);
	});

	it("读取模型目录失败：返回可诊断错误，不建宿主", async () => {
		const env = buildRunnerEnv({ catalogError: "auth.json 损坏" });
		const result = await env.runner.start({ text: "原文", action: "summarize" });
		expect(result).toMatchObject({ ok: false, reason: "catalog-error" });
		expect(result.message).toContain("auth.json 损坏");
		expect(env.state.created).toBe(0);
	});

	it("活动表上限保护：超出上限的并发速令被拒绝", async () => {
		const env = buildRunnerEnv({ script: { kind: "hang" } });
		const started = [];
		for (let index = 0; index < QUICK_MAX_ACTIVE_RUNS; index += 1) {
			const result = await env.runner.start({ text: `原文 ${index}`, action: "summarize" });
			expect(result.ok, `第 ${index + 1} 个应受理`).toBe(true);
			started.push(result);
		}
		const overflow = await env.runner.start({ text: "超出", action: "summarize" });
		expect(overflow).toMatchObject({ ok: false, reason: "too-many" });
		expect(overflow.message).toContain(String(QUICK_MAX_ACTIVE_RUNS));
		for (const item of started) env.runner.cancel(item.runId);
		await Promise.all(started.map((item) => item.done));
		expect(env.state.alive).toBe(0);
	});
});

/** 轮询等一个条件成立（不引睡等：条件本身就是信号）。 */
async function waitFor(predicate, { timeout = 2_000, interval = 5 } = {}) {
	const deadline = Date.now() + timeout;
	for (;;) {
		if (predicate()) return;
		if (Date.now() > deadline) throw new Error("等条件成立超时");
		await delay(interval);
	}
}
