/**
 * 文件触发器界面的纯逻辑（`src/renderer/src/file-trigger-core.js`）。
 *
 * ## 为什么抽成不碰 React 的模块
 *
 * 这一层最容易出、也最难在截图里说清的缺陷是「表单看着填了，保存下去却变了样」：
 *   · 用户填 `reports/` 保存后存成 `reports` 还是原样？—— 与 daemon 的归一化必须同口径；
 *   · 用户填 `*.md,*.docx`，扩展名解析成什么？反向回填时能不能还原成同一种写法？
 *   · 去抖填「0.5 秒」换算成 `debounceMs` 是不是整数 500？超出范围在哪个字段上报错？
 *   · 运行记录里的「文件变化」与老记录的「定时」怎么区分？
 * 这些判断在组件里重写一遍就会和 daemon 漂移；抽出来单测能逐条钉住。
 *
 * 不复用 daemon 的 `file-trigger-policy.js`：那个模块 import `node:path` / `node:fs`，
 * 属于 daemon 模块图，渲染层不可能（也不该）import 它。这里与它保持**同一套规则**，
 * 改其中一份时另一份要一起改（与 `watch-report-core.js` 的镜像纪律同源）。
 */

/** 事件类型选项（与 daemon 的 create / modify / delete 一一对应）。 */
export const FILE_TRIGGER_EVENT_OPTIONS = Object.freeze([
	{ id: "create", label: "新建" },
	{ id: "modify", label: "修改" },
	{ id: "delete", label: "删除" },
]);

/** 默认事件类型（新建文件任务）。 */
export const DEFAULT_WATCH_EVENTS = Object.freeze(["create", "modify"]);

/** 数值字段的界面范围（秒 / 分钟 / 次）与默认值。改范围必须与 daemon 同步。 */
export const FILE_TRIGGER_NUMBER_FIELDS = Object.freeze({
	debounceSeconds: Object.freeze({ min: 0.5, max: 60, defaultValue: "2" }),
	cooldownMinutes: Object.freeze({ min: 0, max: 1440, defaultValue: "1" }),
	maxRunsPerHour: Object.freeze({ min: 1, max: 60, defaultValue: "6" }),
});

/** 扩展名列表上限（与 daemon 的 FILE_TRIGGER_MAX_EXTENSIONS 同值）。 */
const MAX_EXTENSIONS = 16;

/** 扩展名的规范写法（小写、带点、只含字母数字）。 */
const EXTENSION_PATTERN = /^\.[a-z0-9]+$/u;

/** 运行记录的触发来源标签。 */
const RUN_TRIGGER_LABELS = Object.freeze({
	file: "文件变化",
	manual: "手动运行",
	schedule: "定时运行",
});

/** 文件事件的中文说法（与 daemon 的 FILE_TRIGGER_EVENT_LABELS 同口径）。 */
const RUN_FILE_EVENT_LABELS = Object.freeze({
	create: "新建",
	modify: "修改",
	delete: "删除",
});

function isPlainObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAbsoluteLike(value) {
	// 以斜杠/反斜杠开头，或 Windows 盘符（C: / C:\）开头
	return /^([/\\]|[A-Za-z]:)/u.test(value);
}

/**
 * 把表单里的监视目录收敛成 daemon 落盘时的写法（去空段与 `.`、`..` 弹栈、
 * 反斜杠转正斜杠、空路径归一为 `.`）。越界（`..` 跑出工作区）或绝对路径直接报错，
 * 不在界面悄悄吞掉。
 *
 * @returns {{ok: true, dir: string} | {ok: false, message: string}}
 */
export function normalizeWatchDir(raw) {
	const text = typeof raw === "string" ? raw.trim() : "";
	if (text === "") {
		return { ok: false, message: "请填写监视目录（相对工作区，. 表示整个工作区）" };
	}
	if (isAbsoluteLike(text)) {
		return { ok: false, message: `监视目录必须相对工作区，不能用绝对路径：${text}` };
	}
	const segments = [];
	for (const segment of text.replace(/\\/gu, "/").split("/")) {
		if (segment === "" || segment === ".") continue;
		if (segment === "..") {
			if (segments.length === 0) {
				return { ok: false, message: `监视目录不能跑到工作区之外：${text}` };
			}
			segments.pop();
			continue;
		}
		segments.push(segment);
	}
	return { ok: true, dir: segments.length === 0 ? "." : segments.join("/") };
}

