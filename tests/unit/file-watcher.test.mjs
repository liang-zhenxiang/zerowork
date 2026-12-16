/**
 * 目录监视服务（`src/main/daemon/file-watcher.js`）的单测。
 *
 * 这一层没有编译期检查，错误几乎都是**静默**的：事件没接上、去抖把两次运行
 * 并成一次、运行中合并丢了文件、冷却/限流算反导致自触发风暴、重启后
 * `runStartedAt` 没清导致任务永远不再触发。它们都不会崩，只会让用户看到
 * 「任务启用了却从不运行」或者「运行了二十次」。
 *
 * 所以依赖全部注入：
 *   · 假 watcher 同步发事件，时间线完全由测试掌握；
 *   · `now` 是可变的固定时钟，冷却与小时窗口不睡真实时间；
 *   · 假调度器记下「跑了几次、每次带哪些文件」。
 *
 * 真实 `fs.watch` 只在最后一个冒烟用例里用（平台不支持时跳过）。
 */
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FILE_WATCH_REASONS, FileTriggerService } from "../../src/main/daemon/file-watcher.js";
import { emptyFileTriggerState } from "../../src/main/daemon/file-trigger-policy.js";

const ROOT = mkdtempSync(join(tmpdir(), "zw-file-watcher-"));
const CWD = join(ROOT, "workspace");
const REPORTS = join(CWD, "reports");
mkdirSync(REPORTS, { recursive: true });
writeFileSync(join(REPORTS, "2026-Q4.docx"), "正文");
writeFileSync(join(REPORTS, "notes.txt"), "正文");

afterAll(() => {
	rmSync(ROOT, { recursive: true, force: true });
});

const NOW = 1_700_000_000_000;

/** 文件任务的最小形态；用例只覆盖自己关心的字段。 */
function fileTask(overrides = {}) {
	return {
		id: "task-file",
		name: "报告归档",
		prompt: "把新报告整理进索引",
		trigger: "file",
		fileTrigger: {
			dir: "reports",
			events: ["create", "modify", "delete"],
			extensions: [".docx"],
			debounceMs: 500,
			cooldownMs: 60000,
			maxRunsPerHour: 6,
		},
		status: "active",
		cwd: CWD,
		runs: [],
		createdAt: 1,
		updatedAt: 1,
		...overrides,
	};
}

function createStore(tasks) {
	const map = new Map(tasks.map((task) => [task.id, task]));
	return {
		map,
		list: () => [...map.values()],
		get: (id) => map.get(id),
		upsert: (task) => {
			map.set(task.id, task);
		},
	};
}

/** 假调度器：只记调用，不真正跑会话。`busy` 由用例显式开关。 */
function createScheduler() {
	const busy = new Set();
	let list = [];
	return {
		get calls() {
			return list;
		},
		isBusy: (taskId) => busy.has(taskId),
		triggerFileTask: (taskId, files, at, options = {}) => {
			if (busy.has(taskId)) return false;
			list.push({
				taskId,
				files: files.map((file) => ({ ...file })),
				at,
				overflow: options.overflow ?? 0,
			});
			return true;
		},
		startRun(taskId) {
			busy.add(taskId);
		},
		finishRun(taskId) {
			busy.delete(taskId);
		},
	};
}

/** 假 `fs.watch`：把 listener 留住，用例直接 `fire`。 */
function createWatchFactory() {
	const created = [];
	const factory = (dir, options, listener) => {
		const watcher = new EventEmitter();
		watcher.dir = dir;
		watcher.options = options;
		watcher.listener = listener;
		watcher.closed = false;
		watcher.close = () => {
			watcher.closed = true;
		};
		created.push(watcher);
		return watcher;
	};
	return { factory, created };
}

function fire(watchers, index, eventType, filename) {
	watchers.created[index].listener(eventType, filename);
}

let clock = NOW;
let cleanup = [];

