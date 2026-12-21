/**
 * 调度器的「文件任务」接线（`src/main/daemon/session-files.js`）。
 *
 * 这些行为**只有真的跑一遍调度器**才看得见，而它们又都是静默失效的形态：
 *
 *   · 文件任务进了 `dueTasks`：任务没有 `schedule`，`nextRunAfter` 会抛错，
 *     或者被一个旧的 `nextRunAt` 顺手跑起来；
 *   · 文件任务结束还去算 `nextRunAfter`：同样的 TypeError；
 *   · `triggerFileTask` 没把文件列表带进运行记录 / 提示词：用户只看到
 *     「跑了一次」，不知道是什么触发的；
 *   · 旧的定时 / 手动运行被这一轮改动改坏：老功能静默退化。
 *
 * ## 为什么这个测试文件能 import session-files
 *
 * 它在顶层调用 `requireParentPort()` 并 `loadResources()`。测试里在动态 import
 * **之前**注入 `process.parentPort` 桩、把 `ZEROWORK_CONFIG_DIR` 指到临时目录、
 * `ZEROWORK_RESOURCES_DIR` 指到仓库的 `resources/`，就能在普通 node 里加载。
 * 导入本身不启动任何常驻循环（`start()` 没被调用）。
 *
 * 调度器不 sleep 真实时间：所有时间来自注入的 `now`。
 */
import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const ROOT = mkdtempSync(join(tmpdir(), "zw-automation-scheduler-"));
process.env.ZEROWORK_CONFIG_DIR = join(ROOT, "config");
process.env.ZEROWORK_RESOURCES_DIR = fileURLToPath(new URL("../../resources", import.meta.url));
process.parentPort = { postMessage() {}, on() {} };

const { AutomationScheduler, dueTasks, recoverTasks } = await import(
	"../../src/main/daemon/session-files.js"
);
const { buildFileTriggerPrompt } = await import("../../src/main/daemon/file-trigger-policy.js");

afterAll(() => {
	rmSync(ROOT, { recursive: true, force: true });
});

const NOW = 1_700_000_000_000;

function fileTask(overrides = {}) {
	return {
		id: "task-file",
		name: "报告归档",
		prompt: "把新报告整理进索引",
		trigger: "file",
		fileTrigger: {
			dir: "reports",
			events: ["create", "modify"],
			extensions: [".docx"],
			debounceMs: 500,
			cooldownMs: 60000,
			maxRunsPerHour: 6,
		},
		status: "active",
		cwd: "/tmp/workspace",
		runs: [],
		createdAt: 1,
		updatedAt: 1,
		...overrides,
	};
}

function scheduleTask(overrides = {}) {
	return {
		id: "task-schedule",
		name: "早报",
		prompt: "整理昨天的变更",
		schedule: { type: "interval", everyMinutes: 30 },
		status: "active",
		cwd: "/tmp/workspace",
		runs: [],
		createdAt: 1,
		updatedAt: 1,
		nextRunAt: NOW,
		...overrides,
	};
}

class FakeStore {
	constructor(tasks) {
		this.tasks = new Map(tasks.map((task) => [task.id, task]));
	}
	list() {
		return [...this.tasks.values()];
	}
	get(id) {
		return this.tasks.get(id);
	}
	upsert(task) {
		this.tasks.set(task.id, task);
	}
	appendRun(taskId, run) {
		const task = this.tasks.get(taskId);
		const next = { ...task, runs: [...(task.runs ?? []), run].slice(-50) };
		this.tasks.set(taskId, next);
		return next;
	}
}

function createScheduler(tasks, overrides = {}) {
	const store = new FakeStore(tasks);
	const executes = [];
	const events = [];
	const finished = [];
	const scheduler = new AutomationScheduler({
		store,
		now: () => NOW,
		execute: async (task, entry) => {
			executes.push({ task, entry });
			return { sessionId: "session-1", success: true };
		},
		push: (event) => events.push(event),
		onFileRunFinished: (taskId, at) => finished.push({ taskId, at }),
		...overrides,
	});
	return { scheduler, store, executes, events, finished };
}

