/**
 * 速令浮窗界面（#708）的纯逻辑内核。
 *
 * 与 `compare-view.js` / `command-palette-core.js` 同一条分法：动作选项、就绪判断、
 * 事件归约与继续提示词都不碰 React / DOM，单测直接 import 这一份。界面里最容易
 * 悄悄错掉的两件事恰是「事件归约错了列（上一轮迟到的 delta 写进新一轮）」与
 * 「就绪判断和 daemon 的校验口径不一致」—— 它们都表现为「界面看着能点、结果不对」，
 * GUI 断言很难说清，纯函数可以逐条钉住。
 *
 * 与 daemon 侧 `quick-command.js` 的关系：动作闭集、输入上限与提示词构造口径是
 * **手工镜像**（daemon 模块 import `node:fs` 与 `SessionHost`，渲染层不能也不该 import）。
 * 改其中一份时另一份要一起改。
 */

/** 输入原文上限（字符）。与 daemon 的 `QUICK_INPUT_MAX_CHARS` 同值。 */
export const QUICK_INPUT_MAX_CHARS = 20000;

/**
 * 动作选项（闭集）。`id` 与 daemon 的 `QUICK_ACTIONS` 一一对应；
 * `placeholder` 既是动作的说明，也用作自定义指令输入框的占位提示。
 */
export const QUICK_ACTION_CHOICES = Object.freeze([
	Object.freeze({ id: "summarize", label: "总结", placeholder: "提炼要点、关键数字与结论" }),
	Object.freeze({ id: "translate", label: "翻译", placeholder: "中文译成英文，其他语言译成中文" }),
	Object.freeze({ id: "rewrite", label: "改写", placeholder: "更清晰、更简洁，保持原意与关键信息" }),
	Object.freeze({ id: "custom", label: "自定义", placeholder: "写下要让模型做什么，例如：改写成给客户的邮件" }),
]);

/** 运行状态。终态是终态：迟到的 delta 不能把已收尾的一轮「复活」。 */
export const QUICK_RUN_STATUS = Object.freeze({
	IDLE: "idle",
	RUNNING: "running",
	DONE: "done",
	ERROR: "error",
	CANCELLED: "cancelled",
});

const ACTION_IDS = new Set(QUICK_ACTION_CHOICES.map((choice) => choice.id));

/**
 * 内部动作（不进入可见的动作 chips）：速令浮窗选中工作区剧本时使用。
 * 与 daemon `QUICK_ACTIONS` 里的 `playbook` 对应；就绪判断与动作标签都接受它。
 */
const INTERNAL_ACTION_LABELS = Object.freeze({ playbook: "剧本" });
const VALID_ACTION_IDS = new Set([...ACTION_IDS, ...Object.keys(INTERNAL_ACTION_LABELS)]);

/** 动作的中文标签（未知动作原样返回，避免把诊断信息吞掉）。 */
function actionLabel(action) {
	const hit = QUICK_ACTION_CHOICES.find((choice) => choice.id === action);
	if (hit !== undefined) return hit.label;
	if (typeof action === "string" && INTERNAL_ACTION_LABELS[action] !== undefined) {
		return INTERNAL_ACTION_LABELS[action];
	}
	return typeof action === "string" && action.trim() !== "" ? action.trim() : "速令";
}

/**
 * 判断当前是否可以执行速令（纯函数）。
 *
 * 可预期的不可执行原因用 `{ ok:false, reason, message }` 表达；`message` 是界面
 * 直接展示的可诊断文案。校验顺序与 daemon 的 `buildQuickPrompt` 一致（动作 →
 * 空文本 → 超长 → custom 缺指令），只有「运行中」是界面独有的前置判断。
 *
 * @param {{ text?: unknown, action?: unknown, instruction?: unknown, running?: unknown }} [input]
 * @returns {{ ok: true } | { ok: false, reason: string, message: string }}
 */
export function quickReadiness(input = {}) {
	const { text, action, instruction, running } = input ?? {};
	if (running === true) {
		return {
			ok: false,
			reason: "running",
			message: "正在生成中，请先等待完成或停止当前速令。",
		};
	}
	if (typeof action !== "string" || !VALID_ACTION_IDS.has(action)) {
		return {
			ok: false,
			reason: "invalid-action",
			message: "请选择一个速令动作。",
		};
	}
	const source = typeof text === "string" ? text : "";
	const trimmed = source.trim();
	if (trimmed === "") {
		return {
			ok: false,
			reason: "empty-text",
			message: "请先输入要处理的内容，再执行速令。",
		};
	}
	if (trimmed.length > QUICK_INPUT_MAX_CHARS) {
		return {
			ok: false,
			reason: "too-long",
			message: `内容过长（当前 ${trimmed.length} 字，上限 ${QUICK_INPUT_MAX_CHARS} 字），请删减后再试。`,
		};
	}
	if (action === "custom") {
		const custom = typeof instruction === "string" ? instruction.trim() : "";
		if (custom === "") {
			return {
				ok: false,
				reason: "missing-instruction",
				message: "自定义速令需要填写指令，请写下要让模型做什么。",
			};
		}
	}
	return { ok: true };
}

