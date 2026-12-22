/**
 * 「目录监视服务」—— 把 `fs.watch` 的原始事件接成**一次**无人值守运行。
 *
 * ## 为什么单独成一个模块
 *
 * `session-files.js` 在模块顶层就 `requireParentPort()` 并 `loadResources()`，
 * 在 Electron utilityProcess 之外 import 不了 —— 把 watcher 塞进那里等于放弃单测，
 * 而这一层最需要单测的东西恰恰是**时序**：去抖、运行中合并、冷却、重启恢复。
 *
 * 所以依赖全部可注入：
 *
 *   - `watchFactory`：默认 `fs.watch`，测试传假 watcher，事件同步驱动；
 *   - `now`：默认 `Date.now`，测试用固定时间戳，不睡真实时间；
 *   - `platform`：默认 `process.platform`，测试可在任意 CI 平台上断言「不支持」；
 *   - `scheduler`：只要求 `isBusy(taskId)` 与 `triggerFileTask(taskId, files, at, {overflow})`，
 *     测试用假实现记下「跑了几次、带哪些文件」。
 *
 * ## 职责边界（判定不在这一层）
 *
 * 「这条事件该不该跑」**全部**由 `file-trigger-policy.js` 回答。这里只做四件事：
 *
 *   1. 装载/卸载 watcher（按任务启停、目录变化、平台能力）；
 *   2. 把事件按任务去抖成**一批**（同一路径只留最后一次事件类型）；
 *   3. 把一批按顺序喂给 `matchFileEvent`（同一份 state），把 `run` 与合并进来的
 *      `defer` 文件**一次**交给调度器；
 *   4. 把状态持久化到 `task.fileTriggerState`，让 daemon 重启后还能记得冷却与待跑。
 *
 * 判定顺序一旦在这里复制一份，两处就会漂移 —— 这正是本项目反复吃亏的
 * 「参数被接受却不生效」。所以这里**没有**扩展名/忽略规则/冷却的第二次判断。
 *
 * ## 失败形态：任务上留下 `watchState`
 *
 * watcher 起不来、目录被删、平台不支持 —— 都不抛到全局（那会让整个 daemon 挂掉），
 * 而是给任务写 `watchState: { status: "unavailable", reason, message }` 并推 `changed`。
 * 「看着启用了、其实没在监视」是最坏的一种静默，必须让它可见。
 * 恢复由下一次 `syncTask` 负责（保存、启停、daemon 重启），**不做无限重试风暴**。
 */

import { existsSync, statSync, watch as watchDirectory } from "node:fs";
import { join, resolve } from "node:path";
import { triggerTypeOf } from "./automation.js";
import {
	DEFAULT_FILE_TRIGGER,
	FILE_TRIGGER_MAX_PENDING,
	FILE_TRIGGER_PLATFORMS,
	FILE_TRIGGER_REASONS,
	completeRun,
	cooldownRemainingMs,
	emptyFileTriggerState,
	matchFileEvent,
	normalizeState,
	validateFileTrigger,
} from "./file-trigger-policy.js";

/** watcher 失败的原因码（与策略层的原因码同一套命名口径）。 */
const FILE_WATCH_REASONS = Object.freeze({
	...FILE_TRIGGER_REASONS,
	DIR_MISSING: "dir-missing",
	DIR_NOT_DIRECTORY: "dir-not-directory",
	WATCH_ERROR: "watch-error",
	WATCH_START_FAILED: "watch-start-failed",
	INVALID_CONFIG: "invalid-config",
});

/** 调度器暂时收不了（例如刚有一轮在收尾）时，隔多久再试。 */
const RETRY_DELAY_MS = 1000;

/**
 * 平台是否支持递归监听。`validateFileTrigger` 也会拒绝不支持的平台，
 * 这里先判一次是为了**不把「平台不支持」误报成「配置非法」** —— 两者在界面上
 * 是两条不同的提示。
 */