describe("dueTasks / recoverTasks —— 文件任务不参与定时调度", () => {
	it("即使挂着旧的 nextRunAt，文件任务也不进 dueTasks", () => {
		const file = fileTask({ nextRunAt: NOW - 1 });
		const schedule = scheduleTask();
		const due = dueTasks([file, schedule], NOW);
		expect(due.map((task) => task.id)).toEqual(["task-schedule"]);
	});

	it("recoverTasks 跳过文件任务，不改它的 nextRunAt / status", () => {
		const file = fileTask({ nextRunAt: NOW - 1 });
		const recovered = recoverTasks([file], NOW);
		expect(recovered).toEqual([]);
	});
});

describe("triggerFileTask —— 走同一串行队列并带上下文", () => {
	it("入队的 entry 带 trigger:{type:file, files, overflow}", async () => {
		const { scheduler, store, executes } = createScheduler([fileTask()]);
		const ok = scheduler.triggerFileTask(
			"task-file",
			[{ path: "reports/a.docx", event: "modify" }],
			NOW,
			{ overflow: 2 },
		);
		expect(ok).toBe(true);
		await scheduler.whenIdle();

		expect(executes).toHaveLength(1);
		expect(executes[0].entry).toMatchObject({
			manual: false,
			trigger: {
				type: "file",
				files: [{ path: "reports/a.docx", event: "modify" }],
				overflow: 2,
			},
		});
		// 运行记录也要能区分来源
		expect(store.get("task-file").runs[0].trigger).toEqual({
			type: "file",
			files: [{ path: "reports/a.docx", event: "modify" }],
			overflow: 2,
		});
	});

	it("文件列表上限 50，超出部分计入 overflow（不静默截断）", async () => {
		const { scheduler, store } = createScheduler([fileTask()]);
		const files = Array.from({ length: 60 }, (_, index) => ({
			path: `reports/${index}.docx`,
			event: "modify",
		}));
		scheduler.triggerFileTask("task-file", files, NOW);
		await scheduler.whenIdle();

		const trigger = store.get("task-file").runs[0].trigger;
		expect(trigger.files).toHaveLength(50);
		expect(trigger.overflow).toBe(10);
	});

	it("同一任务运行中时拒绝入队（返回 false，不抛错）", () => {
		const { scheduler } = createScheduler([fileTask()]);
		expect(
			scheduler.triggerFileTask("task-file", [{ path: "a.docx", event: "create" }], NOW),
		).toBe(true);
		expect(
			scheduler.triggerFileTask("task-file", [{ path: "b.docx", event: "create" }], NOW),
		).toBe(false);
	});

	it("非文件任务 / 不存在的任务 / 空文件列表都返回 false", () => {
		const { scheduler } = createScheduler([scheduleTask(), fileTask()]);
		expect(scheduler.triggerFileTask("task-schedule", [{ path: "a", event: "create" }], NOW)).toBe(false);
		expect(scheduler.triggerFileTask("missing", [{ path: "a", event: "create" }], NOW)).toBe(false);
		expect(scheduler.triggerFileTask("task-file", [], NOW)).toBe(false);
	});
});

describe("execute —— 文件任务结束的收尾", () => {
	it("不更新 nextRunAt，回调 onFileRunFinished，并记 lastRunAt", async () => {
		const { scheduler, store, finished } = createScheduler([fileTask()]);
		scheduler.triggerFileTask("task-file", [{ path: "reports/a.docx", event: "modify" }], NOW);
		await scheduler.whenIdle();

		const task = store.get("task-file");
		expect(task.nextRunAt).toBeUndefined();
		expect(task.lastRunAt).toBe(NOW);
		expect(finished).toEqual([{ taskId: "task-file", at: NOW }]);
	});

	it("手动运行文件任务：记 trigger:{type:manual}，也回调收尾（自触发要清运行中）", async () => {
		const { scheduler, store, finished } = createScheduler([fileTask({ lastRunAt: 123 })]);
		scheduler.runNow("task-file");
		await scheduler.whenIdle();

		expect(store.get("task-file").runs[0].trigger).toEqual({ type: "manual" });
		expect(store.get("task-file").lastRunAt).toBe(123);
		expect(finished).toHaveLength(1);
	});

	it("定时任务行为不变：记 trigger:{type:schedule} 并推进 nextRunAt", async () => {
		const { scheduler, store } = createScheduler([scheduleTask()]);
		scheduler.tick();
		await scheduler.whenIdle();

		const task = store.get("task-schedule");
		expect(task.runs[0].trigger).toEqual({ type: "schedule" });
		expect(task.lastRunAt).toBe(NOW);
		expect(task.nextRunAt).toBeGreaterThan(NOW);
	});
});

