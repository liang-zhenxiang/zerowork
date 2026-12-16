/**
 * 定时任务库（`src/main/daemon/automation.js`）的单测。
 *
 * 重点不是「能存能读」，而是**两条兼容性不变量**：
 *   1. 老任务（没有 trigger 字段）必须仍被读成定时任务 —— 一次升级不能让
 *      既有任务变成「不认识的类型」；
 *   2. 文件触发器的非法配置必须在 `load()` 阶段就响亮地炸 —— `tasks.json`
 *      用户可以手改，等到无人值守跑到一半才发现「这条监视目录根本不在工作区里」
 *      就太晚了。
 *
 * 平台通过构造参数注入，这条用例在 ubuntu / windows / macOS 的 CI 上结论一致。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	AutomationStore,
	SCHEDULE_TYPES,
	TRIGGER_TYPES,
	parseTask,
	triggerTypeOf,
} from "../../src/main/daemon/automation.js";

const ROOT = mkdtempSync(join(tmpdir(), "zw-automation-"));
const CWD = join(ROOT, "workspace");
mkdirSync(CWD, { recursive: true });

afterAll(() => {
	rmSync(ROOT, { recursive: true, force: true });
});

const SCHEDULE = { type: "daily", time: "09:00" };

function scheduleTask(overrides = {}) {
	return {
		id: "task-1",
		name: "早报",
		prompt: "整理昨天的变更",
		schedule: SCHEDULE,
		status: "active",
		cwd: CWD,
		runs: [],
		createdAt: 1,
		updatedAt: 1,
		nextRunAt: 2,
		...overrides,
	};
}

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
			debounceMs: 2000,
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

describe("parseTask · 兼容性", () => {
	it("老任务没有 trigger 时按 schedule 阅读", () => {
		const task = parseTask(scheduleTask(), 0, "tasks.json", "darwin");
		expect(task.trigger).toBeUndefined();
		expect(triggerTypeOf(task)).toBe("schedule");
	});

	it("triggerTypeOf 对异常入参也收敛成 schedule", () => {
		expect(triggerTypeOf(null)).toBe("schedule");
		expect(triggerTypeOf({})).toBe("schedule");
		expect(triggerTypeOf({ trigger: "schedule" })).toBe("schedule");
		expect(triggerTypeOf({ trigger: "file" })).toBe("file");
	});

	it("TRIGGER_TYPES 只有两种", () => {
		expect([...TRIGGER_TYPES].sort()).toEqual(["file", "schedule"]);
		expect(SCHEDULE_TYPES.has("daily")).toBe(true);
	});

	it("trigger 非法时报出第几个任务与原因", () => {
		expect(() => parseTask(scheduleTask({ trigger: "watch" }), 1, "tasks.json", "darwin")).toThrow(
			/tasks\.json 第 2 个任务.*trigger 非法.*watch/u,
		);
	});

	it("定时任务缺少 schedule 仍然报错", () => {
		expect(() => parseTask(scheduleTask({ schedule: undefined }), 0, "tasks.json", "darwin")).toThrow(
			/缺少 schedule/u,
		);
	});

	it("schedule.type 非法仍然报错", () => {
		expect(() =>
			parseTask(scheduleTask({ schedule: { type: "hourly" } }), 0, "tasks.json", "darwin"),
		).toThrow(/schedule\.type 非法/u);
	});
});

describe("parseTask · 文件触发任务", () => {
	it("schedule 可缺省（文件任务不参与定时调度）", () => {
		const task = parseTask(fileTask(), 0, "tasks.json", "darwin");
		expect(task.schedule).toBeUndefined();
		expect(triggerTypeOf(task)).toBe("file");
	});

	it("同时带 schedule 也接受（但照常校验）", () => {
		expect(() =>
			parseTask(fileTask({ schedule: SCHEDULE }), 0, "tasks.json", "darwin"),
		).not.toThrow();
		expect(() =>
			parseTask(fileTask({ schedule: { type: "hourly" } }), 0, "tasks.json", "darwin"),
		).toThrow(/schedule\.type 非法/u);
	});

	it("fileTrigger 缺失时报错并指明字段", () => {
		expect(() =>
			parseTask(fileTask({ fileTrigger: undefined }), 0, "tasks.json", "darwin"),
		).toThrow(/第 1 个任务.*fileTrigger 非法.*fileTrigger/u);
	});

	it("越界目录在 load 阶段被拒绝", () => {
		expect(() =>
			parseTask(
				fileTask({ fileTrigger: { dir: "../outside", events: ["create"] } }),
				0,
				"tasks.json",
				"darwin",
			),
		).toThrow(/fileTrigger 非法.*工作目录之外/u);
	});

	it("空扩展名 / 非法数值在 load 阶段被拒绝", () => {
		expect(() =>
			parseTask(
				fileTask({ fileTrigger: { events: ["create"], extensions: ["docx"] } }),
				0,
				"tasks.json",
				"darwin",
			),
		).toThrow(/extensions 的每一项都必须形如 \.docx/u);
		expect(() =>
			parseTask(
				fileTask({ fileTrigger: { events: ["create"], debounceMs: 1 } }),
				0,
				"tasks.json",
				"darwin",
			),
		).toThrow(/debounceMs 必须是 500–60000/u);
	});

	it("非 win32/darwin 平台明确拒绝", () => {
		expect(() => parseTask(fileTask(), 0, "tasks.json", "linux")).toThrow(
			/文件触发器目前只在 Windows 与 macOS 上可用/u,
		);
	});
});

describe("AutomationStore", () => {
	it("文件不存在 = 空库", () => {
		const store = new AutomationStore(join(ROOT, "missing.json"), "darwin");
		expect(store.list()).toEqual([]);
	});

	it("文件任务落盘后能原样读回", () => {
		const file = join(ROOT, "automations.json");
		const store = new AutomationStore(file, "darwin");
		store.upsert(fileTask());
		store.upsert(scheduleTask());

		const reloaded = new AutomationStore(file, "darwin");
		const tasks = reloaded.list();
		expect(tasks).toHaveLength(2);
		expect(triggerTypeOf(tasks[0])).toBe("file");
		expect(tasks[0].fileTrigger).toEqual(fileTask().fileTrigger);
		expect(triggerTypeOf(tasks[1])).toBe("schedule");
	});

	it("load 阶段遇到非法 fileTrigger 会响亮报错（不静默重置）", () => {
		const file = join(ROOT, "invalid.json");
		writeFileSync(
			file,
			JSON.stringify([
				scheduleTask(),
				fileTask({ fileTrigger: { dir: "../outside", events: [] } }),
			]),
			"utf8",
		);
		const store = new AutomationStore(file, "darwin");
		expect(() => store.load()).toThrow(/第 2 个任务.*fileTrigger 非法/u);
	});

	it("load 阶段遇到当前平台不支持的文件任务会报错", () => {
		const file = join(ROOT, "platform.json");
		writeFileSync(file, JSON.stringify([fileTask()]), "utf8");
		expect(() => new AutomationStore(file, "linux").load()).toThrow(/platform|cwd|Windows/u);
	});
});
