/**
 * 工作区剧本的运行编排（薄层）：读取、校验输入、组装提示词。
 *
 * 解析与插值的**唯一口径**在 `playbook-core.js`，存储与边界检查在 `playbooks.js`。
 * 本模块只把它们串起来，并把「缺剧本 / 输入不合法」统一成可诊断的
 * `{ ok:false, reason, message }` —— 手动运行（IPC）与自动化触发都走这里，
 * 不各自复制一份组装逻辑（两份口径必然漂移）。
 *
 * `readPlaybook` 可注入：单测不需要建临时工作区也能覆盖全部分支；
 * 生产缺省走 `playbooks.js` 的真实读取（含工作区边界与符号链接防线）。
 */
import { composePlaybookPrompt } from "./playbook-core.js";
import { readPlaybook } from "./playbooks.js";

function readerOf(candidate) {
	return typeof candidate === "function" ? candidate : readPlaybook;
}

/**
 * 手动运行 / 预组装一次剧本：读取 → 校验输入 → 组装提示词。
 *
 * 读剧本失败（不存在、非法、越界）原样返回读取层的失败；输入校验失败
 * 返回 `playbook-core.js` 的失败。成功返回 `{ ok:true, prompt, playbook:{ id, name } }`。
 *
 * @param {{ cwd?: string, id?: unknown, inputs?: Record<string, unknown>, readPlaybook?: Function }} input
 */
function composePlaybookRun(input = {}) {
	const source = typeof input === "object" && input !== null ? input : {};
	const read = readerOf(source.readPlaybook)({ cwd: source.cwd, id: source.id });
	if (!read?.ok) {
		return {
			ok: false,
			reason: read?.reason ?? "not-found",
			message: read?.message ?? "读取剧本失败",
		};
	}
	const playbook = read.playbook;
	const composed = composePlaybookPrompt(playbook, source.inputs);
	if (!composed.ok) return composed;
	const id =
		typeof playbook?.id === "string" && playbook.id !== "" ? playbook.id : source.id;
	return {
		ok: true,
		prompt: composed.prompt,
		playbook: { id, name: playbook.name },
	};
}

/**
 * 自动化任务触发时的提示词组装。
 *
 * 三条刻意的语义：
 *  - **没有绑定剧本**：行为与引入前完全一致（`task.prompt ?? ""`）。
 *  - **绑定剧本但读不到 / 输入不合法**：返回失败，**不回落空提示词**——
 *    无人值守会话真的发出空提示词，比失败一次更糟（用户看不出为什么跑空）。
 *  - **补充说明**：`task.prompt` 非空时追加在剧本 prompt 之后，不覆盖剧本。
 *
 * `fileTriggerPrompt` 可注入一个 `(prompt) => string` 的包装（文件触发时由调用方
 * 传入 `buildFileTriggerPrompt`），在最终提示词上生效 —— 无论是否绑定剧本。
 *
 * @param {object} task
 * @param {{ readPlaybook?: Function, fileTriggerPrompt?: (prompt: string) => string }} [options]
 */
function composeAutomationPlaybookPrompt(task, options = {}) {
	const source = typeof task === "object" && task !== null ? task : {};
	const wrapTrigger = (prompt) =>
		typeof options?.fileTriggerPrompt === "function"
			? options.fileTriggerPrompt(prompt)
			: prompt;
	const basePrompt = typeof source.prompt === "string" ? source.prompt : "";
	const binding = source.playbook;
	if (binding === undefined || binding === null) {
		return { ok: true, prompt: wrapTrigger(basePrompt), playbook: undefined };
	}
	if (typeof binding !== "object" || Array.isArray(binding)) {
		return {
			ok: false,
			reason: "invalid-playbook",
			message: "剧本不可用：任务的剧本绑定格式不正确（应为 { id, inputs }）",
		};
	}
	const read = readerOf(options?.readPlaybook)({ cwd: source.cwd, id: binding.id });
	if (!read?.ok) {
		return {
			ok: false,
			reason: read?.reason ?? "not-found",
			message: `剧本不可用：${read?.message ?? "读取剧本失败"}`,
		};
	}
	const playbook = read.playbook;
	const composed = composePlaybookPrompt(playbook, binding.inputs);
	if (!composed.ok) {
		return {
			ok: false,
			reason: composed.reason,
			message: `剧本不可用：${composed.message}`,
		};
	}
	let prompt = composed.prompt;
	const supplement = basePrompt.trim();
	if (supplement !== "") prompt += `\n\n## 补充说明\n${supplement}`;
	const id =
		typeof playbook?.id === "string" && playbook.id !== "" ? playbook.id : binding.id;
	return {
		ok: true,
		prompt: wrapTrigger(prompt),
		playbook: { id, name: playbook.name },
	};
}

export { composeAutomationPlaybookPrompt, composePlaybookRun };