function supportsRecursiveWatch(platform) {
	return FILE_TRIGGER_PLATFORMS.includes(platform);
}

/** 结构化比较：状态是纯数据，序列化一致即视为没变（避免每次 flush 都写盘）。 */
function sameData(a, b) {
	return JSON.stringify(a) === JSON.stringify(b);
}

/** `fs.watch` 的 filename 可能是 Buffer（未指定 encoding 时），统一成字符串。 */
function filenameOf(value) {
	if (typeof value === "string") return value;
	if (Buffer.isBuffer(value)) return value.toString("utf8");
	return "";
}

/**
 * 把待跑文件并进状态。与服务层的「运行队列暂时收不了」同一口径：
 * 同路径覆盖、超上限只计数（`pendingOverflow`），不静默丢。
 */
function mergeFiles(state, files, overflow) {
	const pendingFiles = state.pendingFiles.map((entry) => ({ ...entry }));
	let pendingOverflow = state.pendingOverflow + (Number.isInteger(overflow) && overflow > 0 ? overflow : 0);
	for (const file of files) {
		const existing = pendingFiles.findIndex((entry) => entry.path === file.path);
		if (existing >= 0) {
			pendingFiles[existing] = { ...file };
			continue;
		}
		if (pendingFiles.length >= FILE_TRIGGER_MAX_PENDING) {
			pendingOverflow += 1;
			continue;
		}
		pendingFiles.push({ ...file });
	}
	return { ...state, pendingFiles, pendingOverflow };
}

class FileTriggerService {
	constructor(options = {}) {
		this.options = options;
		/** taskId → { watcher, dir, config, state, buffer, overflow, debounceTimer, retryTimer, debounceMs } */
		this.runtimes = new Map();
		/** filename 为空、事件类型认不出、目录已消失等「没法定位到文件」的事件计数（诊断用）。 */
		this.anonymousEvents = 0;
		this.active = false;
	}

	now() {
		return this.options.now?.() ?? Date.now();
	}

	platform() {
		return this.options.platform ?? process.platform;
	}

	watchFactory() {
		return typeof this.options.watchFactory === "function" ? this.options.watchFactory : watchDirectory;
	}

	report(record) {
		this.options.report?.({ kind: "file_trigger", ...record });
	}

	pushChanged() {
		this.options.push?.({ kind: "changed" });
	}

	/** 诊断信息：看得到「正在监视几个任务」与「多少事件没有文件名」。 */
	stats() {
		return { watching: this.runtimes.size, anonymousEvents: this.anonymousEvents };
	}

	/**
	 * 装载所有**启用且是文件触发**的任务。daemon 启动时调度器之后调用一次。
	 *
	 * `fresh: true`：进程重启后不可能还有运行中的会话，把 `runStartedAt` 清零；
	 * 有残留待跑文件时补一次判定（冷却没过的会重新排定时器）。
	 */
	start() {
		if (this.active) return;
		this.active = true;
		for (const task of this.options.store.list()) {
			if (triggerTypeOf(task) !== "file") continue;
			if (task.status !== "active") continue;
			this.syncTask(task.id, { fresh: true });
		}
	}

	/** 关掉全部 watcher 与定时器。可重复调用。 */
	stop() {
		this.active = false;
		for (const taskId of [...this.runtimes.keys()]) this.unloadTask(taskId);
	}