function createService({ store, scheduler, watchers, platform = "darwin", debounceMs = 0, ...rest }) {
	const service = new FileTriggerService({
		store,
		scheduler,
		now: () => clock,
		platform,
		watchFactory: watchers.factory,
		debounceMs,
		...rest,
	});
	cleanup.push(service);
	return service;
}

beforeEach(() => {
	vi.useFakeTimers();
	clock = NOW;
	cleanup = [];
	vi.setSystemTime(NOW);
});

afterEach(() => {
	for (const service of cleanup) service.stop();
	vi.useRealTimers();
});

describe("装载与事件映射", () => {
	it("启用文件任务时按 recursive 装载 watcher", () => {
		const store = createStore([fileTask()]);
		const scheduler = createScheduler();
		const watchers = createWatchFactory();
		const service = createService({ store, scheduler, watchers });

		service.start();

		expect(watchers.created).toHaveLength(1);
		expect(watchers.created[0].dir).toBe(REPORTS);
		expect(watchers.created[0].options).toEqual({ recursive: true, persistent: false });
		expect(service.stats().watching).toBe(1);
	});

	it("非文件任务不被装载", () => {
		const store = createStore([
			fileTask({
				id: "task-schedule",
				trigger: void 0,
				fileTrigger: void 0,
				schedule: { type: "daily", time: "09:00" },
				nextRunAt: NOW + 1e6,
			}),
		]);
		const watchers = createWatchFactory();
		const service = createService({ store, scheduler: createScheduler(), watchers });
		service.start();
		expect(watchers.created).toHaveLength(0);
	});

	it("change → modify；路径相对监视目录，记录里转成相对工作目录", () => {
		const store = createStore([fileTask()]);
		const scheduler = createScheduler();
		const watchers = createWatchFactory();
		const service = createService({ store, scheduler, watchers });
		service.start();

		fire(watchers, 0, "change", "2026-Q4.docx");
		vi.advanceTimersByTime(5);

		expect(scheduler.calls).toHaveLength(1);
		expect(scheduler.calls[0].files).toEqual([{ path: "reports/2026-Q4.docx", event: "modify" }]);
		expect(store.get("task-file").fileTriggerState.runStartedAt).toBe(NOW);
	});

	it("rename → 文件还在是 create，不在是 delete", () => {
		const store = createStore([fileTask()]);
		const scheduler = createScheduler();
		const watchers = createWatchFactory();
		const service = createService({ store, scheduler, watchers });
		service.start();

		fire(watchers, 0, "rename", "2026-Q4.docx");
		vi.advanceTimersByTime(5);
		expect(scheduler.calls[0].files[0].event).toBe("create");

		// 两次运行之间必须走一次「运行结束」，否则第二条事件会被判成运行中合并
		scheduler.finishRun("task-file");
		service.handleRunFinished("task-file", NOW);
		clock = NOW + 60000;

		fire(watchers, 0, "rename", "已删除.docx");
		vi.advanceTimersByTime(5);
		expect(scheduler.calls[1].files[0]).toEqual({ path: "reports/已删除.docx", event: "delete" });
	});

	it("filename 为空时忽略并计数，不触发", () => {
		const store = createStore([fileTask()]);
		const scheduler = createScheduler();
		const watchers = createWatchFactory();
		const service = createService({ store, scheduler, watchers });
		service.start();

		fire(watchers, 0, "rename", "");
		fire(watchers, 0, "change", Buffer.alloc(0));
		vi.advanceTimersByTime(5);

		expect(scheduler.calls).toHaveLength(0);
		expect(service.stats().anonymousEvents).toBe(2);
	});

	it("扩展名不匹配时不触发，并留下带原因的诊断", () => {
		const store = createStore([fileTask()]);
		const scheduler = createScheduler();
		const watchers = createWatchFactory();
		const reports = [];
		const service = createService({
			store,
			scheduler,
			watchers,
			report: (record) => reports.push(record),
		});
		service.start();

		fire(watchers, 0, "change", "notes.txt");
		vi.advanceTimersByTime(5);

		expect(scheduler.calls).toHaveLength(0);
		const drop = reports.find((record) => record.action === "drop");
		expect(drop).toBeDefined();
		expect(drop.reason).toContain("extension");
		expect(drop.message).toContain("notes.txt");
	});
});

