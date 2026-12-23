/**
 * 批量文档 IPC 接线单测（`src/main/daemon/session-files.js`，#736）。
 *
 * 盯住只有把 daemon 模块真的加载起来才看得清的几条：
 *   1. 无工作区 / 临时任务目录时 `batchDocsListFiles` / `batchDocsStart` 回
 *      `no-workspace`，不静默读默认目录；
 *   2. 工作区文件清单返回相对路径；
 *   3. 未知 jobId 的状态 / 取消 / 接受 / 拒绝 / 导出都是可读失败（不抛）；
 *   4. `batchDocsStart` 带 `playbook` 时先组装剧本提示词（缺剧本直接失败）；
 *   5. 启动失败记事件日志但不记指令正文。
 *
 * 导入 session-files 的方式与 playbook-ipc.test.mjs 相同：在动态 import 之前注入
 * process.parentPort 桩并把配置目录指向临时目录；不调用 start()，不启动常驻循环。
 */
import { fileURLToPath } from "node:url";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const ROOT = mkdtempSync(join(tmpdir(), "zw-batch-docs-ipc-"));
process.env.ZEROWORK_CONFIG_DIR = join(ROOT, "config");
process.env.ZEROWORK_RESOURCES_DIR = fileURLToPath(new URL("../../resources", import.meta.url));
process.parentPort = { postMessage() {}, on() {} };

const { handlers, currentBucket, eventLog, tempTasksDir } = await import(
	"../../src/main/daemon/session-files.js"
);
const { INVOKE } = await import("../../src/shared/ipc.js");

afterAll(() => {
	rmSync(ROOT, { recursive: true, force: true });
});

const WS = join(ROOT, "workspace");
mkdirSync(WS, { recursive: true });
writeFileSync(join(WS, "a.md"), "原文A");
writeFileSync(join(WS, "b.txt"), "原文B");
writeFileSync(join(WS, "ignore.json"), "{}");

const INSTRUCTION_MARKER = "机密指令正文-七四二";

function invoke(channel, ...args) {
	return handlers[channel](args);
}

function eventLogText() {
	return readdirSync(eventLog.dir)
		.filter((name) => name.endsWith(".jsonl"))
		.map((name) => readFileSync(join(eventLog.dir, name), "utf8"))
		.join("\n");
}

function eventEntries() {
	return eventLogText()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

async function withCwd(cwd, fn) {
	const previous = currentBucket.cwd;
	currentBucket.cwd = cwd;
	try {
		return await fn();
	} finally {
		currentBucket.cwd = previous;
	}
}

describe("batchDocs IPC —— 工作区边界", () => {
	it("无工作区时 listFiles / start 回 no-workspace", async () => {
		await withCwd("", async () => {
			const listed = await invoke(INVOKE.batchDocsListFiles);
			expect(listed).toMatchObject({ ok: false, reason: "no-workspace" });
			const started = await invoke(INVOKE.batchDocsStart, {
				paths: ["a.md", "b.txt"],
				mode: "rewrite",
				instruction: "改写",
			});
			expect(started).toMatchObject({ ok: false, reason: "no-workspace" });
		});
	});

	it("临时任务目录不算工作区", async () => {
		await withCwd(tempTasksDir(), async () => {
			const listed = await invoke(INVOKE.batchDocsListFiles);
			expect(listed).toMatchObject({ ok: false, reason: "no-workspace" });
			const started = await invoke(INVOKE.batchDocsStart, {
				paths: ["a.md", "b.txt"],
				mode: "report",
				instruction: "审阅",
			});
			expect(started).toMatchObject({ ok: false, reason: "no-workspace" });
		});
	});

	it("工作区里列出可处理文档（相对路径，忽略非支持格式）", async () => {
		await withCwd(WS, async () => {
			const listed = await invoke(INVOKE.batchDocsListFiles);
			expect(listed.files.map((file) => file.path).sort()).toEqual(["a.md", "b.txt"]);
			expect(listed.truncated).toBe(false);
			expect(listed.skipped).toBe(0);
		});
	});
});

describe("batchDocs IPC —— 状态与未知作业", () => {
	it("未知 jobId 的状态 / 取消 / 接受 / 拒绝 / 导出均为可读失败", async () => {
		const state = await invoke(INVOKE.batchDocsState, { jobId: "batch-nope" });
		expect(state).toEqual({ ok: true, job: null, jobs: [] });

		const cancel = await invoke(INVOKE.batchDocsCancel, { jobId: "batch-nope" });
		expect(cancel).toMatchObject({ ok: false, reason: "not-found" });

		const accepted = await invoke(INVOKE.batchDocsAccept, { jobId: "batch-nope", index: 0 });
		expect(accepted).toMatchObject({ ok: false, reason: "not-found" });

		const rejected = await invoke(INVOKE.batchDocsReject, { jobId: "batch-nope", all: true });
		expect(rejected).toMatchObject({ ok: false, reason: "not-found" });

		const exported = await invoke(INVOKE.batchDocsExport, { jobId: "batch-nope" });
		expect(exported).toMatchObject({ ok: false, reason: "not-found" });
	});
});

describe("batchDocs IPC —— 剧本来源与启动失败留痕", () => {
	it("带 playbook 时先组装剧本；缺剧本直接失败", async () => {
		await withCwd(WS, async () => {
			const missing = await invoke(INVOKE.batchDocsStart, {
				paths: ["a.md", "b.txt"],
				mode: "rewrite",
				playbook: { id: "missing-book", inputs: {} },
			});
			expect(missing.ok).toBe(false);
			expect(missing.reason).toBe("not-found");
			expect(missing.message).toContain("剧本");
		});
	});

	it("有效剧本组装成功后仍走模型门；事件日志记失败原因但不记指令正文", async () => {
		await withCwd(WS, async () => {
			const saved = await invoke(INVOKE.playbookSave, {
				name: "批量审阅剧本",
				description: "用于单测",
				quick: false,
				inputs: [],
				body: `请逐份审阅。${INSTRUCTION_MARKER}`,
			});
			expect(saved.ok, JSON.stringify(saved)).toBe(true);

			const started = await invoke(INVOKE.batchDocsStart, {
				paths: ["a.md", "b.txt"],
				mode: "report",
				playbook: { id: saved.playbook.id, inputs: {} },
			});
			expect(started).toMatchObject({ ok: false, reason: "no-model" });
			expect(started.message).toContain("模型");

			const entries = eventEntries().filter((entry) => entry.kind === "batch_docs_start_failed");
			const latest = entries[entries.length - 1];
			expect(latest).toMatchObject({
				kind: "batch_docs_start_failed",
				mode: "report",
				source: "playbook",
				reason: "no-model",
			});
			expect(eventLogText()).not.toContain(INSTRUCTION_MARKER);

			// 没有创建任何批量作业
			const state = await invoke(INVOKE.batchDocsState);
			expect(state.ok).toBe(true);
			expect(state.jobs).toEqual([]);
		});
	});

	it("自定义指令启动失败同样不把指令写进事件日志", async () => {
		await withCwd(WS, async () => {
			const started = await invoke(INVOKE.batchDocsStart, {
				paths: ["a.md", "b.txt"],
				mode: "rewrite",
				instruction: INSTRUCTION_MARKER,
			});
			expect(started).toMatchObject({ ok: false, reason: "no-model" });

			const entries = eventEntries().filter((entry) => entry.kind === "batch_docs_start_failed");
			const latest = entries[entries.length - 1];
			expect(latest).toMatchObject({ source: "custom", reason: "no-model" });
			expect(eventLogText()).not.toContain(INSTRUCTION_MARKER);
		});
	});
});
