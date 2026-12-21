/**
 * 速令浮窗纯逻辑（`src/renderer/src/quick-command-core.js`）的单元测试（#708）。
 *
 * 守四件事：
 *   1. 就绪判断与 daemon 的校验口径一致（空文本 / 超长 / custom 缺指令 / 运行中）；
 *   2. 事件归约按 runId 过滤、done 用权威 text 覆盖、error/cancelled 保留已生成文本；
 *   3. 字数、结果读数与路径取文件名不把异常值画到界面上；
 *   4. 「在对话里继续」的提示词完整带入原文与结果，不丢内容。
 */
import { describe, expect, it } from "vitest";
import {
	QUICK_ACTION_CHOICES,
	QUICK_INPUT_MAX_CHARS,
	QUICK_RUN_STATUS,
	applyQuickEvent,
	buildContinuePrompt,
	createQuickRunState,
	formatCharCount,
	noteFileNameFromPath,
	quickReadiness,
	resultStats,
} from "../../src/renderer/src/quick-command-core.js";

describe("QUICK_ACTION_CHOICES —— 动作选项", () => {
	it("动作闭集与 daemon 一致：总结 / 翻译 / 改写 / 自定义", () => {
		expect(QUICK_ACTION_CHOICES.map((choice) => choice.id)).toEqual([
			"summarize",
			"translate",
			"rewrite",
			"custom",
		]);
		expect(QUICK_ACTION_CHOICES.map((choice) => choice.label)).toEqual(["总结", "翻译", "改写", "自定义"]);
	});

	it("每个动作都有非空 placeholder", () => {
		for (const choice of QUICK_ACTION_CHOICES) {
			expect(choice.placeholder.trim(), `${choice.id} 缺 placeholder`).not.toBe("");
		}
	});

	it("选项数组与单项都是冻结的（界面不能误改闭集）", () => {
		expect(Object.isFrozen(QUICK_ACTION_CHOICES)).toBe(true);
		for (const choice of QUICK_ACTION_CHOICES) expect(Object.isFrozen(choice)).toBe(true);
	});
});

describe("quickReadiness —— 执行前的就绪判断", () => {
	it("有文本且动作合法时可执行", () => {
		expect(quickReadiness({ text: "要处理的内容", action: "summarize" })).toEqual({ ok: true });
	});

	it("空文本 / 只有空白不可执行", () => {
		for (const text of ["", "   ", "\n\t"]) {
			const result = quickReadiness({ text, action: "summarize" });
			expect(result.ok).toBe(false);
			expect(result.reason).toBe("empty-text");
			expect(result.message).not.toBe("");
		}
	});

	it("运行中一律不可执行（哪怕文本合法）", () => {
		const result = quickReadiness({ text: "内容", action: "summarize", running: true });
		expect(result).toEqual({
			ok: false,
			reason: "running",
			message: "正在生成中，请先等待完成或停止当前速令。",
		});
	});

	it("自定义动作缺指令不可执行，填了指令后可执行", () => {
		const missing = quickReadiness({ text: "内容", action: "custom", instruction: "  " });
		expect(missing.ok).toBe(false);
		expect(missing.reason).toBe("missing-instruction");
		expect(quickReadiness({ text: "内容", action: "custom", instruction: "改写成邮件" })).toEqual({ ok: true });
	});

	it("非 custom 动作不要求指令", () => {
		expect(quickReadiness({ text: "内容", action: "translate", instruction: "" })).toEqual({ ok: true });
	});

	it("内部动作 playbook：非 custom 动作不要求指令，且动作标签显示「剧本」", () => {
		expect(quickReadiness({ text: "要处理的文本", action: "playbook" })).toEqual({ ok: true });
		expect(quickReadiness({ text: "  ", action: "playbook" }).reason).toBe("empty-text");
		expect(
			buildContinuePrompt({ action: "playbook", text: "原文", result: "结果" }),
		).toContain("速令 · 剧本");
	});

	it("未知动作不可执行", () => {
		for (const action of ["", "unknown", undefined, null, 1]) {
			const result = quickReadiness({ text: "内容", action });
			expect(result.ok).toBe(false);
			expect(result.reason).toBe("invalid-action");
		}
	});

	it("恰好 20000 字可执行，超过 1 字不可执行（按 trim 后长度判，与 daemon 同口径）", () => {
		const boundary = "字".repeat(QUICK_INPUT_MAX_CHARS);
		expect(quickReadiness({ text: boundary, action: "summarize" })).toEqual({ ok: true });
		const over = `${boundary}多`;
		const result = quickReadiness({ text: over, action: "summarize" });
		expect(result.ok).toBe(false);
		expect(result.reason).toBe("too-long");
		expect(result.message).toContain(String(QUICK_INPUT_MAX_CHARS));
		// 前后空白不计入长度（daemon 同样先 trim）
		expect(quickReadiness({ text: `  ${boundary}  `, action: "summarize" })).toEqual({ ok: true });
	});

	it("缺参数时按空文本处理，不抛异常", () => {
		expect(quickReadiness().reason).toBe("invalid-action");
		expect(quickReadiness({ action: "summarize" }).reason).toBe("empty-text");
	});
});