/**
 * 字数读数：`N / 20000`。负数 / 非数字按 0 处理，不把 `NaN` 画到界面上。
 *
 * @param {unknown} count
 * @returns {string}
 */
export function formatCharCount(count) {
	const value = typeof count === "number" && Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
	return `${value} / ${QUICK_INPUT_MAX_CHARS}`;
}

/**
 * 结果读数：字符数与行数。空串返回全 0（不把「还没结果」算成一行）。
 *
 * @param {unknown} result
 * @returns {{ chars: number, lines: number }}
 */
export function resultStats(result) {
	const text = typeof result === "string" ? result : "";
	if (text === "") return { chars: 0, lines: 0 };
	return { chars: text.length, lines: text.split(/\r?\n/).length };
}

/**
 * 从写盘路径取文件名（兼容 POSIX 与 Windows 分隔符）。
 *
 * daemon 的 `quickSaveNote` 返回的是绝对路径；界面只展示文件名，不把用户的
 * 系统路径整段铺在浮窗里。尾部斜杠、空路径与非字符串都安全回落为空串。
 *
 * @param {unknown} path
 * @returns {string}
 */
export function noteFileNameFromPath(path) {
	if (typeof path !== "string") return "";
	const trimmed = path.trim();
	if (trimmed === "") return "";
	const normalized = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
	if (normalized === "") return "";
	const index = normalized.lastIndexOf("/");
	return index === -1 ? normalized : normalized.slice(index + 1);
}

/**
 * 构造「在对话里继续」带入主界面输入框的提示词。
 *
 * **不丢内容**：原文与速令结果都原样完整带入（不截断、不改写），让用户接着
 * 刚才的结果继续问。原文/结果为空时对应段落省略，避免出现空标题。
 *
 * @param {{ action?: unknown, text?: unknown, result?: unknown }} [input]
 * @returns {string}
 */
export function buildContinuePrompt(input = {}) {
	const { action, text, result } = input ?? {};
	const label = actionLabel(action);
	const source = typeof text === "string" ? text : "";
	const output = typeof result === "string" ? result : "";
	const parts = [`请基于下面这段「速令 · ${label}」的处理结果继续对话。`];
	if (source.trim() !== "") parts.push(`【原文】\n${source}`);
	if (output.trim() !== "") parts.push(`【速令结果】\n${output}`);
	parts.push("请先确认以上内容，再继续我的下一步需求。");
	return parts.join("\n\n");
}

/**
 * 一轮速令的初始状态。传 `runId` 即进入「运行中」，不传即空闲。
 *
 * @param {unknown} [runId]
 */
export function createQuickRunState(runId) {
	const id = typeof runId === "string" && runId !== "" ? runId : undefined;
	return {
		runId: id,
		status: id === undefined ? QUICK_RUN_STATUS.IDLE : QUICK_RUN_STATUS.RUNNING,
		result: "",
		error: undefined,
	};
}

/**
 * 归约一条 `PUSH.quickEvent` 事件。
 *
 * 四条口径：
 *   1. **只吃自己那一轮**：`state.runId !== event.runId` 一律原样返回同一引用
 *      （上一轮迟到的终态不能把新一轮改掉；没有 runId 的空闲态也拒绝）。
 *   2. **终态之后不再变化**：done / error / cancelled 之后迟到的 delta 忽略。
 *   3. **done 的 text 是权威值**：覆盖流式累积文本（daemon 已按输出上限截断）。
 *   4. **error / cancelled 保留已生成文本**：失败或用户停止都不丢已经流出来的内容。
 *
 * 未知 type、畸形事件与空 delta 都返回原引用 —— 调用方可以据此跳过重渲染。
 *
 * @param {{ runId?: unknown, status?: string, result?: string, error?: string }} state
 * @param {{ runId?: unknown, type?: unknown, text?: unknown, message?: unknown }} event
 */
export function applyQuickEvent(state, event) {
	if (state === null || typeof state !== "object") return state;
	if (event === null || typeof event !== "object") return state;
	const runId = event.runId;
	if (typeof runId !== "string" || runId === "") return state;
	if (state.runId !== runId) return state;
	if (state.status !== QUICK_RUN_STATUS.RUNNING) return state;
	const current = typeof state.result === "string" ? state.result : "";
	switch (event.type) {
		case "delta": {
			const delta = typeof event.text === "string" ? event.text : "";
			if (delta === "") return state;
			return { ...state, result: current + delta };
		}
		case "done": {
			const finalText = typeof event.text === "string" ? event.text : current;
			return { ...state, status: QUICK_RUN_STATUS.DONE, result: finalText, error: undefined };
		}
		case "error": {
			const message =
				typeof event.message === "string" && event.message.trim() !== ""
					? event.message
					: "速令执行失败，请稍后重试。";
			return { ...state, status: QUICK_RUN_STATUS.ERROR, error: message };
		}
		case "cancelled":
			return { ...state, status: QUICK_RUN_STATUS.CANCELLED };
		default:
			return state;
	}
}
