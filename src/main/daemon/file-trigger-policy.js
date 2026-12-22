/**
 * 「文件触发器」—— 把「工作区里哪个文件变了」收敛成「这次该不该跑」。
 *
 * ## 为什么是独立模块（与 watch-policy.js 同一套理由）
 *
 * `session-files.js` 在模块顶层就 `requireParentPort()` 并 `loadResources()`，
 * 在 Electron utilityProcess 之外根本 import 不了 —— 把匹配策略放那里等于放弃单测。
 * 这里**不 import Electron**（只碰 `node:path` / `node:fs` 的同步只读调用），
 * 于是 vitest 能直接 import 这个模块，把判定顺序、忽略规则、冷却与限流一路钉死。
 *
 * ## 这个模块要解决的真问题
 *
 * `fs.watch` 只会告诉你「某个路径变了」，它不知道这个事件该不该让一场无人值守
 * 会话跑起来。判断错的方向有两条，**两条都会静默发生**：
 *
 *  - 放行太多：编辑器保存一次触发十次、Agent 自己写的文件又触发自己（自触发风暴）、
 *    临时文件与 Office 锁文件被当成正文；
 *  - 放行太少：扩展名大小写、`reports-old/` 被 `reports` 前缀误伤、删除事件因为
 *    文件已经不存在而被整批丢掉。
 *
 * 所以判定收敛成**一个纯函数**（`matchFileEvent`），状态显式传入 ——
 * 同一批事件在任何时候重放，结论必须一致。
 *
 * ## 判定顺序（固定，改顺序等于改语义）
 *
 *   1. 平台支持（只有 win32 / darwin）+ 配置形状
 *   2. `now` 与 state 形状
 *   3. 路径边界：必须相对、resolve 后仍在任务工作目录内、不跟随符号链接
 *      （删除事件的文件已经不存在，按**父目录**检查）
 *   4. 事件类型在 `events` 内
 *   5. 扩展名命中（空数组放行）
 *   6. 忽略规则（依赖目录 / Office 锁文件 / 临时文件 / 点开头）
 *   7. 运行中 → `defer`，合并成**一次**待跑
 *   8. 冷却期 → `drop`（带剩余秒数）
 *   9. 每小时窗口 → 重置或 `drop`
 *  10. 否则 `run`
 *
 * ## 去抖去哪了
 *
 * 去抖（`debounceMs`）在 service 层：事件先合并成一批，再调用本模块。
 * 本模块一次只回答「这一批该不该跑」，保持纯函数可测 —— 把定时器塞进来
 * 会让每条用例都要等真实时间。
 *
 * 状态是**可序列化**的，service 把它存在内存/运行记录里：
 *
 *   { lastRunAt, runStartedAt, pendingFiles, pendingOverflow, windowStart, windowCount }
 *
 * `reason` 是**稳定的机器码**（进运行记录、便于断言），`message` 是给人看的中文说明。
 * 两者都返回：只给码，用户在运行记录里看到的是 `cooldown` 这种天书；
 * 只给句子，调用方又没法据此分支。
 */
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { lstatSync, readdirSync, realpathSync } from "node:fs";

/** 三个触发动作。`defer` = 这次不跑，但文件并入下一次待跑。 */
const FILE_TRIGGER_ACTIONS = Object.freeze(["run", "defer", "drop"]);

/** 能监听的事件类型（`fs.watch` 的 rename/change 归并后的语义）。 */
const FILE_TRIGGER_EVENTS = Object.freeze(["create", "modify", "delete"]);

/**
 * 支持递归监听的平台。**Linux 不在内**：`fs.watch({recursive:true})` 在 Linux 上
 * 不可用，保存时明确拒绝比「装上了却收不到事件」诚实。
 */
const FILE_TRIGGER_PLATFORMS = Object.freeze(["win32", "darwin"]);

/** 各数值字段的范围。改范围就是改语义，单测按这些常量断言。 */
const FILE_TRIGGER_LIMITS = Object.freeze({
	debounceMs: Object.freeze({ min: 500, max: 60000 }),
	cooldownMs: Object.freeze({ min: 0, max: 86400000 }),
	maxRunsPerHour: Object.freeze({ min: 1, max: 60 }),
});

/** 扩展名列表最多几项 —— 再多应该去调目录，不是在表单里堆一屏。 */
const FILE_TRIGGER_MAX_EXTENSIONS = 16;

/** 待跑文件列表的上限（去重后）。超出只计数，不静默丢。 */
const FILE_TRIGGER_MAX_PENDING = 50;

/** 「预览匹配」默认最多返回多少个文件（界面列表长度）。 */
const FILE_TRIGGER_PREVIEW_LIMIT = 20;

/** 「预览匹配」遍历的最大目录深度（相对监视目录，根目录算 0）。 */
const FILE_TRIGGER_PREVIEW_MAX_DEPTH = 8;

/** 每小时窗口的长度。 */
const FILE_TRIGGER_HOUR_MS = 3600000;

/** 缺省配置。**老任务没有 fileTrigger**，这里的值只在新建文件任务时补齐。 */
const DEFAULT_FILE_TRIGGER = Object.freeze({
	dir: ".",
	events: Object.freeze(["create", "modify"]),
	extensions: Object.freeze([]),
	debounceMs: 2000,
	cooldownMs: 60000,
	maxRunsPerHour: 6,
});

/**
 * 依赖目录：这些目录下的任何变化都不是「用户的文件」。
 * 按**路径段精确匹配**（大小写不敏感），不按字符串前缀 ——
 * 否则 `node_modules-old/` 会被 `node_modules` 误伤。
 */