describe("applyQuickEvent —— 事件归约", () => {
	const running = (runId = "quick-1") => createQuickRunState(runId);

	it("createQuickRunState：不传 runId 为空闲，传了即运行中", () => {
		expect(createQuickRunState()).toEqual({
			runId: undefined,
			status: QUICK_RUN_STATUS.IDLE,
			result: "",
			error: undefined,
		});
		expect(createQuickRunState("r1")).toEqual({
			runId: "r1",
			status: QUICK_RUN_STATUS.RUNNING,
			result: "",
			error: undefined,
		});
	});

	it("delta 追加到结果，且不修改原状态", () => {
		const before = running();
		const after = applyQuickEvent(before, { runId: "quick-1", type: "delta", text: "第一段" });
		expect(after.result).toBe("第一段");
		expect(after.status).toBe(QUICK_RUN_STATUS.RUNNING);
		expect(before.result).toBe("");
		const more = applyQuickEvent(after, { runId: "quick-1", type: "delta", text: "第二段" });
		expect(more.result).toBe("第一段第二段");
	});

	it("空 delta / 非字符串 delta 返回同一引用", () => {
		const state = running();
		expect(applyQuickEvent(state, { runId: "quick-1", type: "delta", text: "" })).toBe(state);
		expect(applyQuickEvent(state, { runId: "quick-1", type: "delta" })).toBe(state);
	});

	it("按 runId 过滤：其他 run 的事件返回同一引用", () => {
		const state = applyQuickEvent(running("quick-2"), { runId: "quick-2", type: "delta", text: "本轮" });
		expect(applyQuickEvent(state, { runId: "quick-1", type: "delta", text: "旧轮" })).toBe(state);
		expect(applyQuickEvent(state, { runId: "quick-1", type: "done", text: "旧终态" })).toBe(state);
		expect(applyQuickEvent(state, { runId: "quick-1", type: "error", message: "旧错误" })).toBe(state);
		expect(applyQuickEvent(state, { runId: "quick-1", type: "cancelled" })).toBe(state);
	});

	it("空闲态（没有 runId）拒绝任何事件", () => {
		const idle = createQuickRunState();
		expect(applyQuickEvent(idle, { runId: "quick-1", type: "delta", text: "x" })).toBe(idle);
	});

	it("done 用事件 text 覆盖流式累积文本（权威值）", () => {
		let state = running();
		state = applyQuickEvent(state, { runId: "quick-1", type: "delta", text: "前半" });
		state = applyQuickEvent(state, { runId: "quick-1", type: "delta", text: "后半" });
		const done = applyQuickEvent(state, { runId: "quick-1", type: "done", text: "权威终稿" });
		expect(done.status).toBe(QUICK_RUN_STATUS.DONE);
		expect(done.result).toBe("权威终稿");
		expect(done.error).toBeUndefined();
	});

	it("done 没带 text 时保留已累积文本", () => {
		let state = applyQuickEvent(running(), { runId: "quick-1", type: "delta", text: "已生成" });
		const done = applyQuickEvent(state, { runId: "quick-1", type: "done" });
		expect(done.status).toBe(QUICK_RUN_STATUS.DONE);
		expect(done.result).toBe("已生成");
	});

	it("error 保留已生成文本并记录错误（缺 message 时给兜底文案）", () => {
		let state = applyQuickEvent(running(), { runId: "quick-1", type: "delta", text: "生成到一半" });
		const failed = applyQuickEvent(state, { runId: "quick-1", type: "error", message: "模型不可用" });
		expect(failed.status).toBe(QUICK_RUN_STATUS.ERROR);
		expect(failed.result).toBe("生成到一半");
		expect(failed.error).toBe("模型不可用");

		const fallback = applyQuickEvent(running(), { runId: "quick-1", type: "error", message: "  " });
		expect(fallback.error).toBe("速令执行失败，请稍后重试。");
	});

	it("cancelled 保留已生成文本并标记已停止", () => {
		let state = applyQuickEvent(running(), { runId: "quick-1", type: "delta", text: "已生成部分" });
		const cancelled = applyQuickEvent(state, { runId: "quick-1", type: "cancelled" });
		expect(cancelled.status).toBe(QUICK_RUN_STATUS.CANCELLED);
		expect(cancelled.result).toBe("已生成部分");
		expect(cancelled.error).toBeUndefined();
	});

	it("终态之后迟到的 delta / 第二条终态不改变状态", () => {
		const done = applyQuickEvent(running(), { runId: "quick-1", type: "done", text: "完成" });
		expect(applyQuickEvent(done, { runId: "quick-1", type: "delta", text: "迟到" })).toBe(done);
		expect(applyQuickEvent(done, { runId: "quick-1", type: "cancelled" })).toBe(done);

		const cancelled = applyQuickEvent(running(), { runId: "quick-1", type: "cancelled" });
		expect(applyQuickEvent(cancelled, { runId: "quick-1", type: "done", text: "复活" })).toBe(cancelled);
	});

	it("未知 type 与畸形事件返回同一引用", () => {
		const state = running();
		expect(applyQuickEvent(state, { runId: "quick-1", type: "mystery", text: "x" })).toBe(state);
		expect(applyQuickEvent(state, null)).toBe(state);
		expect(applyQuickEvent(state, { type: "delta", text: "x" })).toBe(state);
		expect(applyQuickEvent(state, { runId: "", type: "delta", text: "x" })).toBe(state);
		expect(applyQuickEvent(null, { runId: "quick-1", type: "delta", text: "x" })).toBe(null);
	});
});