	/**
	 * 单个任务的重建入口：保存、启停、改目录之后都走这里。
	 * 幂等 —— 先卸掉旧的（watcher + 定时器），再按当前任务状态决定装不装。
	 */
	syncTask(taskId, options = {}) {
		const task = this.options.store.get(taskId);
		this.unloadTask(taskId);
		if (task === undefined) return;
		if (triggerTypeOf(task) !== "file") return;
		// 停用 = 不监视。状态留着，重新启用时冷却与待跑都还在（与「暂停只停自动触发」同口径）。
		if (task.status !== "active") return;

		const platform = this.platform();
		if (!supportsRecursiveWatch(platform)) {
			this.markUnavailable(
				task,
				FILE_WATCH_REASONS.PLATFORM_UNSUPPORTED,
				`文件触发器目前只在 Windows 与 macOS 上可用（当前平台：${platform}）。`,
			);
			return;
		}

		const config = validateFileTrigger({ cwd: task.cwd, fileTrigger: task.fileTrigger, platform });
		if (!config.ok) {
			this.markUnavailable(task, config.reason, config.message);
			return;
		}

		let state = this.readState(task);
		if (options.fresh === true && state.runStartedAt !== 0) {
			state = { ...state, runStartedAt: 0 };
			this.writeState(task, state);
		}

		const dir = resolve(task.cwd, config.value.dir);
		let stats;
		try {
			stats = statSync(dir);
		} catch (error) {
			const missing = error?.code === "ENOENT";
			this.markUnavailable(
				task,
				missing ? FILE_WATCH_REASONS.DIR_MISSING : FILE_WATCH_REASONS.DIR_UNREADABLE,
				missing
					? `监视目录不存在：${dir}。建好目录后保存一次任务即可恢复监视。`
					: `无法读取监视目录 ${dir}：${error?.message ?? String(error)}`,
			);
			return;
		}
		if (!stats.isDirectory()) {
			this.markUnavailable(
				task,
				FILE_WATCH_REASONS.DIR_NOT_DIRECTORY,
				`监视路径不是目录：${dir}`,
			);
			return;
		}

		let watcher;
		try {
			watcher = this.watchFactory()(dir, { recursive: true, persistent: false }, (eventType, filename) => {
				// 旧 watcher 关闭前可能还有迟到的事件：只认当前这一个（否则改目录后
				// 上一次监视的路径会打进新的运行时）。
				if (this.runtimes.get(taskId)?.watcher !== watcher) return;
				this.handleEvent(taskId, eventType, filename);
			});
		} catch (error) {
			this.markUnavailable(
				task,
				FILE_WATCH_REASONS.WATCH_START_FAILED,
				`无法监视目录 ${dir}：${error?.message ?? String(error)}`,
			);
			return;
		}
		if (typeof watcher?.on === "function") {
			watcher.on("error", (error) => this.handleWatcherError(taskId, watcher, error));
		}

		this.runtimes.set(taskId, {
			watcher,
			dir,
			config: config.value,
			state,
			buffer: new Map(),
			overflow: 0,
			debounceTimer: undefined,
			retryTimer: undefined,
			debounceMs:
				typeof this.options.debounceMs === "number"
					? this.options.debounceMs
					: config.value.debounceMs,
		});
		this.clearWatchState(task);

		if (options.fresh === true && state.pendingFiles.length > 0) {
			this.scheduleRetry(taskId, 0);
		}
	}

	/** 删除任务：卸载。状态随任务一起消失，不必单独清。 */
	removeTask(taskId) {
		this.unloadTask(taskId);
	}