const IGNORED_DIRECTORIES = Object.freeze([
	".git",
	"node_modules",
	".zerowork",
	"out",
	"release",
	"artifacts",
]);

/** 临时文件后缀（小写比较）。 */
const IGNORED_SUFFIXES = Object.freeze([".tmp", ".swp"]);

/** 事件类型 → 提示词里给人看的说法。 */
const FILE_TRIGGER_EVENT_LABELS = Object.freeze({
	create: "新建",
	modify: "修改",
	delete: "删除",
});

/** 稳定的 reason 码。 */
const FILE_TRIGGER_REASONS = Object.freeze({
	PLATFORM_UNSUPPORTED: "platform-unsupported",
	MISSING: "missing",
	INVALID_CONFIG: "invalid-config",
	CWD_INVALID: "cwd-invalid",
	DIR_INVALID: "dir-invalid",
	DIR_OUTSIDE: "dir-outside",
	DIR_MISSING: "dir-missing",
	DIR_UNREADABLE: "dir-unreadable",
	EVENTS_INVALID: "events-invalid",
	EXTENSIONS_INVALID: "extensions-invalid",
	NUMBER_INVALID: "number-invalid",
	INVALID_STATE: "invalid-state",
	INVALID_EVENT: "invalid-event",
	PATH_ABSOLUTE: "path-absolute",
	PATH_OUTSIDE: "path-outside",
	PATH_SYMLINK: "path-symlink",
	PATH_UNREADABLE: "path-unreadable",
	EVENT_TYPE: "event-type",
	EXTENSION: "extension",
	IGNORED_DIRECTORY: "ignored-directory",
	IGNORED_LOCK_FILE: "ignored-lock-file",
	IGNORED_TEMP_FILE: "ignored-temp-file",
	IGNORED_HIDDEN_FILE: "ignored-hidden-file",
	RUNNING: "running",
	COOLDOWN: "cooldown",
	HOURLY_LIMIT: "hourly-limit",
	NO_PENDING: "no-pending",
});

function isPlainObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(reason, message) {
	return { ok: false, reason, message };
}

/** 一条空白状态（`runStartedAt === 0` 表示当前没有运行中的会话）。 */
function emptyFileTriggerState() {
	return {
		lastRunAt: 0,
		runStartedAt: 0,
		pendingFiles: [],
		pendingOverflow: 0,
		windowStart: 0,
		windowCount: 0,
	};
}

/** `target` 是否在 `base` 之内（含自身）。按路径段比，不做字符串前缀。 */
function isInsidePath(base, target) {
	if (target === base) return true;
	const prefix = base.endsWith(sep) ? base : `${base}${sep}`;
	return target.startsWith(prefix);
}

/** `realpathSync` 的容错版本：不存在/不可读时返回 undefined。 */
function realpathOf(path) {
	try {
		return realpathSync(path);
	} catch {
		return undefined;
	}
}

/**
 * 最近的**存在**祖先的真实路径。
 *
 * 删除事件发生的那一刻，文件已经不在了 —— `realpathSync(eventPath)` 一定抛
 * ENOENT。但它的父目录还在，那才是「这个路径有没有跑出工作目录」能够回答的
 * 东西。整个祖先链都不存在时返回 undefined（调用方按不可读处理）。
 */