describe("formatCharCount / resultStats / noteFileNameFromPath", () => {
	it("字数读数固定为 N / 20000", () => {
		expect(formatCharCount(0)).toBe("0 / 20000");
		expect(formatCharCount(12)).toBe("12 / 20000");
		expect(formatCharCount(20001)).toBe("20001 / 20000");
	});

	it("异常字数回落为 0（不把 NaN / 负数画到界面上）", () => {
		expect(formatCharCount(-5)).toBe("0 / 20000");
		expect(formatCharCount(Number.NaN)).toBe("0 / 20000");
		expect(formatCharCount("12")).toBe("0 / 20000");
		expect(formatCharCount(undefined)).toBe("0 / 20000");
	});

	it("结果读数：空串全 0，多行按行计数", () => {
		expect(resultStats("")).toEqual({ chars: 0, lines: 0 });
		expect(resultStats("第一行\n第二行")).toEqual({ chars: 7, lines: 2 });
		expect(resultStats("只有一行")).toEqual({ chars: 4, lines: 1 });
		expect(resultStats(undefined)).toEqual({ chars: 0, lines: 0 });
	});

	it("从 POSIX / Windows 路径取文件名", () => {
		expect(noteFileNameFromPath("/tmp/ws/速记/2026-12-19 1030 总结-标题.md")).toBe(
			"2026-12-19 1030 总结-标题.md",
		);
		expect(noteFileNameFromPath("C:\\Users\\me\\ZeroWork\\速记\\2026-12-19 1030 总结-标题.md")).toBe(
			"2026-12-19 1030 总结-标题.md",
		);
		expect(noteFileNameFromPath("only-name.md")).toBe("only-name.md");
	});

	it("空路径 / 非字符串 / 尾部斜杠安全回落", () => {
		expect(noteFileNameFromPath("")).toBe("");
		expect(noteFileNameFromPath("   ")).toBe("");
		expect(noteFileNameFromPath(null)).toBe("");
		expect(noteFileNameFromPath("/tmp/ws/速记/")).toBe("速记");
		expect(noteFileNameFromPath("/")).toBe("");
	});
});

describe("buildContinuePrompt —— 在对话里继续", () => {
	it("带入动作标签、完整原文与完整结果（不截断）", () => {
		const text = "第一行原文\n" + "原文".repeat(300);
		const result = "速令结果" + "结果".repeat(300);
		const prompt = buildContinuePrompt({ action: "summarize", text, result });
		expect(prompt).toContain("速令 · 总结");
		expect(prompt).toContain(text);
		expect(prompt).toContain(result);
		expect(prompt).toContain("【原文】");
		expect(prompt).toContain("【速令结果】");
	});

	it("custom 用中文标签「自定义」而不是 id", () => {
		const prompt = buildContinuePrompt({ action: "custom", text: "原文", result: "结果" });
		expect(prompt).toContain("速令 · 自定义");
		expect(prompt).not.toContain("custom");
	});

	it("原文或结果为空时省略对应段落，不抛异常", () => {
		const onlyResult = buildContinuePrompt({ action: "translate", text: "", result: "译文" });
		expect(onlyResult).toContain("【速令结果】");
		expect(onlyResult).not.toContain("【原文】");
		const onlyText = buildContinuePrompt({ action: "rewrite", text: "原文", result: "" });
		expect(onlyText).toContain("【原文】");
		expect(onlyText).not.toContain("【速令结果】");
		expect(() => buildContinuePrompt()).not.toThrow();
	});
});