describe("去抖与一批事件", () => {
	it("同一批里的多个路径合并成一次运行，同路径只留最后一次事件类型", () => {
		const store = createStore([
			fileTask({
				fileTrigger: {
					dir: "reports",
					events: ["create", "modify"],
					extensions: [],
					debounceMs: 500,
					cooldownMs: 60000,
					maxRunsPerHour: 6,
				},
			}),
		]);
		const scheduler = createScheduler();
		const watchers = createWatchFactory();
		const service = createService({ store, scheduler, watchers });
		service.start();

		fire(watchers, 0, "rename", "a.docx"); // create
		fire(watchers, 0, "change", "b.docx"); // modify
		fire(watchers, 0, "change", "a.docx"); // 覆盖成 modify
		vi.advanceTimersByTime(5);

		expect(scheduler.calls).toHaveLength(1);
		expect(scheduler.calls[0].files).toEqual([
			{ path: "reports/a.docx", event: "modify" },
			{ path: "reports/b.docx", event: "modify" },
		]);
	});

	it("去抖窗口内持续到达的事件只在窗口到期后 flush 一次", () => {
		const store = createStore([fileTask()]);
		const scheduler = createScheduler();
		const watchers = createWatchFactory();
		const service = createService({ store, scheduler, watchers, debounceMs: 100 });
		service.start();

		fire(watchers, 0, "change", "2026-Q4.docx");
		vi.advanceTimersByTime(60);
		fire(watchers, 0, "change", "2026-Q4.docx");
		vi.advanceTimersByTime(60);
		expect(scheduler.calls).toHaveLength(1);
		expect(scheduler.calls[0].files).toHaveLength(1);
	});
});