function nearestExistingAncestor(path) {
	let current = path;
	for (;;) {
		const real = realpathOf(current);
		if (real !== undefined) return real;
		const parent = dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

/** 把触发器的原始写法收敛成缺省值补齐的规范形态；非法时给出字段级原因。 */
function validateFileTrigger({ cwd, fileTrigger, platform = process.platform } = {}) {
	// ── 平台 ────────────────────────────────────────────────────────
	if (!FILE_TRIGGER_PLATFORMS.includes(platform)) {
		return fail(
			FILE_TRIGGER_REASONS.PLATFORM_UNSUPPORTED,
			`文件触发器目前只在 Windows 与 macOS 上可用（当前平台：${platform}）。` +
				"Linux 的 fs.watch 不支持递归监听，与其「装上了却收不到事件」，不如明确拒绝。",
		);
	}

	// ── 形状 ────────────────────────────────────────────────────────
	if (fileTrigger === undefined || fileTrigger === null) {
		return fail(
			FILE_TRIGGER_REASONS.MISSING,
			'trigger 为 "file" 时必须提供 fileTrigger（至少要有 dir 与 events）。',
		);
	}
	if (!isPlainObject(fileTrigger)) {
		return fail(FILE_TRIGGER_REASONS.INVALID_CONFIG, "fileTrigger 必须是一个对象");
	}
	if (typeof cwd !== "string" || cwd.trim() === "") {
		return fail(
			FILE_TRIGGER_REASONS.CWD_INVALID,
			"文件触发器需要任务的工作目录（cwd）：监视目录是相对它解析的。",
		);
	}

	// ── 目录：相对、不越界、不借符号链接跑出去 ──────────────────────
	const rawDir = fileTrigger.dir === undefined ? DEFAULT_FILE_TRIGGER.dir : fileTrigger.dir;
	if (typeof rawDir !== "string" || rawDir.trim() === "") {
		return fail(
			FILE_TRIGGER_REASONS.DIR_INVALID,
			"fileTrigger.dir 必须是非空字符串（相对任务工作目录，默认 \".\" 表示整个工作目录）。",
		);
	}
	const dirText = rawDir.trim();
	if (isAbsolute(dirText)) {
		return fail(
			FILE_TRIGGER_REASONS.DIR_INVALID,
			`fileTrigger.dir 必须相对任务工作目录，不能用绝对路径：${dirText}`,
		);
	}
	/*
	 * 自己按路径段走一遍，不直接 `resolve` —— `resolve('/')` 会把 `..` 在根上
	 * 悄悄吸收掉（`resolve('/', '../secrets')` 得 `/secrets`），越界就查不出来了。
	 * 遇到 `..` 弹栈、栈空即说明它在往上跑出工作目录（与 watch-policy.js 同款）。
	 */
	const segments = [];
	let escaped = false;
	for (const segment of dirText.replace(/\\/gu, "/").split("/")) {
		if (segment === "" || segment === ".") continue;
		if (segment === "..") {
			if (segments.length === 0) {
				escaped = true;
				break;
			}
			segments.pop();
			continue;
		}
		segments.push(segment);
	}
	if (escaped) {
		return fail(
			FILE_TRIGGER_REASONS.DIR_OUTSIDE,
			`fileTrigger.dir 不能跑到任务工作目录之外：${dirText}`,
		);
	}
	const dir = segments.length === 0 ? "." : segments.join("/");

	/*
	 * 符号链接：目录**存在**时用真实路径再核一次边界。
	 * 只做 `resolve` 的话，`cwd/link -> /etc` 会被当成工作目录内的普通子目录；
	 * 而监视它的效果是「整个 /etc 的变动都能触发任务」。目录还不存在时跳过
	 * （保存时允许先建任务、后建目录），运行时由 matchFileEvent 兜住。
	 */
	const absoluteCwd = resolve(cwd);
	const absoluteDir = resolve(absoluteCwd, dir);
	const realCwd = realpathOf(absoluteCwd);
	if (realCwd !== undefined) {
		let realDir;
		try {
			realDir = realpathSync(absoluteDir);
		} catch (error) {
			if (error?.code !== "ENOENT") {
				return fail(
					FILE_TRIGGER_REASONS.DIR_UNREADABLE,
					`无法读取 fileTrigger.dir（${dirText}）：${error?.message ?? String(error)}`,
				);
			}
			realDir = undefined;
		}
		if (realDir !== undefined && !isInsidePath(realCwd, realDir)) {
			return fail(
				FILE_TRIGGER_REASONS.DIR_OUTSIDE,
				`fileTrigger.dir 经符号链接解析后落在任务工作目录之外：${dirText} -> ${realDir}`,
			);
		}
	}

	// ── 事件类型 ────────────────────────────────────────────────────
	const rawEvents = fileTrigger.events === undefined ? DEFAULT_FILE_TRIGGER.events : fileTrigger.events;
	if (!Array.isArray(rawEvents) || rawEvents.length === 0) {
		return fail(
			FILE_TRIGGER_REASONS.EVENTS_INVALID,
			"fileTrigger.events 必须是非空数组，至少包含 create、modify、delete 之一。",
		);
	}
	const events = [];
	for (const item of rawEvents) {
		if (typeof item !== "string" || !FILE_TRIGGER_EVENTS.includes(item)) {
			return fail(
				FILE_TRIGGER_REASONS.EVENTS_INVALID,
				`fileTrigger.events 只能包含 create、modify、delete（收到：${String(item)}）`,
			);
		}
		if (!events.includes(item)) events.push(item);
	}

	// ── 扩展名 ──────────────────────────────────────────────────────
	const rawExtensions =
		fileTrigger.extensions === undefined ? DEFAULT_FILE_TRIGGER.extensions : fileTrigger.extensions;
	if (!Array.isArray(rawExtensions)) {
		return fail(
			FILE_TRIGGER_REASONS.EXTENSIONS_INVALID,
			"fileTrigger.extensions 必须是数组（空数组表示所有非忽略文件）。",
		);
	}
	if (rawExtensions.length > FILE_TRIGGER_MAX_EXTENSIONS) {
		return fail(
			FILE_TRIGGER_REASONS.EXTENSIONS_INVALID,
			`fileTrigger.extensions 最多 ${FILE_TRIGGER_MAX_EXTENSIONS} 项（收到 ${rawExtensions.length} 项）。`,
		);
	}
	const extensions = [];
	for (const item of rawExtensions) {
		if (typeof item !== "string") {
			return fail(
				FILE_TRIGGER_REASONS.EXTENSIONS_INVALID,
				"fileTrigger.extensions 里只能放扩展名字符串（如 .docx）。",
			);
		}
		const value = item.trim().toLowerCase();
		if (!/^\.[a-z0-9]+$/u.test(value)) {
			return fail(
				FILE_TRIGGER_REASONS.EXTENSIONS_INVALID,
				`fileTrigger.extensions 的每一项都必须形如 .docx（收到：${item}）`,
			);
		}
		if (!extensions.includes(value)) extensions.push(value);
	}

	// ── 数值 ────────────────────────────────────────────────────────
	const numbers = {};
	for (const [field, limits] of Object.entries(FILE_TRIGGER_LIMITS)) {
		const raw = fileTrigger[field];
		if (raw === undefined) {
			numbers[field] = DEFAULT_FILE_TRIGGER[field];
			continue;
		}
		if (typeof raw !== "number" || !Number.isInteger(raw) || raw < limits.min || raw > limits.max) {
			return fail(
				FILE_TRIGGER_REASONS.NUMBER_INVALID,
				`fileTrigger.${field} 必须是 ${limits.min}–${limits.max} 之间的整数（收到：${String(raw)}）`,
			);
		}
		numbers[field] = raw;
	}

	return {
		ok: true,
		value: {
			dir,
			events,
			extensions,
			debounceMs: numbers.debounceMs,
			cooldownMs: numbers.cooldownMs,
			maxRunsPerHour: numbers.maxRunsPerHour,
		},
	};
}

/**
 * 把调用方传进来的状态收敛成可安全使用的副本。
 * 形状不对**不是崩溃**，而是「这次事件没法判定」—— 返回 `ok:false` 由调用方 drop。
 */
function normalizeState(raw) {
	if (raw === undefined || raw === null) return { ok: true, state: emptyFileTriggerState() };
	if (!isPlainObject(raw)) return fail(FILE_TRIGGER_REASONS.INVALID_STATE, "触发器状态必须是一个对象");

	for (const field of ["lastRunAt", "runStartedAt", "windowStart", "windowCount", "pendingOverflow"]) {
		const value = raw[field];
		if (value === undefined) continue;
		if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
			return fail(FILE_TRIGGER_REASONS.INVALID_STATE, `触发器状态的 ${field} 必须是非负数字`);
		}
	}

	const rawPending = raw.pendingFiles === undefined ? [] : raw.pendingFiles;
	if (!Array.isArray(rawPending)) {
		return fail(FILE_TRIGGER_REASONS.INVALID_STATE, "触发器状态的 pendingFiles 必须是数组");
	}
	const pendingFiles = [];
	let pendingOverflow =
		typeof raw.pendingOverflow === "number" ? raw.pendingOverflow : 0;
	for (const item of rawPending) {
		if (
			!isPlainObject(item) ||
			typeof item.path !== "string" ||
			item.path === "" ||
			typeof item.event !== "string"
		) {
			return fail(
				FILE_TRIGGER_REASONS.INVALID_STATE,
				"触发器状态的 pendingFiles 里每一项都必须是 { path, event }",
			);
		}
		// 去重但保序：同一文件反复保存只留一条（事件取最后一次）
		const existing = pendingFiles.findIndex((entry) => entry.path === item.path);
		if (existing >= 0) {
			pendingFiles[existing] = { path: item.path, event: item.event };
			continue;
		}
		if (pendingFiles.length >= FILE_TRIGGER_MAX_PENDING) {
			pendingOverflow += 1;
			continue;
		}
		pendingFiles.push({ path: item.path, event: item.event });
	}

	return {
		ok: true,
		state: {
			lastRunAt: typeof raw.lastRunAt === "number" ? raw.lastRunAt : 0,
			runStartedAt: typeof raw.runStartedAt === "number" ? raw.runStartedAt : 0,
			pendingFiles,
			pendingOverflow,
			windowStart: typeof raw.windowStart === "number" ? raw.windowStart : 0,
			windowCount: typeof raw.windowCount === "number" ? raw.windowCount : 0,
		},
	};
}

/** 把一条事件并入待跑列表：同路径覆盖、超出上限只计数。 */
function mergePending(state, file) {
	const pendingFiles = state.pendingFiles.map((entry) => ({ ...entry }));
	let pendingOverflow = state.pendingOverflow;
	const existing = pendingFiles.findIndex((entry) => entry.path === file.path);
	if (existing >= 0) {
		pendingFiles[existing] = { ...file };
		return { pendingFiles, pendingOverflow };
	}
	if (pendingFiles.length >= FILE_TRIGGER_MAX_PENDING) {
		pendingOverflow += 1;
		return { pendingFiles, pendingOverflow };
	}
	pendingFiles.push({ ...file });
	return { pendingFiles, pendingOverflow };
}

/** 每小时窗口：过期（或时钟回拨）就重置。返回新对象，不改入参。 */
function rollWindow(state, now) {
	if (
		state.windowStart === 0 ||
		now < state.windowStart ||
		now - state.windowStart >= FILE_TRIGGER_HOUR_MS
	) {
		return { ...state, windowStart: now, windowCount: 0 };
	}
	return state;
}

/**
 * 冷却还剩多少毫秒（0 = 已过冷却）。从未运行过（lastRunAt === 0）等于没有冷却。
 *
 * 口径是**两次运行开始时刻之间的最小间隔**，不是「运行结束后再等」——
 * 长跑任务结束后若已超过冷却间隔，下一批事件会立即得到机会；自触发风暴由
 * 运行中合并 + 每小时上限共同兜底（见 file-trigger-policy 文件头）。
 */
function cooldownRemainingMs(state, cooldownMs, now) {
	if (state.lastRunAt === 0) return 0;
	if (now < state.lastRunAt) return cooldownMs;
	return Math.max(0, cooldownMs - (now - state.lastRunAt));
}

/** 统一构造 drop 结果 —— 每种 drop 都要能说清「为什么这次没跑」。 */
function drop(reason, message, nextState) {
	return { action: "drop", reason, message, nextState };
}

/**
 * 路径边界与符号链接检查。通过时返回**相对工作目录**的路径（`/` 分隔），
 * 失败时给出 reason + 可读原因。
 *
 * **入参 `path` 是相对「监视目录」的写法**（`fs.watch` 的 filename 就是这个口径）；
 * 返回的 `path` 则是相对任务工作目录的 —— 界面与运行记录统一用后者。
 *
 * 三条必须同时成立：
 *   1. 事件路径是相对写法（绝对路径说明调用方搞错了参照系）；
 *   2. `resolve` 之后仍在工作目录内（`..` 越界在这里被拦下）；
 *   3. 真实路径（realpath）仍在工作目录的真实路径内 —— 这一条才防得住
 *      「父目录是符号链接」的绕过。删除事件的文件已不存在，退而检查父目录。
 */
function checkEventPath(cwd, dir, path) {
	const absoluteCwd = resolve(cwd);
	if (isAbsolute(path)) {
		return fail(
			FILE_TRIGGER_REASONS.PATH_ABSOLUTE,
			`文件事件的路径必须是相对任务工作目录的写法，收到绝对路径：${path}`,
		);
	}

	const absolute = resolve(absoluteCwd, dir, path);
	const pathFromCwd = relative(absoluteCwd, absolute).split(sep).join("/");
	if (pathFromCwd === "" || pathFromCwd === ".." || pathFromCwd.startsWith("../")) {
		return fail(
			FILE_TRIGGER_REASONS.PATH_OUTSIDE,
			`文件事件的路径落在任务工作目录之外：${path}`,
		);
	}

	let stats;
	try {
		stats = lstatSync(absolute);
	} catch (error) {
		if (error?.code !== "ENOENT") {
			return fail(
				FILE_TRIGGER_REASONS.PATH_UNREADABLE,
				`无法检查文件路径 ${path}：${error?.message ?? String(error)}`,
			);
		}
		stats = undefined;
	}
	if (stats !== undefined && stats.isSymbolicLink()) {
		// 不跟随：符号链接可以被指向工作目录之外，而事件里只带着链接自己的路径
		return fail(
			FILE_TRIGGER_REASONS.PATH_SYMLINK,
			`文件事件的路径是符号链接，已忽略：${path}`,
		);
	}

	const realCwd = realpathOf(absoluteCwd);
	const probe = stats === undefined ? nearestExistingAncestor(dirname(absolute)) : realpathOf(absolute);
	if (realCwd === undefined || probe === undefined) {
		return fail(
			FILE_TRIGGER_REASONS.PATH_UNREADABLE,
			`无法解析文件事件的真实路径：${path}`,
		);
	}
	if (!isInsidePath(realCwd, probe)) {
		return fail(
			FILE_TRIGGER_REASONS.PATH_OUTSIDE,
			`文件事件的路径经符号链接解析后落在任务工作目录之外：${path}`,
		);
	}

	return { ok: true, path: pathFromCwd };
}

/**
 * 忽略规则。返回 reason 码与可读说明；不忽略时返回 undefined。
 *
 * 只看路径与文件名，**不读正文、不看大小** —— 这条边界保证「匹配」不会
 * 变成一次意外的文件读取（无人值守下读什么都是要记账的）。
 */
function ignoredPath(pathFromCwd) {
	const segments = pathFromCwd.split("/");
	const name = segments.pop() ?? "";
	const lowerName = name.toLowerCase();

	// 依赖目录：任一路径段命中即忽略（大小写不敏感，Windows 上尤其需要）
	for (const segment of segments) {
		if (IGNORED_DIRECTORIES.includes(segment.toLowerCase())) {
			return {
				reason: FILE_TRIGGER_REASONS.IGNORED_DIRECTORY,
				message: `路径落在依赖目录 ${segment}/ 里，已忽略：${pathFromCwd}`,
			};
		}
	}

	// Office 锁文件：`~$报告.docx` 是 Word 打开文档时留下的，不是正文
	if (name.startsWith("~$")) {
		return {
			reason: FILE_TRIGGER_REASONS.IGNORED_LOCK_FILE,
			message: `Office 锁文件不会触发任务，已忽略：${pathFromCwd}`,
		};
	}
	if (IGNORED_SUFFIXES.some((suffix) => lowerName.endsWith(suffix))) {
		return {
			reason: FILE_TRIGGER_REASONS.IGNORED_TEMP_FILE,
			message: `临时文件不会触发任务，已忽略：${pathFromCwd}`,
		};
	}
	if (name.startsWith(".")) {
		return {
			reason: FILE_TRIGGER_REASONS.IGNORED_HIDDEN_FILE,
			message: `点开头的隐藏文件不会触发任务，已忽略：${pathFromCwd}`,
		};
	}

	return undefined;
}

/**
 * 一次文件事件该不该让任务跑起来。**纯函数**（路径检查只读文件系统元数据，
 * 不写、不读正文），同一批输入永远得到同一结论。
 *
 * @param {object} input
 * @param {string} input.cwd         任务工作目录（绝对路径）
 * @param {object} input.fileTrigger 原始或已规范化的 fileTrigger
 * @param {{path: string, type: string}} input.event  事件路径（相对**监视目录**，与 fs.watch 的 filename 同口径）与类型
 * @param {object} [input.state]     上一次的触发器状态（可序列化）
 * @param {number} input.now         当前时间戳（毫秒）
 * @param {string} [input.platform]  平台（默认 process.platform，测试可注入）
 * @returns {{action: "run"|"defer"|"drop", reason?: string, message?: string,
 *            files?: Array<{path: string, event: string}>, nextState: object}}
 */
function matchFileEvent({ cwd, fileTrigger, event, state, now, platform = process.platform } = {}) {
	// 1. 平台 + 配置形状
	const config = validateFileTrigger({ cwd, fileTrigger, platform });
	if (!config.ok) return drop(config.reason, config.message, emptyFileTriggerState());

	// 2. now 与 state 形状
	const normalized = normalizeState(state);
	if (!normalized.ok) {
		return drop(normalized.reason, normalized.message, emptyFileTriggerState());
	}
	const current = normalized.state;
	if (typeof now !== "number" || !Number.isFinite(now) || now < 0) {
		return drop(
			FILE_TRIGGER_REASONS.INVALID_STATE,
			"当前时间不是合法的时间戳（毫秒）",
			current,
		);
	}

	// 3. 事件形状与路径边界
	if (!isPlainObject(event) || typeof event.path !== "string" || typeof event.type !== "string") {
		return drop(
			FILE_TRIGGER_REASONS.INVALID_EVENT,
			"文件事件必须是 { path, type }，path 为相对路径字符串，type 为 create/modify/delete 之一",
			current,
		);
	}
	if (!FILE_TRIGGER_EVENTS.includes(event.type)) {
		return drop(
			FILE_TRIGGER_REASONS.INVALID_EVENT,
			`文件事件的类型只能是 create、modify、delete（收到：${event.type}）`,
			current,
		);
	}
	const pathCheck = checkEventPath(cwd, config.value.dir, event.path);
	if (!pathCheck.ok) return drop(pathCheck.reason, pathCheck.message, current);
	const pathFromCwd = pathCheck.path;

	// 4. 事件类型
	if (!config.value.events.includes(event.type)) {
		return drop(
			FILE_TRIGGER_REASONS.EVENT_TYPE,
			`事件类型 ${event.type} 不在任务监听的类型（${config.value.events.join("、")}）里：${pathFromCwd}`,
			current,
		);
	}

	// 5. 扩展名
	const extension = extname(pathFromCwd).toLowerCase();
	if (config.value.extensions.length > 0 && !config.value.extensions.includes(extension)) {
		return drop(
			FILE_TRIGGER_REASONS.EXTENSION,
			`扩展名 ${extension === "" ? "（无）" : extension} 不在任务监听的扩展名（${config.value.extensions.join("、")}）里：${pathFromCwd}`,
			current,
		);
	}

	// 6. 忽略规则
	const ignored = ignoredPath(pathFromCwd);
	if (ignored !== undefined) return drop(ignored.reason, ignored.message, current);

	// 7. 运行中：合并成**一次**待跑，不排队 N 次
	if (current.runStartedAt > 0) {
		const merged = mergePending(current, { path: pathFromCwd, event: event.type });
		const overflowNote =
			merged.pendingOverflow > 0 ? `，另有 ${merged.pendingOverflow} 个未列出` : "";
		return {
			action: "defer",
			reason: FILE_TRIGGER_REASONS.RUNNING,
			message: `任务正在运行，${pathFromCwd} 并入下一次待跑（当前合并 ${merged.pendingFiles.length} 个文件${overflowNote}）。`,
			files: merged.pendingFiles,
			nextState: { ...current, ...merged },
		};
	}

	// 8. 冷却
	const remainingMs = cooldownRemainingMs(current, config.value.cooldownMs, now);
	if (remainingMs > 0) {
		return drop(
			FILE_TRIGGER_REASONS.COOLDOWN,
			`距离上次运行还不到冷却时间，还有 ${Math.ceil(remainingMs / 1000)} 秒；${pathFromCwd} 未触发。`,
			current,
		);
	}

	// 9. 每小时窗口
	const rolled = rollWindow(current, now);
	if (rolled.windowCount >= config.value.maxRunsPerHour) {
		const resetSeconds = Math.max(
			0,
			Math.ceil((FILE_TRIGGER_HOUR_MS - (now - rolled.windowStart)) / 1000),
		);
		return drop(
			FILE_TRIGGER_REASONS.HOURLY_LIMIT,
			`本小时已运行 ${rolled.windowCount} 次，达到上限 ${config.value.maxRunsPerHour} 次；${resetSeconds} 秒后窗口重置，${pathFromCwd} 未触发。`,
			rolled,
		);
	}

	// 10. 放行
	return {
		action: "run",
		files: [{ path: pathFromCwd, event: event.type }],
		nextState: {
			...rolled,
			lastRunAt: now,
			runStartedAt: now,
			pendingFiles: [],
			pendingOverflow: 0,
			windowCount: rolled.windowCount + 1,
		},
	};
}

/**
 * 一次运行结束后收尾：清掉「运行中」，决定等待中的文件何时跑。
 *
 * 自触发（Agent 在运行中写了自己的监视目录）的完整闭环：
 * 运行中 `matchFileEvent` 只 `defer` 合并；运行结束后到这里，**冷却过了才**放行
 * 一次。这样「一次运行写 20 个文件」不会变成 20 次连锁运行。
 *
 * @param {object} state 触发器状态
 * @param {object} [options]
 * @param {number} options.at             运行结束时间戳
 * @param {number} [options.cooldownMs]   冷却毫秒数（与 fileTrigger 同源）
 * @param {number} [options.maxRunsPerHour]
 * @returns {{action: "run"|"defer"|"drop", reason?: string, message?: string,
 *            files?: Array<{path: string, event: string}>, nextState: object}}
 */
function completeRun(
	state,
	{ at, cooldownMs = DEFAULT_FILE_TRIGGER.cooldownMs, maxRunsPerHour = DEFAULT_FILE_TRIGGER.maxRunsPerHour } = {},
) {
	const normalized = normalizeState(state);
	if (!normalized.ok) {
		return {
			action: "drop",
			reason: normalized.reason,
			message: normalized.message,
			files: [],
			nextState: emptyFileTriggerState(),
		};
	}
	if (typeof at !== "number" || !Number.isFinite(at) || at < 0) {
		return {
			action: "drop",
			reason: FILE_TRIGGER_REASONS.INVALID_STATE,
			message: "运行结束时间不是合法的时间戳（毫秒）",
			files: [],
			nextState: normalized.state,
		};
	}

	// 运行中标记必须无条件清掉 —— 否则一次异常退出会让任务永远不再触发
	const cleared = { ...normalized.state, runStartedAt: 0 };
	if (cleared.pendingFiles.length === 0) {
		return {
			action: "drop",
			reason: FILE_TRIGGER_REASONS.NO_PENDING,
			message: "这次运行结束了，没有等待触发的文件。",
			files: [],
			nextState: cleared,
		};
	}

	const remainingMs = cooldownRemainingMs(cleared, cooldownMs, at);
	if (remainingMs > 0) {
		return {
			action: "defer",
			reason: FILE_TRIGGER_REASONS.COOLDOWN,
			message: `还有 ${Math.ceil(remainingMs / 1000)} 秒冷却，${cleared.pendingFiles.length} 个文件继续等待。`,
			files: [...cleared.pendingFiles],
			nextState: cleared,
		};
	}

	const rolled = rollWindow(cleared, at);
	const pendingFiles = [...rolled.pendingFiles];
	if (rolled.windowCount >= maxRunsPerHour) {
		const resetSeconds = Math.max(
			0,
			Math.ceil((FILE_TRIGGER_HOUR_MS - (at - rolled.windowStart)) / 1000),
		);
		return {
			action: "drop",
			reason: FILE_TRIGGER_REASONS.HOURLY_LIMIT,
			message: `本小时已运行 ${rolled.windowCount} 次，达到上限 ${maxRunsPerHour} 次；等待中的 ${pendingFiles.length} 个文件被丢弃，${resetSeconds} 秒后窗口重置。`,
			files: pendingFiles,
			nextState: { ...rolled, pendingFiles: [], pendingOverflow: 0 },
		};
	}

	return {
		action: "run",
		files: pendingFiles,
		nextState: {
			...rolled,
			lastRunAt: at,
			runStartedAt: at,
			pendingFiles: [],
			pendingOverflow: 0,
			windowCount: rolled.windowCount + 1,
		},
	};
}

/**
 * 预览「当前配置会触发哪些文件」—— 纯只读遍历，**不调用 matchFileEvent**。
 *
 * 为什么单独写而不复用 matchFileEvent：预览回答的是「静态匹配面有多大」，
 * 与事件类型、冷却、每小时限流、运行中合并都无关。硬套 matchFileEvent 会
 * 要么需要伪造一条事件（把 create 当 modify 算），要么把冷却状态拖进来
 * （用户刚保存的任务没有状态，预览结果会随上次运行漂移）。
 *
 * 口径与 `matchFileEvent` 的第 3、5、6 步保持一致：
 *   - 配置先过 `validateFileTrigger`（平台、目录边界、符号链接、数值范围）；
 *   - 遍历**不跟随符号链接**（目录与文件链接都跳过）；
 *   - 跳过忽略目录（`.git` / `node_modules` / `.zerowork` / `out` / `release` / `artifacts`）；
 *   - 文件路径再过 `ignoredPath`（锁文件、临时文件、点开头）与扩展名规则；
 *   - 深度上限 8 层，避免一次预览把整棵深层目录树读一遍。
 *
 * `scanned` 是**命中的文件总数**（含被 `limit` 截掉的部分）；`files` 是前
 * `limit` 个（默认 20），`truncated` 表示还有更多。目录不存在/不可读/不是目录
 * 都返回 `{ ok:false, reason, message }`，不静默当成「没有匹配」。
 *
 * @param {object} input
 * @param {string} input.cwd
 * @param {object} input.fileTrigger
 * @param {string} [input.platform]
 * @param {number} [input.limit]
 * @returns {{ok: true, files: string[], scanned: number, truncated: boolean} |
 *           {ok: false, reason: string, message: string}}
 */
function previewMatchingFiles({
	cwd,
	fileTrigger,
	platform = process.platform,
	limit = FILE_TRIGGER_PREVIEW_LIMIT,
} = {}) {
	const config = validateFileTrigger({ cwd, fileTrigger, platform });
	if (!config.ok) return fail(config.reason, config.message);

	const cap =
		Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : FILE_TRIGGER_PREVIEW_LIMIT;
	const absoluteCwd = resolve(cwd);
	const absoluteDir = resolve(absoluteCwd, config.value.dir);

	let rootStats;
	try {
		rootStats = lstatSync(absoluteDir);
	} catch (error) {
		if (error?.code === "ENOENT") {
			return fail(
				FILE_TRIGGER_REASONS.DIR_MISSING,
				`监视目录不存在或已被删除：${config.value.dir}（相对工作目录 ${absoluteCwd}）`,
			);
		}
		return fail(
			FILE_TRIGGER_REASONS.DIR_UNREADABLE,
			`无法读取监视目录 ${config.value.dir}：${error?.message ?? String(error)}`,
		);
	}
	if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
		return fail(
			FILE_TRIGGER_REASONS.DIR_INVALID,
			`监视目录不是普通目录：${config.value.dir}`,
		);
	}

	const files = [];
	let scanned = 0;

	/**
	 * 读一层目录并递归子目录。`depth` 是当前目录相对监视目录的层数（根目录为 0）。
	 * 子目录不可读时跳过（不因某个无权限子目录让整次预览失败），根目录不可读则抛给外层。
	 */
	const walk = (dirPath, relFromCwd, depth) => {
		let entries;
		try {
			entries = readdirSync(dirPath, { withFileTypes: true });
		} catch (error) {
			if (depth === 0) throw error;
			return;
		}
		// 固定顺序：不同文件系统的 readdir 顺序不一致，预览结果必须可复现
		entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const entry of entries) {
			const rel = relFromCwd === "" ? entry.name : `${relFromCwd}/${entry.name}`;
			const absolute = join(dirPath, entry.name);

			let isLink = entry.isSymbolicLink();
			let isDirectory = entry.isDirectory();
			let isFile = entry.isFile();
			if (!isLink && !isDirectory && !isFile) {
				// 某些文件系统不提供 d_type：回退 lstat 判断
				try {
					const stats = lstatSync(absolute);
					isLink = stats.isSymbolicLink();
					isDirectory = stats.isDirectory();
					isFile = stats.isFile();
				} catch {
					continue;
				}
			}
			if (isLink) continue;

			if (isDirectory) {
				if (IGNORED_DIRECTORIES.includes(entry.name.toLowerCase())) continue;
				// 父路径段命中忽略目录（防御性；正常情况下已被上层跳过）
				if (ignoredPath(`${rel}/__probe__`) !== undefined) continue;
				if (depth + 1 >= FILE_TRIGGER_PREVIEW_MAX_DEPTH) continue;
				walk(absolute, rel, depth + 1);
				continue;
			}
			if (!isFile) continue;
			if (depth + 1 > FILE_TRIGGER_PREVIEW_MAX_DEPTH) continue;

			if (ignoredPath(rel) !== undefined) continue;
			const extension = extname(rel).toLowerCase();
			if (config.value.extensions.length > 0 && !config.value.extensions.includes(extension)) {
				continue;
			}
			scanned += 1;
			if (files.length < cap) files.push(rel);
		}
	};

	try {
		// 返回路径一律相对任务工作目录（不是相对监视目录）—— 界面与运行记录同一口径
		walk(absoluteDir, config.value.dir === "." ? "" : config.value.dir, 0);
	} catch (error) {
		return fail(
			FILE_TRIGGER_REASONS.DIR_UNREADABLE,
			`无法读取监视目录 ${config.value.dir}：${error?.message ?? String(error)}`,
		);
	}

	return {
		ok: true,
		files,
		scanned,
		truncated: scanned > files.length,
	};
}

