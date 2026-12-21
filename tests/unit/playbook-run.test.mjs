/**
 * 剧本运行编排（`src/main/daemon/playbook-run.js`）与自动化绑定形状校验的单测。
 *
 * 盯住三类容易静默坏掉的语义：
 *   1. 读取 / 输入校验失败必须原样带 `reason` 与可读 `message`，不能被吞成空提示词；
 *   2. 自动化绑定剧本时「剧本不可用」是失败，**不回落 `task.prompt` / 空串**；
 *   3. `tasks.json` 里手改出来的非法 playbook 形状在 `parseTask` 读取时就响亮报错。
 *
 * 只使用临时目录与注入的 reader；不启动 Electron、不调用真实模型。
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseTask } from "../../src/main/daemon/automation.js";
import { savePlaybook } from "../../src/main/daemon/playbooks.js";
import {
	composeAutomationPlaybookPrompt,
	composePlaybookRun,
} from "../../src/main/daemon/playbook-run.js";

const roots = [];

function tempWorkspace() {
	const dir = mkdtempSync(join(tmpdir(), "zerowork-playbook-run-"));
	roots.push(dir);
	mkdirSync(dir, { recursive: true });
	return dir;
}

afterEach(() => {
	for (const dir of roots) rmSync(dir, { recursive: true, force: true });
	roots.length = 0;
});

const PLAYBOOK = {
	id: "weekly-report",
	name: "周报汇总",
	description: "把本周记录整理成周报",
	quick: false,
	inputs: [
		{ key: "source", label: "本周记录", placeholder: "", required: true, default: "" },
		{ key: "audience", label: "汇报对象", placeholder: "", required: false, default: "团队" },
	],
	body: "请根据以下记录整理周报：\n\n{{source}}\n\n汇报对象：{{audience}}",
};

function readerFor(playbooks) {
	const map = new Map(playbooks.map((book) => [book.id, book]));
	const calls = [];
	const read = ({ cwd, id }) => {
		calls.push({ cwd, id });
		const book = map.get(id);
		if (book === undefined) {
			return { ok: false, reason: "not-found", message: `找不到剧本：${id}` };
		}
		return { ok: true, playbook: book };
	};
	read.calls = calls;
	return read;
}

describe("composePlaybookRun —— 读取 → 校验 → 组装", () => {
	it("成功：组装出含剧本名、输入与插值正文的提示词，并返回 { id, name }", () => {
		const read = readerFor([PLAYBOOK]);
		const result = composePlaybookRun({
			cwd: "/tmp/ws",
			id: "weekly-report",
			inputs: { source: "  完成 A 项  ", audience: "直属领导" },
			readPlaybook: read,
		});

		expect(result.ok).toBe(true);
		expect(result.playbook).toEqual({ id: "weekly-report", name: "周报汇总" });
		expect(result.prompt).toContain("# 剧本：周报汇总");
		expect(result.prompt).toContain("完成 A 项");
		expect(result.prompt).toContain("直属领导");
		expect(read.calls).toEqual([{ cwd: "/tmp/ws", id: "weekly-report" }]);
	});

	it("未填的可选输入使用默认值", () => {
		const result = composePlaybookRun({
			cwd: "/tmp/ws",
			id: "weekly-report",
			inputs: { source: "完成 B" },
			readPlaybook: readerFor([PLAYBOOK]),
		});
		expect(result.ok).toBe(true);
		expect(result.prompt).toContain("汇报对象：团队");
	});

	it("剧本不存在：原样透传读取层的失败", () => {
		const result = composePlaybookRun({
			cwd: "/tmp/ws",
			id: "missing",
			inputs: {},
			readPlaybook: readerFor([PLAYBOOK]),
		});
		expect(result).toEqual({
			ok: false,
			reason: "not-found",
			message: "找不到剧本：missing",
		});
	});

	it("缺必填输入：返回 missing-required，不产出提示词", () => {
		const result = composePlaybookRun({
			cwd: "/tmp/ws",
			id: "weekly-report",
			inputs: {},
			readPlaybook: readerFor([PLAYBOOK]),
		});
		expect(result.ok).toBe(false);
		expect(result.reason).toBe("missing-required");
		expect(result.message).toContain("本周记录");
		expect("prompt" in result).toBe(false);
	});

	it("与 playbooks.js / playbook-core.js 共用同一套解析与插值口径（真实临时工作区）", () => {
		const ws = tempWorkspace();
		const saved = savePlaybook({
			cwd: ws,
			id: "weekly-report",
			name: PLAYBOOK.name,
			description: PLAYBOOK.description,
			quick: false,
			inputs: PLAYBOOK.inputs,
			body: PLAYBOOK.body,
		});
		expect(saved.ok, JSON.stringify(saved)).toBe(true);

		const result = composePlaybookRun({
			cwd: ws,
			id: "weekly-report",
			inputs: { source: "完成 C", audience: "老板" },
		});
		expect(result.ok).toBe(true);
		expect(result.playbook).toEqual({ id: "weekly-report", name: "周报汇总" });
		expect(result.prompt).toContain("# 剧本：周报汇总");
		expect(result.prompt).toContain("完成 C");
		expect(result.prompt).toContain("汇报对象：老板");

		const missing = composePlaybookRun({ cwd: ws, id: "missing", inputs: {} });
		expect(missing.ok).toBe(false);
		expect(missing.reason).toBe("not-found");

		const badId = composePlaybookRun({ cwd: ws, id: "../evil", inputs: {} });
		expect(badId.ok).toBe(false);
		expect(badId.reason).toBe("invalid-id");
	});
});

describe("composeAutomationPlaybookPrompt —— 自动化触发的提示词", () => {
	it("未绑定剧本：行为与引入前一致（task.prompt 原样返回，不读盘）", () => {
		let called = false;
		const result = composeAutomationPlaybookPrompt(
			{ cwd: "/tmp/ws", prompt: "整理昨天的变更" },
			{
				readPlaybook: () => {
					called = true;
					throw new Error("不该读盘");
				},
			},
		);
		expect(result).toEqual({
			ok: true,
			prompt: "整理昨天的变更",
			playbook: undefined,
		});
		expect(called).toBe(false);
	});

	it("未绑定剧本且 prompt 缺失：返回空串而不是 undefined", () => {
		expect(composeAutomationPlaybookPrompt({ cwd: "/tmp/ws" })).toEqual({
			ok: true,
			prompt: "",
			playbook: undefined,
		});
	});

	it("绑定剧本：用剧本组装提示词并返回剧本标识", () => {
		const result = composeAutomationPlaybookPrompt(
			{
				cwd: "/tmp/ws",
				prompt: "",
				playbook: { id: "weekly-report", inputs: { source: "本周完成 D" } },
			},
			{ readPlaybook: readerFor([PLAYBOOK]) },
		);
		expect(result.ok).toBe(true);
		expect(result.playbook).toEqual({ id: "weekly-report", name: "周报汇总" });
		expect(result.prompt).toContain("# 剧本：周报汇总");
		expect(result.prompt).toContain("本周完成 D");
		expect(result.prompt).not.toContain("## 补充说明");
	});

	it("task.prompt 非空时追加为「补充说明」，不覆盖剧本正文", () => {
		const result = composeAutomationPlaybookPrompt(
			{
				cwd: "/tmp/ws",
				prompt: "  发给直属领导  ",
				playbook: { id: "weekly-report", inputs: { source: "本周完成 E" } },
			},
			{ readPlaybook: readerFor([PLAYBOOK]) },
		);
		expect(result.ok).toBe(true);
		expect(result.prompt).toContain("本周完成 E");
		expect(result.prompt.endsWith("\n\n## 补充说明\n发给直属领导")).toBe(true);
	});

	it("task.prompt 只有空白时视为没有补充说明", () => {
		const result = composeAutomationPlaybookPrompt(
			{
				cwd: "/tmp/ws",
				prompt: "   \n ",
				playbook: { id: "weekly-report", inputs: { source: "本周完成 F" } },
			},
			{ readPlaybook: readerFor([PLAYBOOK]) },
		);
		expect(result.ok).toBe(true);
		expect(result.prompt).not.toContain("补充说明");
	});

	it("绑定剧本但剧本不可用：失败且**不回落**为 task.prompt 或空提示词", () => {
		const result = composeAutomationPlaybookPrompt(
			{
				cwd: "/tmp/ws",
				prompt: "这条旧文本不能被静默拿来跑",
				playbook: { id: "deleted-book", inputs: {} },
			},
			{ readPlaybook: readerFor([PLAYBOOK]) },
		);
		expect(result.ok).toBe(false);
		expect(result.reason).toBe("not-found");
		expect(result.message.startsWith("剧本不可用：")).toBe(true);
		expect("prompt" in result).toBe(false);
	});

	it("绑定剧本但必填输入缺失：失败并保留 missing-required", () => {
		const result = composeAutomationPlaybookPrompt(
			{
				cwd: "/tmp/ws",
				prompt: "",
				playbook: { id: "weekly-report", inputs: {} },
			},
			{ readPlaybook: readerFor([PLAYBOOK]) },
		);
		expect(result.ok).toBe(false);
		expect(result.reason).toBe("missing-required");
		expect(result.message.startsWith("剧本不可用：")).toBe(true);
		expect("prompt" in result).toBe(false);
	});

	it("绑定的形状不对（直接调用时）：失败并给出 invalid-playbook", () => {
		const result = composeAutomationPlaybookPrompt(
			{ cwd: "/tmp/ws", prompt: "x", playbook: "weekly-report" },
			{ readPlaybook: readerFor([PLAYBOOK]) },
		);
		expect(result.ok).toBe(false);
		expect(result.reason).toBe("invalid-playbook");
	});

	it("fileTriggerPrompt 在最终提示词上生效（绑定与未绑定两条路径）", () => {
		const wrap = (base) => `[文件变化触发]\n任务指令：${base}`;
		const bound = composeAutomationPlaybookPrompt(
			{
				cwd: "/tmp/ws",
				prompt: "补充",
				playbook: { id: "weekly-report", inputs: { source: "G" } },
			},
			{ readPlaybook: readerFor([PLAYBOOK]), fileTriggerPrompt: wrap },
		);
		expect(bound.ok).toBe(true);
		expect(bound.prompt.startsWith("[文件变化触发]\n任务指令：# 剧本：周报汇总")).toBe(true);
		expect(bound.prompt.endsWith("\n\n## 补充说明\n补充")).toBe(true);

		const plain = composeAutomationPlaybookPrompt(
			{ cwd: "/tmp/ws", prompt: "整理报告" },
			{ fileTriggerPrompt: wrap },
		);
		expect(plain.ok).toBe(true);
		expect(plain.prompt).toBe("[文件变化触发]\n任务指令：整理报告");
		expect(plain.playbook).toBeUndefined();
	});

	it("真实工作区：缺剧本的绑定同样失败（读盘路径与注入路径一致）", () => {
		const ws = tempWorkspace();
		const result = composeAutomationPlaybookPrompt({
			cwd: ws,
			prompt: "",
			playbook: { id: "not-there", inputs: {} },
		});
		expect(result.ok).toBe(false);
		expect(result.reason).toBe("not-found");
		expect(result.message.startsWith("剧本不可用：")).toBe(true);
	});
});

describe("parseTask —— 自动化绑定的 playbook 形状校验", () => {
	const WS = "/tmp/ws";
	const SCHEDULE = { type: "daily", time: "09:00" };

	function taskWith(overrides = {}) {
		return {
			id: "task-1",
			name: "周报",
			prompt: "",
			schedule: SCHEDULE,
			status: "active",
			cwd: WS,
			runs: [],
			createdAt: 1,
			updatedAt: 1,
			nextRunAt: 2,
			...overrides,
		};
	}

	it("接受合法的 playbook 绑定（含 inputs），原样保留字段", () => {
		const task = parseTask(
			taskWith({ playbook: { id: "weekly-report", inputs: { source: "本周完成" } } }),
			0,
			"tasks.json",
			"darwin",
		);
		expect(task.playbook).toEqual({
			id: "weekly-report",
			inputs: { source: "本周完成" },
		});
	});

	it("允许省略 inputs（运行时会按缺必填处理，形状本身合法）", () => {
		const task = parseTask(
			taskWith({ playbook: { id: "weekly-report" } }),
			0,
			"tasks.json",
			"darwin",
		);
		expect(task.playbook).toEqual({ id: "weekly-report" });
	});

	it("缺省 playbook 表示未绑定，老任务不受影响", () => {
		const task = parseTask(taskWith(), 0, "tasks.json", "darwin");
		expect(task.playbook).toBeUndefined();
	});

	it("非对象 / null / 数组一律报错并指明第几个任务", () => {
		for (const bad of ["weekly-report", null, [], 42]) {
			expect(
				() => parseTask(taskWith({ playbook: bad }), 1, "tasks.json", "darwin"),
				`playbook=${JSON.stringify(bad)} 应被拒绝`,
			).toThrow(/tasks\.json 第 2 个任务.*playbook 绑定不是对象/u);
		}
	});

	it("playbook.id 非法（路径穿越 / 空串 / 非字符串）一律报错", () => {
		for (const id of ["../evil", "", "a/b", "a.b", 123]) {
			expect(
				() => parseTask(taskWith({ playbook: { id } }), 0, "tasks.json", "darwin"),
				`id=${JSON.stringify(id)} 应被拒绝`,
			).toThrow(/playbook\.id 非法/u);
		}
	});

	it("playbook.inputs 必须是字符串值对象", () => {
		expect(() =>
			parseTask(taskWith({ playbook: { id: "weekly-report", inputs: "x" } }), 0, "tasks.json", "darwin"),
		).toThrow(/playbook\.inputs 必须是键值对象/u);
		expect(() =>
			parseTask(taskWith({ playbook: { id: "weekly-report", inputs: [1] } }), 0, "tasks.json", "darwin"),
		).toThrow(/playbook\.inputs 必须是键值对象/u);
		expect(() =>
			parseTask(
				taskWith({ playbook: { id: "weekly-report", inputs: { source: 1 } } }),
				0,
				"tasks.json",
				"darwin",
			),
		).toThrow(/playbook\.inputs\.source 必须是文本/u);
	});
});
