/**
 * 剧本 IPC 与自动化绑定的接线单测（`src/main/daemon/session-files.js`）。
 *
 * 盯住只有把 daemon 模块真的加载起来才看得清的几条：
 *   1. 无工作区时 playbook:* 回 `no-workspace`，不静默读默认目录；
 *   2. save/list/compose/delete 往返，事件日志只记 id/名称、不记正文；
 *   3. 手动运行在 `newTask` **之前**校验模型 —— 没模型时不留下空会话；
 *   4. saveAutomation 的 playbook 三态（沿用 / 清除 / 校验后落盘）与「绑定后可空 prompt」。
 *
 * 导入 session-files 的方式与 automation-scheduler.test.mjs 相同：在动态 import
 * **之前**注入 process.parentPort 桩并把配置目录指向临时目录；不调用 start()，
 * 不启动任何常驻循环。
 */
import { fileURLToPath } from "node:url";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const ROOT = mkdtempSync(join(tmpdir(), "zw-playbook-ipc-"));
process.env.ZEROWORK_CONFIG_DIR = join(ROOT, "config");
process.env.ZEROWORK_RESOURCES_DIR = fileURLToPath(new URL("../../resources", import.meta.url));
process.parentPort = { postMessage() {}, on() {} };

const { handlers, currentBucket, eventLog, saveAutomation } = await import(
	"../../src/main/daemon/session-files.js"
);
const { INVOKE } = await import("../../src/shared/ipc.js");

afterAll(() => {
	rmSync(ROOT, { recursive: true, force: true });
});

const WS = join(ROOT, "workspace");
mkdirSync(WS, { recursive: true });

const BODY_MARKER = "这是一段不该进事件日志的正文";
const INPUT_MARKER = "机密输入内容-九二一";

function invoke(channel, ...args) {
	return handlers[channel](args);
}

async function saveSamplePlaybook(overrides = {}) {
	const result = await invoke(INVOKE.playbookSave, {
		name: "测试剧本",
		description: "用于单测",
		quick: false,
		inputs: [
			{ key: "source", label: "输入内容", placeholder: "", required: true, default: "" },
		],
		body: `请处理 {{source}}。${BODY_MARKER}`,
		...overrides,
	});
	expect(result.ok, JSON.stringify(result)).toBe(true);
	return result.playbook;
}

function eventLogText() {
	return readdirSync(eventLog.dir)
		.filter((name) => name.endsWith(".jsonl"))
		.map((name) => readFileSync(join(eventLog.dir, name), "utf8"))
		.join("\n");
}

describe("playbook IPC —— 工作区边界", () => {
	it("无工作区时 list / compose / save / delete / run 都回 no-workspace", async () => {
		const previousCwd = currentBucket.cwd;
		currentBucket.cwd = "";
		try {
			for (const channel of [
				INVOKE.playbookList,
				INVOKE.playbookCompose,
				INVOKE.playbookSave,
				INVOKE.playbookDelete,
				INVOKE.playbookRun,
			]) {
				const result = await invoke(channel, { id: "x", inputs: {} });
				expect(result.ok, `${channel} 应失败`).toBe(false);
				expect(result.reason).toBe("no-workspace");
				expect(result.message).toContain("工作空间");
			}
		} finally {
			currentBucket.cwd = previousCwd;
		}
	});

	it("示例不依赖工作区（不写盘，返回 3 个）", async () => {
		const previousCwd = currentBucket.cwd;
		currentBucket.cwd = "";
		try {
			const samples = await invoke(INVOKE.playbookSamples);
			expect(samples.ok).toBe(true);
			expect(samples.samples).toHaveLength(3);
		} finally {
			currentBucket.cwd = previousCwd;
		}
	});
});

describe("playbook IPC —— 保存 / 列表 / 组装 / 删除", () => {
	it("往返正常；事件日志记 id/名称但不记正文", async () => {
		currentBucket.cwd = WS;
		const saved = await saveSamplePlaybook();
		expect(saved.id).toBe("测试剧本");
		expect(saved.name).toBe("测试剧本");

		const list = await invoke(INVOKE.playbookList);
		expect(list.ok).toBe(true);
		expect(list.root).toBe(WS);
		expect(list.hasWorkspace).toBe(true);
		expect(list.playbooks.map((book) => book.id)).toContain(saved.id);

		const composed = await invoke(INVOKE.playbookCompose, {
			id: saved.id,
			inputs: { source: "本周完成 A" },
		});
		expect(composed.ok).toBe(true);
		expect(composed.prompt).toContain("本周完成 A");
		expect(composed.playbook).toEqual({ id: saved.id, name: saved.name });

		const missingInput = await invoke(INVOKE.playbookCompose, { id: saved.id, inputs: {} });
		expect(missingInput.ok).toBe(false);
		expect(missingInput.reason).toBe("missing-required");

		const missingBook = await invoke(INVOKE.playbookCompose, { id: "nope", inputs: {} });
		expect(missingBook.ok).toBe(false);
		expect(missingBook.reason).toBe("not-found");

		const deleted = await invoke(INVOKE.playbookDelete, { id: saved.id });
		expect(deleted).toEqual({ ok: true, id: saved.id });

		const log = eventLogText();
		const savedEvent = log
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line))
			.find((entry) => entry.kind === "playbook_saved" && entry.id === saved.id);
		expect(savedEvent).toMatchObject({ kind: "playbook_saved", id: saved.id, name: saved.name });
		expect(log).toContain("playbook_deleted");
		expect(log).not.toContain(BODY_MARKER);
	});
});