/** 把单个匹配模式片段收敛成 `.ext` 写法；无法识别时返回 undefined。 */
function normalizeGlobPiece(piece) {
	let value = piece.toLowerCase();
	if (value.startsWith("*.")) value = value.slice(1);
	else if (value.startsWith("*")) value = `.${value.slice(1)}`;
	else if (!value.startsWith(".")) value = `.${value}`;
	return EXTENSION_PATTERN.test(value) ? value : undefined;
}

/**
 * 解析文件匹配模式（如 `*.md,*.docx` → `[".md", ".docx"]`）。
 * 留空或 `*` 表示所有非忽略文件（空数组）。无法识别的片段被跳过（校验走
 * `validateWatchGlob`，保存/预览前必须过它）。
 *
 * @param {string} raw
 * @returns {string[]}
 */
export function parseWatchGlob(raw) {
	const text = typeof raw === "string" ? raw.trim() : "";
	if (text === "" || text === "*") return [];
	const extensions = [];
	for (const part of text.split(/[,，]/u)) {
		const piece = part.trim();
		if (piece === "") continue;
		if (piece === "*") return [];
		const value = normalizeGlobPiece(piece);
		if (value === undefined) continue;
		if (!extensions.includes(value)) extensions.push(value);
	}
	return extensions;
}

/**
 * 校验并解析文件匹配模式。留空或 `*` = 所有非忽略文件（合法，返回空数组）。
 *
 * @returns {{ok: true, extensions: string[]} | {ok: false, message: string}}
 */
export function validateWatchGlob(raw) {
	const text = typeof raw === "string" ? raw.trim() : "";
	if (text === "" || text === "*") return { ok: true, extensions: [] };
	const extensions = [];
	for (const part of text.split(/[,，]/u)) {
		const piece = part.trim();
		if (piece === "") continue;
		if (piece === "*") return { ok: true, extensions: [] };
		const value = normalizeGlobPiece(piece);
		if (value === undefined) {
			return {
				ok: false,
				message: `匹配模式「${piece}」无法识别；请写成 *.md 或 .md 这样的扩展名（多个用逗号分隔）`,
			};
		}
		if (!extensions.includes(value)) extensions.push(value);
	}
	if (extensions.length > MAX_EXTENSIONS) {
		return {
			ok: false,
			message: `扩展名最多 ${MAX_EXTENSIONS} 项（收到 ${extensions.length} 项）`,
		};
	}
	return { ok: true, extensions };
}

/**
 * 扩展名数组 → 表单里的模式写法（`[".md", ".docx"]` → `*.md,*.docx`）。
 * 空数组 → `*`（所有非忽略文件），与留空同义。
 *
 * @param {string[]} extensions
 * @returns {string}
 */
export function formatWatchGlob(extensions) {
	const list = Array.isArray(extensions)
		? extensions.filter((item) => typeof item === "string" && item !== "")
		: [];
	if (list.length === 0) return "*";
	return list
		.map((ext) => `*${ext.startsWith(".") ? ext : `.${ext}`}`)
		.join(",");
}

/** 扩展名数组 → 给人看的模式文案（`*.md, *.docx` 或「所有文件」）。 */
export function formatExtensions(extensions) {
	const list = Array.isArray(extensions)
		? extensions.filter((item) => typeof item === "string" && item !== "")
		: [];
	if (list.length === 0) return "所有文件";
	return list.map((ext) => `*${ext.startsWith(".") ? ext : `.${ext}`}`).join(", ");
}

/** 任务卡片上的文件触发摘要：「目录监视 · <dir> · <模式>」。 */
export function watchMetaText(fileTrigger) {
	const dir =
		isPlainObject(fileTrigger) && typeof fileTrigger.dir === "string" && fileTrigger.dir !== ""
			? fileTrigger.dir
			: ".";
	const extensions = isPlainObject(fileTrigger) && Array.isArray(fileTrigger.extensions)
		? fileTrigger.extensions
		: [];
	return `目录监视 · ${dir} · ${formatExtensions(extensions)}`;
}

/** 表单字符串/数字 → 数值；空串与非数字一律 NaN（交给范围校验报错）。 */
function parseNumberInput(raw) {
	if (typeof raw === "number") return raw;
	if (typeof raw !== "string") return Number.NaN;
	const text = raw.trim();
	if (text === "") return Number.NaN;
	return Number(text);
}

/**
 * 校验三个数值字段并换算成 daemon 契约的毫秒/次数。
 *
 * 范围与 daemon 的 `FILE_TRIGGER_LIMITS` 一致：
 *   · 去抖 0.5–60 秒 → `debounceMs` 500–60000 的整数
 *   · 冷却 0–1440 分钟 → `cooldownMs` 0–86400000 的整数
 *   · 每小时上限 1–60 的整数
 * 错误按字段名返回，供表单就地显示在对应输入框下方。
 *
 * @returns {{ok: true, value: {debounceMs: number, cooldownMs: number, maxRunsPerHour: number}} |
 *           {ok: false, errors: Record<string, string>}}
 */