	/**
	 * 一轮运行结束（由调度器回调）。**所有**文件任务的运行都会到这里，
	 * 包括手动运行 —— 手动运行也会写监视目录（自触发），运行中的事件必须先合并。
	 *
	 * `completeRun` 负责清「运行中」标记；有待跑文件时，冷却过了才放行一次。
	 */
	handleRunFinished(taskId, at) {
		const task = this.options.store.get(taskId);
		if (task === undefined) return;
		if (triggerTypeOf(task) !== "file") return;
		const finishedAt = typeof at === "number" && Number.isFinite(at) ? at : this.now();

		const runtime = this.runtimes.get(taskId);
		if (runtime === undefined) {
			// 没有 watcher（停用 / 目录不可用）：只清「运行中」标记，不触发、不写别的。
			const state = this.readState(task);
			if (state.runStartedAt !== 0) this.writeState(task, { ...state, runStartedAt: 0 });
			return;
		}

		const config = validateFileTrigger({
			cwd: task.cwd,
			fileTrigger: task.fileTrigger,
			platform: this.platform(),
		});
		const cooldownMs = config.ok ? config.value.cooldownMs : DEFAULT_FILE_TRIGGER.cooldownMs;
		const maxRunsPerHour = config.ok ? config.value.maxRunsPerHour : DEFAULT_FILE_TRIGGER.maxRunsPerHour;
		const pendingOverflow = runtime.state.pendingOverflow;
		const result = completeRun(runtime.state, { at: finishedAt, cooldownMs, maxRunsPerHour });
		this.writeState(task, result.nextState);

		if (result.action === "run") {
			this.report({
				action: "run",
				taskId,
				count: result.files.length,
				message: `运行结束后放行等待中的 ${result.files.length} 个文件。`,
			});
			/* #740 第五十八轮 F5：运行结束后放行——决策带「待跑放行」语义。 */
			this.scheduleDispatch(taskId, result.files, pendingOverflow, { action: "run", carryPending: result.files.length });
			return;
		}
		if (result.action === "defer") {
			// 冷却还没过：等到点再判一次。completeRun 已经把「运行中」清掉。
			const remaining =
				result.nextState.lastRunAt === 0
					? 0
					: Math.max(0, cooldownMs - (finishedAt - result.nextState.lastRunAt));
			this.scheduleRetry(taskId, remaining);
			this.report({ action: "defer", taskId, reason: result.reason, message: result.message });
			return;
		}
		if (result.reason === FILE_TRIGGER_REASONS.HOURLY_LIMIT) {
			this.report({
				action: "drop",
				taskId,
				reason: result.reason,
				message: result.message,
			});
		}
	}

	/* ── 事件 → 一批 ─────────────────────────────────────────────── */

	handleEvent(taskId, eventType, filename) {
		if (!this.active) return;
		const runtime = this.runtimes.get(taskId);
		if (runtime === undefined) return;

		const name = filenameOf(filename);
		if (name === "") {
			// 某些平台在「监视目录本身被删」或批量改名时不给文件名；目录没了一切都该停。
			this.anonymousEvents += 1;
			this.checkDirAlive(taskId);
			return;
		}
		if (!existsSync(runtime.dir)) {
			this.failUnavailable(taskId, FILE_WATCH_REASONS.DIR_MISSING, `监视目录已被删除：${runtime.dir}`);
			return;
		}

		let type;
		if (eventType === "change") {
			type = "modify";
		} else if (eventType === "rename") {
			// rename 既可能是新建也可能是删除：文件此刻还在就是 create，否则 delete。
			type = existsSync(join(runtime.dir, name)) ? "create" : "delete";
		} else {
			this.anonymousEvents += 1;
			return;
		}

		// 策略层的事件路径是**相对监视目录**的，与 fs.watch 的 filename 同口径。
		const path = name.replace(/\\/gu, "/");
		runtime.buffer.set(path, type);
		if (runtime.buffer.size > FILE_TRIGGER_MAX_PENDING) {
			const oldest = runtime.buffer.keys().next().value;
			if (oldest !== undefined) runtime.buffer.delete(oldest);
			runtime.overflow += 1;
		}
		this.armDebounce(taskId, runtime);
	}

	armDebounce(taskId, runtime) {
		// 去抖口径：**首次事件**起 debounceMs 后 flush（期间新事件只是并入本批）。
		if (runtime.debounceTimer !== undefined) return;
		runtime.debounceTimer = setTimeout(() => {
			runtime.debounceTimer = undefined;
			this.flushTask(taskId);
		}, runtime.debounceMs);
		runtime.debounceTimer.unref?.();
	}