describe("playbookRun —— 校验顺序与 no-model 守卫", () => {
	it("缺模型时在 newTask 之前失败，不留下空会话", async () => {
		currentBucket.cwd = WS;
		const book = await saveSamplePlaybook({ id: "run-guard", name: "运行守卫" });
		const beforeEntries = currentBucket.conversation.entries.length;
		const beforeConversation = currentBucket.conversation;

		const result = await invoke(INVOKE.playbookRun, {
			id: book.id,
			inputs: { source: "内容" },
		});
		expect(result.ok).toBe(false);
		expect(result.reason).toBe("no-model");
		expect(result.message).toContain("还没有选择模型");
		// newTask 没被调用：桶与宿主都没变
		expect(currentBucket.conversation).toBe(beforeConversation);
		expect(currentBucket.conversation.entries.length).toBe(beforeEntries);
		expect(currentBucket.hostPromise).toBeUndefined();

		const badInputs = await invoke(INVOKE.playbookRun, { id: book.id, inputs: {} });
		expect(badInputs.ok).toBe(false);
		expect(badInputs.reason).toBe("missing-required");
	});
});

describe("saveAutomation —— 剧本绑定三态与 prompt 规则", () => {
	const SCHEDULE = { type: "daily", time: "09:00" };

	it("绑定剧本时 prompt 可空；输入经校验后落盘", async () => {
		const book = await saveSamplePlaybook({ id: "auto-book", name: "自动化剧本" });
		const task = saveAutomation({
			name: "自动化周报",
			prompt: "",
			cwd: WS,
			schedule: SCHEDULE,
			playbook: { id: book.id, inputs: { source: `  ${INPUT_MARKER}  ` } },
		});
		expect(task.prompt).toBe("");
		expect(task.playbook).toEqual({ id: book.id, inputs: { source: INPUT_MARKER } });

		const log = eventLogText();
		const bindingEvent = log
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line))
			.find((entry) => entry.kind === "automation_playbook_saved" && entry.taskId === task.id);
		expect(bindingEvent).toMatchObject({
			kind: "automation_playbook_saved",
			taskId: task.id,
			playbookId: book.id,
		});
		expect(log).not.toContain(INPUT_MARKER);
	});

	it("未绑定剧本时 prompt 仍必填", () => {
		expect(() =>
			saveAutomation({
				name: "无剧本",
				prompt: "   ",
				cwd: WS,
				schedule: SCHEDULE,
			}),
		).toThrow(/任务内容不能为空/u);
	});

	it("绑定校验：id 非法 / 剧本不存在 / 缺必填输入都抛可诊断错误", async () => {
		await saveSamplePlaybook({ id: "auto-book", name: "自动化剧本" });
		expect(() =>
			saveAutomation({
				name: "坏 id",
				prompt: "",
				cwd: WS,
				schedule: SCHEDULE,
				playbook: { id: "../evil", inputs: {} },
			}),
		).toThrow(/剧本 id 不合法/u);

		expect(() =>
			saveAutomation({
				name: "不存在",
				prompt: "",
				cwd: WS,
				schedule: SCHEDULE,
				playbook: { id: "ghost", inputs: {} },
			}),
		).toThrow(/无法绑定剧本.*找不到剧本/u);

		expect(() =>
			saveAutomation({
				name: "缺输入",
				prompt: "",
				cwd: WS,
				schedule: SCHEDULE,
				playbook: { id: "auto-book", inputs: {} },
			}),
		).toThrow(/剧本输入不合法.*必填输入/u);
	});

	it("编辑时 playbook:undefined 沿用原件、playbook:null 清除", async () => {
		const book = await saveSamplePlaybook({ id: "auto-keep", name: "沿用剧本" });
		const created = saveAutomation({
			name: "沿用测试",
			prompt: "补充说明",
			cwd: WS,
			schedule: SCHEDULE,
			playbook: { id: book.id, inputs: { source: "输入 A" } },
		});

		const kept = saveAutomation({
			id: created.id,
			name: "沿用测试-改名",
			prompt: "新的补充说明",
			cwd: WS,
			schedule: SCHEDULE,
		});
		expect(kept.playbook).toEqual({ id: book.id, inputs: { source: "输入 A" } });

		const cleared = saveAutomation({
			id: created.id,
			name: "沿用测试-清除",
			prompt: "仍然有任务内容",
			cwd: WS,
			schedule: SCHEDULE,
			playbook: null,
		});
		expect("playbook" in cleared).toBe(false);
	});
});