export function validateFileTriggerNumbers(input = {}) {
	const source = isPlainObject(input) ? input : {};
	const errors = {};

	const debounceValue = parseNumberInput(source.debounceSeconds);
	let debounceMs;
	if (!Number.isFinite(debounceValue) || debounceValue < 0.5 || debounceValue > 60) {
		errors.debounceSeconds = "去抖需在 0.5–60 秒之间";
	} else {
		debounceMs = Math.round(debounceValue * 1000);
		if (!Number.isInteger(debounceMs) || debounceMs < 500 || debounceMs > 60000) {
			errors.debounceSeconds = "去抖需在 0.5–60 秒之间";
		}
	}

	const cooldownValue = parseNumberInput(source.cooldownMinutes);
	let cooldownMs;
	if (!Number.isFinite(cooldownValue) || cooldownValue < 0 || cooldownValue > 1440) {
		errors.cooldownMinutes = "冷却需在 0–1440 分钟之间";
	} else {
		cooldownMs = Math.round(cooldownValue * 60000);
		if (!Number.isInteger(cooldownMs) || cooldownMs < 0 || cooldownMs > 86400000) {
			errors.cooldownMinutes = "冷却需在 0–1440 分钟之间";
		}
	}

	const runsValue = parseNumberInput(source.maxRunsPerHour);
	let maxRunsPerHour;
	if (
		!Number.isFinite(runsValue) ||
		!Number.isInteger(runsValue) ||
		runsValue < 1 ||
		runsValue > 60
	) {
		errors.maxRunsPerHour = "每小时上限需为 1–60 之间的整数";
	} else {
		maxRunsPerHour = runsValue;
	}

	if (Object.keys(errors).length > 0) return { ok: false, errors };
	return { ok: true, value: { debounceMs, cooldownMs, maxRunsPerHour } };
}

/**
 * 已落盘的 `fileTrigger` → 表单里的三个数值字符串（编辑回填用）。
 * 缺字段时给安全默认，不因老任务缺值崩溃。
 */
export function fileTriggerNumberDrafts(fileTrigger) {
	const source = isPlainObject(fileTrigger) ? fileTrigger : {};
	const debounceMs =
		typeof source.debounceMs === "number" ? source.debounceMs : 2000;
	const cooldownMs =
		typeof source.cooldownMs === "number" ? source.cooldownMs : 60000;
	const maxRunsPerHour =
		typeof source.maxRunsPerHour === "number" ? source.maxRunsPerHour : 6;
	return {
		debounceSeconds: String(debounceMs / 1000),
		cooldownMinutes: String(cooldownMs / 60000),
		maxRunsPerHour: String(maxRunsPerHour),
	};
}

/**
 * 表单草稿 → daemon 契约的 `fileTrigger`。保存与「预览匹配」共用同一份构造，
 * 保证「预览看到的就是保存后会用的配置」。
 *
 * @returns {{ok: true, fileTrigger: object} | {ok: false, errors: Record<string, string>}}
 */
export function buildFileTriggerFromDraft(draft) {
	const source = isPlainObject(draft) ? draft : {};
	const errors = {};

	const dirResult = normalizeWatchDir(source.watchDir);
	if (!dirResult.ok) errors.watchDir = dirResult.message;

	const globResult = validateWatchGlob(source.watchGlob);
	if (!globResult.ok) errors.watchGlob = globResult.message;

	const rawEvents =
		source.watchEvents === undefined ? DEFAULT_WATCH_EVENTS : source.watchEvents;
	const events = [];
	if (Array.isArray(rawEvents)) {
		for (const item of rawEvents) {
			if (FILE_TRIGGER_EVENT_OPTIONS.some((option) => option.id === item) && !events.includes(item)) {
				events.push(item);
			}
		}
	}
	if (events.length === 0) {
		errors.watchEvents = "至少选择一种事件类型（新建、修改、删除）";
	}

	const numbers = validateFileTriggerNumbers(source);
	if (!numbers.ok) Object.assign(errors, numbers.errors);

	if (Object.keys(errors).length > 0) return { ok: false, errors };
	return {
		ok: true,
		fileTrigger: {
			dir: dirResult.dir,
			events,
			extensions: globResult.extensions,
			debounceMs: numbers.value.debounceMs,
			cooldownMs: numbers.value.cooldownMs,
			maxRunsPerHour: numbers.value.maxRunsPerHour,
		},
	};
}