	/**
	 * 一批事件的判定。所有事件共享**一份** state —— 第一条 `run` 之后，
	 * 同批后面的匹配事件会因 `runStartedAt > 0` 变成 `defer`，最后一起并入
	 * 本次运行的文件列表（去重、上限 50）。
	 */
	flushTask(taskId) {
		const runtime = this.runtimes.get(taskId);
		if (runtime === undefined) return;
		const entries = [...runtime.buffer.entries()];
		const bufferedOverflow = runtime.overflow;
		runtime.buffer.clear();
		runtime.overflow = 0;
		if (entries.length === 0) return;

		const task = this.options.store.get(taskId);
		if (task === undefined) {
			this.unloadTask(taskId);
			return;
		}
		if (triggerTypeOf(task) !== "file" || task.status !== "active") {
			this.unloadTask(taskId);
			return;
		}
		const config = validateFileTrigger({
			cwd: task.cwd,
			fileTrigger: task.fileTrigger,
			platform: this.platform(),
		});
		if (!config.ok) {
			this.markUnavailable(task, config.reason, config.message);
			return;
		}

		const now = this.now();
		const carryPending = runtime.state.pendingFiles.map((entry) => ({ ...entry }));
		let state = runtime.state;
		/*
		 * 调度器忙但状态里没有「运行中」：手动运行或队列里还有这一轮。
		 * 先标上，让判定走 defer —— 否则这一批会被判成 run，然后在入队时被丢掉。
		 */
		if (this.options.scheduler.isBusy?.(taskId) === true && state.runStartedAt === 0) {
			/*
			 * 手动运行的开始时刻服务并不知道，用「发现忙」的此刻近似。
			 * 同时写 lastRunAt：否则手动运行写出来的文件会在运行结束后立刻
			 * 得到下一次机会，绕过冷却（自触发保护必须把手动运行也算进去）。
			 */
			state = { ...state, runStartedAt: now, lastRunAt: now };
		}

		let sawRun = false;
		let runFiles = [];
		const dropped = [];
		for (const [path, type] of entries) {
			const result = matchFileEvent({
				cwd: task.cwd,
				fileTrigger: task.fileTrigger,
				event: { path, type },
				state,
				now,
				platform: this.platform(),
			});
			if (result.nextState !== undefined) state = result.nextState;
			if (result.action === "run") {
				sawRun = true;
				runFiles.push(...(result.files ?? []));
			} else if (result.action === "drop") {
				dropped.push({ path, type, reason: result.reason, message: result.message });
			}
		}
		if (dropped.length > 0) this.reportDropped(taskId, dropped);

		if (!sawRun) {
			/*
			 * 全是 defer（有运行在跑）或 drop：把 state（含合并进来的待跑）落盘即可。
			 * 去抖缓冲里超过上限的那部分也要计数，否则下次运行看到的「另有 N 个」
			 * 会比实际少 —— 静默丢文件的另一种形态。
			 */
			if (bufferedOverflow > 0) {
				state = { ...state, pendingOverflow: state.pendingOverflow + bufferedOverflow };
			}
			this.writeState(task, state);
			if (state.pendingFiles.length > carryPending.length) {
				this.report({
					action: "defer",
					taskId,
					count: state.pendingFiles.length,
					message: `任务正在运行，${state.pendingFiles.length} 个文件并入下一次待跑。`,
				});
			}
			return;
		}

		// 出现 run：先把待跑的一起算进来，再清空 pending —— 它们都进这一次运行。
		// state.pendingFiles 已经同时包含「运行前就等着的」与本批 defer 进来的；
		// overflow 同理，不能再把 carry 那部分加一遍（否则「另有 N 个」会翻倍）。
		const merged = mergeFiles(
			{ ...state, pendingFiles: [], pendingOverflow: 0 },
			[...runFiles, ...state.pendingFiles],
			bufferedOverflow + state.pendingOverflow,
		);
		const files = merged.pendingFiles;
		const overflow = merged.pendingOverflow;
		state = { ...state, pendingFiles: [], pendingOverflow: 0 };
		this.writeState(task, state);
		if (files.length === 0) return;
		this.report({
			action: "run",
			taskId,
			count: files.length,
			message: `${files.length} 个文件变化触发一次运行。`,
		});
		/* #740 第五十八轮 F1/F2：把触发决策带给调度器——运行记录里能看到
		   「这次为什么跑 / 合并了多少待跑」。冷却剩余是此刻的读数（运行
		   本身不受冷却限制，跑完才开始新一轮冷却）。 */
		const decision = {
			action: "run",
			mergedPending: carryPending.length + bufferedOverflow > 0 || overflow > 0 ? files.length - runFiles.length : 0,
			/* #742 第五十九轮 F1：触发时刻的冷却剩余秒数（上次运行后还没到
			   冷却点的场景，例如手动运行刚把 lastRunAt 推到现在）。 */
			cooldownSeconds: cooldownRemainingMs(state, task.fileTrigger?.cooldownMs ?? 60000, now) / 1000 | 0,
		};
		this.scheduleDispatch(taskId, files, overflow, decision);
	}