describe("运行中合并、冷却与限流", () => {
	it("调度器忙时 defer，运行结束后冷却允许时只跑一次并带上合并的文件", () => {
		const store = createStore([
			fileTask({
				fileTrigger: {
					dir: "reports",
					events: ["create", "modify"],
					extensions: [],
					debounceMs: 500,
					cooldownMs: 0,
					maxRunsPerHour: 6,
				},
			}),
		]);
		const scheduler = createScheduler();
		const watchers = createWatchFactory();
		const service = createService({ store, scheduler, watchers });
		service.start();
		scheduler.startRun("task-file");

		fire(watchers, 0, "change", "a.docx");
		vi.advanceTimersByTime(5);
		fire(watchers, 0, "change", "b.docx");
		vi.advanceTimersByTime(5);

		expect(scheduler.calls).toHaveLength(0);
		expect(store.get("task-file").fileTriggerState.pendingFiles).toHaveLength(2);

		scheduler.finishRun("task-file");
		service.handleRunFinished("task-file", NOW + 10);
		vi.advanceTimersByTime(5);

		expect(scheduler.calls).toHaveLength(1);
		expect(scheduler.calls[0].files.map((file) => file.path)).toEqual([
			"reports/a.docx",
			"reports/b.docx",
		]);
		// 待跑已清空，不会再被下一次运行重复带上
		expect(store.get("task-file").fileTriggerState.pendingFiles).toEqual([]);
	});

	it("运行中合并的待跑要等冷却结束才放行（到点再判一次，只跑一次）", () => {
		const store = createStore([
			fileTask({
				fileTrigger: {
					dir: "reports",
					events: ["create", "modify"],
					extensions: [],
					debounceMs: 500,
					cooldownMs: 60000,
					maxRunsPerHour: 6,
				},
			}),
		]);
		const scheduler = createScheduler();
		const watchers = createWatchFactory();
		const service = createService({ store, scheduler, watchers });
		service.start();

		fire(watchers, 0, "change", "a.docx");
		vi.advanceTimersByTime(5);
		expect(scheduler.calls).toHaveLength(1);

		// 运行中：并入待跑，不排队第二次
		clock = NOW + 10;
		fire(watchers, 0, "change", "b.docx");
		vi.advanceTimersByTime(5);
		expect(scheduler.calls).toHaveLength(1);
		expect(store.get("task-file").fileTriggerState.pendingFiles).toHaveLength(1);

		// 运行结束：冷却还剩约 60 秒，先挂着
		scheduler.finishRun("task-file");
		service.handleRunFinished("task-file", NOW + 10);
		vi.advanceTimersByTime(5);
		expect(scheduler.calls).toHaveLength(1);

		// 冷却到点：定时器再判一次，放行且只放行一次
		clock = NOW + 61000;
		vi.advanceTimersByTime(60000);
		vi.advanceTimersByTime(5);
		expect(scheduler.calls).toHaveLength(2);
		expect(scheduler.calls[1].files).toEqual([{ path: "reports/b.docx", event: "modify" }]);
	});

	it("冷却期内的事件被丢弃，冷却过了才再跑", () => {
		const store = createStore([
			fileTask({
				fileTrigger: {
					dir: "reports",
					events: ["create", "modify"],
					extensions: [],
					debounceMs: 500,
					cooldownMs: 60000,
					maxRunsPerHour: 6,
				},
			}),
		]);
		const scheduler = createScheduler();
		const watchers = createWatchFactory();
		const reports = [];
		const service = createService({
			store,
			scheduler,
			watchers,
			report: (record) => reports.push(record),
		});
		service.start();

		fire(watchers, 0, "change", "a.docx");
		vi.advanceTimersByTime(5);
		expect(scheduler.calls).toHaveLength(1);

		scheduler.finishRun("task-file");
		service.handleRunFinished("task-file", NOW);
		clock = NOW + 1000;
		fire(watchers, 0, "change", "b.docx");
		vi.advanceTimersByTime(5);

		expect(scheduler.calls).toHaveLength(1);
		expect(reports.some((record) => record.reason?.includes("cooldown"))).toBe(true);

		clock = NOW + 61000;
		fire(watchers, 0, "change", "c.docx");
		vi.advanceTimersByTime(5);
		expect(scheduler.calls).toHaveLength(2);
	});

	it("每小时上限内不再触发（冷却为 0）", () => {
		const store = createStore([
			fileTask({
				fileTrigger: {
					dir: "reports",
					events: ["create", "modify"],
					extensions: [],
					debounceMs: 500,
					cooldownMs: 0,
					maxRunsPerHour: 1,
				},
			}),
		]);
		const scheduler = createScheduler();
		const watchers = createWatchFactory();
		const reports = [];
		const service = createService({
			store,
			scheduler,
			watchers,
			report: (record) => reports.push(record),
		});
		service.start();

		fire(watchers, 0, "change", "a.docx");
		vi.advanceTimersByTime(5);
		expect(scheduler.calls).toHaveLength(1);

		scheduler.finishRun("task-file");
		service.handleRunFinished("task-file", NOW);
		clock = NOW + 1000;
		fire(watchers, 0, "change", "b.docx");
		vi.advanceTimersByTime(5);

		expect(scheduler.calls).toHaveLength(1);
		expect(reports.some((record) => record.reason?.includes("hourly-limit"))).toBe(true);
	});

	it("手动运行期间的事件：先记 lastRunAt，结束后仍受冷却约束", () => {
		const store = createStore([fileTask()]);
		const scheduler = createScheduler();
		const watchers = createWatchFactory();
		const service = createService({ store, scheduler, watchers });
		service.start();

		// 手动运行在跑：状态里没有 runStartedAt，但调度器知道它忙。
		scheduler.startRun("task-file");
		fire(watchers, 0, "change", "a.docx");
		vi.advanceTimersByTime(5);

		expect(scheduler.calls).toHaveLength(0);
		expect(store.get("task-file").fileTriggerState).toMatchObject({
			runStartedAt: NOW,
			lastRunAt: NOW,
		});

		// 手动运行结束：事件已合并，但刚跑过，冷却没过不能立刻再跑。
		scheduler.finishRun("task-file");
		service.handleRunFinished("task-file", NOW);
		expect(scheduler.calls).toHaveLength(0);

		// 冷却到点后才放行一次。
		clock = NOW + 60001;
		vi.advanceTimersByTime(60001);
		expect(scheduler.calls).toHaveLength(1);
		expect(scheduler.calls[0].files).toEqual([{ path: "reports/a.docx", event: "modify" }]);
	});
});