/**
 * 运行记录的触发来源：`file` / `manual` / `schedule`。
 * 老记录没有 `trigger` 字段（一律来自定时），按 `schedule` 显示。
 */
export function runTriggerKind(run) {
	const type = isPlainObject(run?.trigger) ? run.trigger.type : undefined;
	if (type === "file") return "file";
	if (type === "manual") return "manual";
	return "schedule";
}

/** 运行记录的触发来源中文标签。 */
export function runTriggerLabel(run) {
	return RUN_TRIGGER_LABELS[runTriggerKind(run)];
}

/**
 * 文件触发运行的本次文件列表（最多 `limit` 个，默认 10）。
 *
 * `hidden` = 被上限截掉的 + 触发记录里的 `overflow`（去抖缓冲/合并时溢出的数量）。
 * 非文件触发返回空列表与 0 —— 不编造文件。
 *
 * @returns {{items: Array<{path: string, event: string, eventLabel: string}>, hidden: number}}
 */
export function describeRunFiles(run, limit = 10) {
	const trigger =
		isPlainObject(run?.trigger) && run.trigger.type === "file" ? run.trigger : undefined;
	if (trigger === undefined) return { items: [], hidden: 0 };

	const rawFiles = Array.isArray(trigger.files) ? trigger.files : [];
	const files = rawFiles.filter(
		(file) => isPlainObject(file) && typeof file.path === "string" && file.path !== "",
	);
	const cap = Number.isInteger(limit) && limit > 0 ? limit : 10;
	const shown = files.slice(0, cap);
	const overflow =
		typeof trigger.overflow === "number" && Number.isFinite(trigger.overflow) && trigger.overflow > 0
			? Math.trunc(trigger.overflow)
			: 0;
	const hidden = Math.max(0, files.length - shown.length) + overflow;
	return {
		items: shown.map((file) => ({
			path: file.path,
			event: typeof file.event === "string" ? file.event : "",
			eventLabel:
				typeof file.event === "string" ? (RUN_FILE_EVENT_LABELS[file.event] ?? "") : "",
		})),
		hidden,
	};
}

/**
 * 运行记录的触发决策可视化文案（#740 第五十八轮 F3/F5）。
 *
 * 老记录没有 `trigger.decision` → 返回 undefined（不编造：界面据此区分
 * 「早于决策可视化」与「有决策可展示」）。
 *
 * @returns {{line: string, mergedPending: number}|undefined}
 */
export function runDecisionSummary(run) {
	const trigger =
		isPlainObject(run?.trigger) && run.trigger.type === "file" ? run.trigger : undefined;
	const decision = isPlainObject(trigger?.decision) ? trigger.decision : undefined;
	if (decision === undefined) return undefined;
	const parts = [];
	if (decision.action === "run") parts.push("文件变化触发");
	const mergedPending =
		typeof decision.mergedPending === "number" && decision.mergedPending > 0
			? Math.trunc(decision.mergedPending)
			: typeof decision.carryPending === "number" && decision.carryPending > 0
				? Math.trunc(decision.carryPending)
				: 0;
	if (mergedPending > 0) parts.push(`含待跑放行 ${mergedPending} 个`);
	/* #742 第五十九轮 F2：触发时刻的冷却剩余（上次运行后未到冷却点的场景）。 */
	const cooldownSeconds =
		typeof decision.cooldownSeconds === "number" && decision.cooldownSeconds > 0
			? Math.trunc(decision.cooldownSeconds)
			: 0;
	if (cooldownSeconds > 0) parts.push(`冷却剩余 ${cooldownSeconds} 秒`);
	if (parts.length === 0) return undefined;
	return { line: parts.join(" · "), mergedPending, cooldownSeconds };
}

/**
 * 任务最近一次「文件变化」触发涉及的文件数（卡片 meta 用）。
 * 没有文件触发记录时返回 undefined（不显示 0，避免和「从未触发」混淆）。
 */
export function lastFileTriggerFileCount(runs) {
	if (!Array.isArray(runs)) return undefined;
	const sorted = [...runs].sort(
		(a, b) => (typeof b?.startedAt === "number" ? b.startedAt : 0) - (typeof a?.startedAt === "number" ? a.startedAt : 0),
	);
	const run = sorted.find(
		(entry) => isPlainObject(entry?.trigger) && entry.trigger.type === "file",
	);
	if (run === undefined) return undefined;
	const files = Array.isArray(run.trigger.files) ? run.trigger.files : [];
	const overflow =
		typeof run.trigger.overflow === "number" && Number.isFinite(run.trigger.overflow)
			? Math.max(0, Math.trunc(run.trigger.overflow))
			: 0;
	return files.length + overflow;
}