	reportDropped(taskId, dropped) {
		const counts = new Map();
		for (const item of dropped) counts.set(item.reason, (counts.get(item.reason) ?? 0) + 1);
		this.report({
			action: "drop",
			taskId,
			count: dropped.length,
			reason: [...counts.keys()].join(","),
			message: `本批 ${dropped.length} 个事件未触发：${[...counts.entries()]
				.map(([reason, count]) => `${reason} × ${count}`)
				.join("、")}。示例：${dropped[0]?.message ?? ""}`,
		});
	}

	/* ── 调度器交互 ──────────────────────────────────────────────── */

	/**
	 * 延迟一跳再交给调度器。
	 *
	 * 为什么不是同步调用：`handleRunFinished` 是在调度器 `execute` 内部被回调的，
	 * 那一刻 `runningTaskId` 还是本任务 —— 同步入队只会被判成「已在运行队列中」。
	 * `setTimeout(0)` 是宏任务，等 `pump` 的 finally 清掉 `runningTaskId` 之后才执行。
	 */
	scheduleDispatch(taskId, files, overflow, decision) {
		const runtime = this.runtimes.get(taskId);
		if (runtime === undefined) return;
		const timer = setTimeout(() => {
			if (runtime.retryTimer === timer) runtime.retryTimer = undefined;
			this.dispatchRun(taskId, files, overflow);
		}, 0);
		timer.unref?.();
		if (runtime.retryTimer !== undefined) clearTimeout(runtime.retryTimer);
		runtime.retryTimer = timer;
	}

	dispatchRun(taskId, files, overflow, decision) {
		if (!this.active) return;
		const task = this.options.store.get(taskId);
		if (task === undefined || triggerTypeOf(task) !== "file") return;
		const runtime = this.runtimes.get(taskId);
		if (runtime === undefined || task.status !== "active") return;
		const list = Array.isArray(files) ? files : [];
		if (list.length === 0) return;

		const queued = this.options.scheduler.triggerFileTask(taskId, list, this.now(), { overflow, decision });
		if (queued !== false) return;

		// 队列暂时收不了（例如又有一轮刚开始）：退回待跑，稍后再试，不丢文件。
		this.writeState(task, mergeFiles(runtime.state, list, overflow));
		this.scheduleRetry(taskId, RETRY_DELAY_MS);
	}

	/** 到点再判一次待跑（冷却结束 / 队列腾出来）。 */
	scheduleRetry(taskId, delayMs) {
		const runtime = this.runtimes.get(taskId);
		if (runtime === undefined) return;
		if (runtime.retryTimer !== undefined) {
			clearTimeout(runtime.retryTimer);
			runtime.retryTimer = undefined;
		}
		runtime.retryTimer = setTimeout(() => {
			runtime.retryTimer = undefined;
			if (!this.active) return;
			if (this.options.scheduler.isBusy?.(taskId) === true) {
				this.scheduleRetry(taskId, RETRY_DELAY_MS);
				return;
			}
			this.handleRunFinished(taskId, this.now());
		}, Math.max(0, delayMs));
		runtime.retryTimer.unref?.();
	}