describe("buildFileTriggerPrompt —— 提示词里的触发上下文", () => {
	it("列出文件与事件类型，任务原文在最后", () => {
		const prompt = buildFileTriggerPrompt(
			"整理新报告",
			[
				{ path: "reports/2026-Q4.docx", event: "modify" },
				{ path: "reports/新目录", event: "create" },
			],
			0,
		);
		expect(prompt).toContain("[文件变化触发]");
		expect(prompt).toContain("- reports/2026-Q4.docx（修改）");
		expect(prompt).toContain("- reports/新目录（新建）");
		expect(prompt.trimEnd().endsWith("任务指令：整理新报告")).toBe(true);
	});

	it("文件列表上限 50，其余写成「另有 N 个文件未列出」", () => {
		const files = Array.from({ length: 55 }, (_, index) => ({
			path: `reports/${index}.docx`,
			event: "modify",
		}));
		const prompt = buildFileTriggerPrompt("整理", files, 3);
		const listed = prompt.split("\n").filter((line) => line.startsWith("- reports/"));
		expect(listed).toHaveLength(50);
		expect(prompt).toContain("另有 8 个文件未列出");
	});

	it("同路径去重，不认识的类型只列路径", () => {
		const prompt = buildFileTriggerPrompt(
			"整理",
			[
				{ path: "a.docx", event: "modify" },
				{ path: "a.docx", event: "modify" },
				{ path: "b.docx", event: "unknown" },
			],
			0,
		);
		expect(prompt.match(/- a\.docx/gu)).toHaveLength(1);
		expect(prompt).toContain("- b.docx\n");
	});
});

describe("运行记录带剧本标识（只增字段）", () => {
	it("outcome.playbook 写入 runRecord；未绑定剧本的旧形态不出现该字段", async () => {
		const { scheduler, store } = createScheduler(
			[scheduleTask({ id: "task-playbook" }), scheduleTask({ id: "task-plain" })],
			{
				execute: async (task) =>
					task.id === "task-plain"
						? { sessionId: "session-plain", success: true }
						: {
								sessionId: "session-playbook",
								success: true,
								playbook: { id: "weekly-report", name: "周报汇总" },
							},
			},
		);

		scheduler.runNow("task-playbook");
		await scheduler.whenIdle();
		expect(store.get("task-playbook").runs[0].playbook).toEqual({
			id: "weekly-report",
			name: "周报汇总",
		});

		scheduler.runNow("task-plain");
		await scheduler.whenIdle();
		expect("playbook" in store.get("task-plain").runs[0]).toBe(false);
	});

	it("运行失败时也保留剧本 id（至少能看出是哪个剧本不可用）", async () => {
		const { scheduler, store } = createScheduler([scheduleTask({ id: "task-fail" })], {
			execute: async () => ({
				sessionId: "",
				success: false,
				error: "剧本不可用：找不到剧本：missing",
				playbook: { id: "missing" },
			}),
		});

		scheduler.runNow("task-fail");
		await scheduler.whenIdle();
		const run = store.get("task-fail").runs[0];
		expect(run.success).toBe(false);
		expect(run.error).toContain("剧本不可用");
		expect(run.playbook).toEqual({ id: "missing" });
	});
});