/**
 * 文件触发运行前的提示词自述段。
 *
 * 无人值守会话没有人解释「我为什么跑起来了」：不把触发来源与文件列表写进提示词，
 * 模型只能对着任务原文猜。文件列表**上限 50**（与待跑上限同源），超出时明确写
 * 「另有 N 个文件未列出」—— 静默截断会让模型以为「就这些」。
 *
 * 顺序：先是这次触发的文件（含事件类型），再是任务原文。事件类型给的是
 * create/modify/delete 的中文说法；不认识的类型只列路径，不编一个说法。
 *
 * @param {string} prompt 任务原文
 * @param {Array<{path: string, event: string}>} files 触发文件（相对任务工作目录）
 * @param {number} [overflow] 未列出的文件数（去抖缓冲/待跑合并时产生的溢出）
 * @returns {string}
 */
function buildFileTriggerPrompt(prompt, files, overflow = 0) {
	const list = Array.isArray(files) ? files : [];
	const unique = [];
	const seen = new Set();
	for (const file of list) {
		if (!isPlainObject(file) || typeof file.path !== "string" || file.path === "") continue;
		if (seen.has(file.path)) continue;
		seen.add(file.path);
		unique.push({ path: file.path, event: typeof file.event === "string" ? file.event : "" });
	}
	const shown = unique.slice(0, FILE_TRIGGER_MAX_PENDING);
	const extra = Number.isFinite(overflow) && overflow > 0 ? Math.trunc(overflow) : 0;
	const hidden = unique.length - shown.length + extra;

	const lines = ["[文件变化触发] 以下文件在监视目录中发生变化："];
	for (const file of shown) {
		const label = FILE_TRIGGER_EVENT_LABELS[file.event];
		lines.push(label === undefined ? `- ${file.path}` : `- ${file.path}（${label}）`);
	}
	if (hidden > 0) lines.push(`- 另有 ${hidden} 个文件未列出`);
	lines.push("", `任务指令：${typeof prompt === "string" ? prompt : ""}`);
	return lines.join("\n");
}

export {
	cooldownRemainingMs,
	DEFAULT_FILE_TRIGGER,
	FILE_TRIGGER_ACTIONS,
	FILE_TRIGGER_EVENT_LABELS,
	FILE_TRIGGER_EVENTS,
	FILE_TRIGGER_HOUR_MS,
	FILE_TRIGGER_LIMITS,
	FILE_TRIGGER_MAX_EXTENSIONS,
	FILE_TRIGGER_MAX_PENDING,
	FILE_TRIGGER_PLATFORMS,
	FILE_TRIGGER_PREVIEW_LIMIT,
	FILE_TRIGGER_PREVIEW_MAX_DEPTH,
	FILE_TRIGGER_REASONS,
	IGNORED_DIRECTORIES,
	buildFileTriggerPrompt,
	completeRun,
	emptyFileTriggerState,
	ignoredPath,
	matchFileEvent,
	normalizeState,
	previewMatchingFiles,
	validateFileTrigger,
};