describe("启停、重启与失败降级", () => {
	it("停用卸载 watcher，重新启用恢复监视", () => {
		const store = createStore([fileTask()]);
		const scheduler = createScheduler();
		const watchers = createWatchFactory();
		const service = createService({ store, scheduler, watchers });
		service.start();
		expect(watchers.created).toHaveLength(1);

		store.upsert({ ...store.get("task-file"), status: "paused" });
		service.syncTask("task-file");
		expect(watchers.created[0].closed).toBe(true);
		expect(service.stats().watching).toBe(0);

		// 旧 listener 再来事件也不该触发
		fire(watchers, 0, "change", "a.docx");
		vi.advanceTimersByTime(5);
		expect(scheduler.calls).toHaveLength(0);

		store.upsert({ ...store.get("task-file"), status: "active" });
		service.syncTask("task-file");
		expect(watchers.created).toHaveLength(2);
		fire(watchers, 1, "change", "2026-Q4.docx");
		vi.advanceTimersByTime(5);
		expect(scheduler.calls).toHaveLength(1);
	});

	it("重启后清零 runStartedAt，并保留冷却状态", () => {
		const store = createStore([fileTask()]);
		const scheduler = createScheduler();
		const watchers = createWatchFactory();
		const first = createService({ store, scheduler, watchers });
		first.start();
		fire(watchers, 0, "change", "2026-Q4.docx");
		vi.advanceTimersByTime(5);
		const persisted = store.get("task-file").fileTriggerState;
		expect(persisted.runStartedAt).toBe(NOW);
		expect(persisted.lastRunAt).toBe(NOW);
		first.stop();

		clock = NOW + 1000;
		const second = createService({ store, scheduler, watchers });
		second.start();

		const restored = store.get("task-file").fileTriggerState;
		expect(restored.runStartedAt).toBe(0);
		expect(restored.lastRunAt).toBe(NOW);
		expect(second.stats().watching).toBe(1);
	});

	it("重启后有待跑文件时补一次判定（冷却允许就立即跑）", () => {
		const store = createStore([
			fileTask({
				fileTriggerState: {
					...emptyFileTriggerState(),
					pendingFiles: [{ path: "reports/2026-Q4.docx", event: "modify" }],
				},
			}),
		]);
		const scheduler = createScheduler();
		const watchers = createWatchFactory();
		const service = createService({ store, scheduler, watchers });
		service.start();
		vi.advanceTimersByTime(5);

		expect(scheduler.calls).toHaveLength(1);
		expect(scheduler.calls[0].files).toEqual([{ path: "reports/2026-Q4.docx", event: "modify" }]);
	});

	it("目录不存在时标记 watch-unavailable 而非静默", () => {
		const store = createStore([
			fileTask({
				fileTrigger: {
					dir: "missing",
					events: ["create"],
					extensions: [],
					debounceMs: 500,
					cooldownMs: 60000,
					maxRunsPerHour: 6,
				},
			}),
		]);
		const watchers = createWatchFactory();
		const pushes = [];
		const service = createService({
			store,
			scheduler: createScheduler(),
			watchers,
			push: (event) => pushes.push(event),
		});
		service.start();

		expect(watchers.created).toHaveLength(0);
		expect(store.get("task-file").watchState).toMatchObject({
			status: "unavailable",
			reason: FILE_WATCH_REASONS.DIR_MISSING,
		});
		expect(pushes.some((event) => event.kind === "changed")).toBe(true);
	});

	it("平台不支持时不装载并给出原因", () => {
		const store = createStore([fileTask()]);
		const watchers = createWatchFactory();
		const service = createService({
			store,
			scheduler: createScheduler(),
			watchers,
			platform: "linux",
		});
		service.start();

		expect(watchers.created).toHaveLength(0);
		expect(store.get("task-file").watchState).toMatchObject({
			status: "unavailable",
			reason: FILE_WATCH_REASONS.PLATFORM_UNSUPPORTED,
		});
	});

	it("watcher 报错时关闭并标记 watch-error", () => {
		const store = createStore([fileTask()]);
		const watchers = createWatchFactory();
		const pushes = [];
		const service = createService({
			store,
			scheduler: createScheduler(),
			watchers,
			push: (event) => pushes.push(event),
		});
		service.start();

		watchers.created[0].emit("error", new Error("ENOSPC"));
		expect(watchers.created[0].closed).toBe(true);
		expect(store.get("task-file").watchState).toMatchObject({
			status: "unavailable",
			reason: FILE_WATCH_REASONS.WATCH_ERROR,
		});
		expect(pushes.some((event) => event.kind === "changed")).toBe(true);
	});

	it("坏状态当空并记一条诊断", () => {
		const store = createStore([fileTask({ fileTriggerState: { pendingFiles: "坏的" } })]);
		const watchers = createWatchFactory();
		const reports = [];
		const service = createService({
			store,
			scheduler: createScheduler(),
			watchers,
			report: (record) => reports.push(record),
		});
		service.start();

		expect(reports.some((record) => record.action === "state-invalid")).toBe(true);
		expect(store.get("task-file").fileTriggerState).toEqual(emptyFileTriggerState());
	});

	it("切回定时任务后 syncTask 卸载 watcher", () => {
		const store = createStore([fileTask()]);
		const watchers = createWatchFactory();
		const scheduler = createScheduler();
		const service = createService({ store, scheduler, watchers });
		service.start();

		store.upsert({
			...store.get("task-file"),
			trigger: void 0,
			fileTrigger: void 0,
			schedule: { type: "daily", time: "09:00" },
			nextRunAt: NOW + 1e6,
		});
		service.syncTask("task-file");

		expect(watchers.created[0].closed).toBe(true);
		expect(service.stats().watching).toBe(0);
	});
});

/* ── 真实 fs.watch 冒烟（只有 win32 / darwin 支持递归）──────────────── */

describe.skipIf(!["win32", "darwin"].includes(process.platform))("真实 fs.watch 冒烟", () => {
	it("往临时目录写文件后触发一次运行", async () => {
		vi.useRealTimers();
		const root = mkdtempSync(join(tmpdir(), "zw-file-watcher-smoke-"));
		const dir = join(root, "reports");
		mkdirSync(dir, { recursive: true });
		const store = createStore([fileTask({ cwd: root })]);
		const scheduler = createScheduler();
		const service = new FileTriggerService({
			store,
			scheduler,
			now: Date.now,
			platform: process.platform,
			debounceMs: 20,
		});
		try {
			service.start();
			expect(service.stats().watching).toBe(1);
			writeFileSync(join(dir, "smoke.docx"), "x");

			const deadline = Date.now() + 5000;
			while (scheduler.calls.length === 0 && Date.now() < deadline) {
				await delay(25);
			}
			expect(scheduler.calls.length).toBe(1);
			expect(scheduler.calls[0].files.some((file) => file.path.endsWith("smoke.docx"))).toBe(true);
		} finally {
			service.stop();
			rmSync(root, { recursive: true, force: true });
		}
	});
});