	/* ── 状态与失败 ──────────────────────────────────────────────── */

	/**
	 * 读取持久化的触发状态。坏状态**不崩溃**：当空处理并记一条诊断。
	 * 形状校验交给策略层的 `normalizeState`（它知道合法字段）。
	 */
	readState(task) {
		const normalized = normalizeState(task.fileTriggerState);
		if (normalized.ok) return normalized.state;
		this.report({
			action: "state-invalid",
			taskId: task.id,
			reason: normalized.reason,
			message: `文件触发状态不可用，已按空状态重建：${normalized.message}`,
		});
		const empty = emptyFileTriggerState();
		this.writeState(task, empty);
		return empty;
	}

	/** 落盘到 `task.fileTriggerState`（内存与磁盘一起更新）；没变就不写。 */
	writeState(task, state) {
		const runtime = this.runtimes.get(task.id);
		if (runtime !== undefined) runtime.state = state;
		const current = this.options.store.get(task.id) ?? task;
		if (sameData(current.fileTriggerState, state)) return;
		this.options.store.upsert({ ...current, fileTriggerState: state });
	}

	unloadTask(taskId) {
		const runtime = this.runtimes.get(taskId);
		if (runtime === undefined) return;
		if (runtime.debounceTimer !== undefined) clearTimeout(runtime.debounceTimer);
		if (runtime.retryTimer !== undefined) clearTimeout(runtime.retryTimer);
		runtime.buffer.clear();
		try {
			runtime.watcher?.close?.();
		} catch (error) {
			this.report({
				action: "watch-close-failed",
				taskId,
				message: `关闭目录监视失败：${error?.message ?? String(error)}`,
			});
		}
		this.runtimes.delete(taskId);
	}

	handleWatcherError(taskId, watcher, error) {
		const runtime = this.runtimes.get(taskId);
		if (runtime === undefined || runtime.watcher !== watcher) return;
		this.failUnavailable(
			taskId,
			FILE_WATCH_REASONS.WATCH_ERROR,
			`目录监视出错，已停止监视：${error?.message ?? String(error)}`,
		);
	}

	checkDirAlive(taskId) {
		const runtime = this.runtimes.get(taskId);
		if (runtime === undefined) return;
		if (existsSync(runtime.dir)) return;
		this.failUnavailable(taskId, FILE_WATCH_REASONS.DIR_MISSING, `监视目录已被删除：${runtime.dir}`);
	}

	failUnavailable(taskId, reason, message) {
		const task = this.options.store.get(taskId);
		if (task === undefined) {
			this.unloadTask(taskId);
			return;
		}
		this.unloadTask(taskId);
		this.markUnavailable(task, reason, message);
	}

	/** 任务上写 `watchState` 并推 `changed`（界面据此显示「监视不可用」）。 */
	markUnavailable(task, reason, message) {
		const current = this.options.store.get(task.id) ?? task;
		const watchState = { status: "unavailable", reason, message };
		if (!sameData(current.watchState, watchState)) {
			this.options.store.upsert({ ...current, watchState });
		}
		this.pushChanged();
		this.report({ action: "watch-unavailable", taskId: task.id, reason, message });
	}

	/** 监视恢复：把旧的 unavailable 标记拿掉（只在真的写过时才写盘）。 */
	clearWatchState(task) {
		const current = this.options.store.get(task.id) ?? task;
		if (current.watchState === undefined) return;
		const next = { ...current };
		delete next.watchState;
		this.options.store.upsert(next);
		this.pushChanged();
	}
}

export { FILE_WATCH_REASONS, FileTriggerService, RETRY_DELAY_MS };
