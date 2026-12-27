/**
 * 文档审阅规则台 IPC 接线单测（`src/main/daemon/session-files.js`，#783）。
 *
 * 盯住只有把 daemon 模块真的加载起来才看得清的几条：
 *   1. 无工作区 / 临时任务目录时列表、规则包读写、开始与导出回 `no-workspace`；
 *   2. 工作区文件清单含 `.pdf` 等五种扩展名，返回相对路径；
 *   3. 规则包保存 / 列表 / 删除经 IPC 走通，审计与事件日志只记文件名 / 标识，
 *      不记审阅口径或规则标题正文；内置示例随列表返回；
 *   4. 开始入口按 `rulesetId` 读取规则包、按 `ruleset` 内联规则包；无模型门在
 *      创建作业前拒绝并只记原因；
 *   5. 未知 jobId 的状态 / 取消 / 采纳状态 / 导出都是可读失败（不抛）。
 *
 * 导入 session-files 的方式与 extract-ipc.test.mjs 相同。
 */
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const ROOT = mkdtempSync(join(tmpdir(), "zw-review-ipc-"));
process.env.ZEROWORK_CONFIG_DIR = join(ROOT, "config");
process.env.ZEROWORK_RESOURCES_DIR = fileURLToPath(new URL("../../resources", import.meta.url));
process.parentPort = { postMessage() {}, on() {} };

const { handlers, currentBucket, eventLog, tempTasksDir } = await import(
	"../../src/main/daemon/session-files.js"
);
const { INVOKE } = await import("../../src/shared/ipc.js");
const { auditLogDir } = await import("../../src/main/daemon/audit.js");

afterAll(() => {
	rmSync(ROOT, { recursive: true, force: true });
});

const WS = join(ROOT, "workspace");
mkdirSync(WS, { recursive: true });
writeFileSync(join(WS, "a.md"), "甲方应在验收后 30 日内支付全部货款。");
writeFileSync(join(WS, "b.txt"), "会议纪要");
writeFileSync(join(WS, "c.pdf"), "%PDF-1.4");
writeFileSync(join(WS, "d.docx"), "PK");
writeFileSync(join(WS, "e.markdown"), "# 标题");
writeFileSync(join(WS, "ignore.json"), "{}");
mkdirSync(join(WS, "sub"), { recursive: true });
writeFileSync(join(WS, "sub", "f.md"), "子目录文档");

const INSTRUCTION_MARKER = "机密审阅口径正文-六三一";
const RULE_TITLE_MARKER = "机密规则标题-六三二";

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

function auditLogText() {
	const dir = auditLogDir();
	if (!existsSync(dir)) return "";
	return readdirSync(dir)
		.filter((name) => name.endsWith(".jsonl"))
		.map((name) => readFileSync(join(dir, name), "utf8"))
		.join("\n");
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

const RULE_PAYLOAD = [
	{ id: "payment_terms", title: RULE_TITLE_MARKER, severity: "high", instruction: INSTRUCTION_MARKER },
];

describe("review IPC —— 通道与工作区边界", () => {
	it("9 条通道都已注册且对应 handler 存在", () => {
		const channels = [
			INVOKE.reviewListFiles,
			INVOKE.reviewListRulesets,
			INVOKE.reviewSaveRuleset,
			INVOKE.reviewDeleteRuleset,
			INVOKE.reviewStart,
			INVOKE.reviewState,
			INVOKE.reviewCancel,
			INVOKE.reviewSetFindingIncluded,
			INVOKE.reviewExport,
		];
		for (const channel of channels) {
			expect(typeof handlers[channel], channel).toBe("function");
		}
	});

	it("无工作区时列表 / 规则包读写 / 开始 / 导出回 no-workspace，状态回空", async () => {
		await withCwd("", async () => {
			for (const channel of [
				INVOKE.reviewListFiles,
				INVOKE.reviewListRulesets,
				INVOKE.reviewSaveRuleset,
				INVOKE.reviewDeleteRuleset,
				INVOKE.reviewStart,
				INVOKE.reviewExport,
			]) {
				const result = await invoke(channel, {});
				expect(result, channel).toMatchObject({ ok: false, reason: "no-workspace" });
			}
			const state = await invoke(INVOKE.reviewState);
			expect(state).toEqual({ ok: true, job: null, jobs: [] });
		});
	});

	it("临时任务目录不算工作区", async () => {
		await withCwd(tempTasksDir(), async () => {
			expect(await invoke(INVOKE.reviewListFiles)).toMatchObject({ ok: false, reason: "no-workspace" });
			expect(await invoke(INVOKE.reviewListRulesets)).toMatchObject({ ok: false, reason: "no-workspace" });
			expect(
				await invoke(INVOKE.reviewStart, {
					paths: ["a.md"],
					ruleset: { name: "x", rules: [{ id: "a", instruction: "查" }] },
				}),
			).toMatchObject({ ok: false, reason: "no-workspace" });
		});
	});
});

describe("review IPC —— 文件清单与规则包存储", () => {
	it("工作区文件清单含五种扩展名，返回相对路径并忽略 json", async () => {
		await withCwd(WS, async () => {
			const listed = await invoke(INVOKE.reviewListFiles);
			expect(listed.ok).toBe(true);
			expect(listed.root).toBe(WS);
			expect(listed.files.map((file) => file.path.replace(/\\/g, "/")).sort()).toEqual(
				["a.md", "b.txt", "c.pdf", "d.docx", "e.markdown", "sub/f.md"].sort(),
			);
			expect(listed.truncated).toBe(false);
		});
	});

	it("规则包保存 / 列表 / 删除走通；审计与事件日志只记文件名不记正文；示例随列表返回", async () => {
		await withCwd(WS, async () => {
			const initial = await invoke(INVOKE.reviewListRulesets);
			expect(initial.ok).toBe(true);
			expect(initial.samples.map((item) => item.name)).toEqual(["合同风险审阅", "公文规范审阅"]);
			expect(initial.rulesets).toEqual([]);
			expect(initial.unloaded).toEqual([]);

			const saved = await invoke(INVOKE.reviewSaveRuleset, {
				name: "单测规则包",
				description: "用于 IPC 单测",
				rules: RULE_PAYLOAD,
			});
			expect(saved.ok, JSON.stringify(saved)).toBe(true);
			expect(saved.ruleset.id).toBe("单测规则包");
			expect(saved.updated).toBe(false);
			const filePath = join(WS, ".zerowork", "review-rules", "单测规则包.json");
			expect(existsSync(filePath)).toBe(true);
			expect(readFileSync(filePath, "utf8")).toContain(INSTRUCTION_MARKER);

			const listed = await invoke(INVOKE.reviewListRulesets);
			expect(listed.rulesets.map((item) => item.id)).toEqual(["单测规则包"]);
			expect(listed.rulesets[0].rules).toHaveLength(1);

			writeFileSync(join(WS, ".zerowork", "review-rules", "坏文件.json"), "{ not json");
			const withBad = await invoke(INVOKE.reviewListRulesets);
			expect(withBad.rulesets.map((item) => item.id)).toEqual(["单测规则包"]);
			expect(withBad.unloaded).toHaveLength(1);
			expect(withBad.unloaded[0].fileName).toBe("坏文件.json");

			expect(await invoke(INVOKE.reviewSaveRuleset, { name: "", rules: RULE_PAYLOAD })).toMatchObject({
				ok: false,
				reason: "invalid-ruleset",
			});
			expect(
				await invoke(INVOKE.reviewSaveRuleset, { id: "../evil", name: "x", rules: RULE_PAYLOAD }),
			).toMatchObject({ ok: false, reason: "invalid-id" });

			const deleted = await invoke(INVOKE.reviewDeleteRuleset, { id: "单测规则包" });
			expect(deleted).toEqual({ ok: true, id: "单测规则包" });
			expect(existsSync(filePath)).toBe(false);
			expect(await invoke(INVOKE.reviewDeleteRuleset, { id: "单测规则包" })).toMatchObject({
				ok: false,
				reason: "not-found",
			});

			const entries = eventEntries().filter(
				(entry) => entry.kind === "review_ruleset_saved" || entry.kind === "review_ruleset_deleted",
			);
			expect(entries.map((entry) => entry.kind)).toEqual(["review_ruleset_saved", "review_ruleset_deleted"]);
			expect(entries[0]).toMatchObject({ id: "单测规则包", updated: false });
			expect(eventLogText()).not.toContain(INSTRUCTION_MARKER);
			expect(eventLogText()).not.toContain(RULE_TITLE_MARKER);
			const audits = auditLogText();
			expect(audits).toContain("审阅规则包保存：单测规则包.json");
			expect(audits).toContain("审阅规则包删除：单测规则包.json");
			expect(audits).not.toContain(INSTRUCTION_MARKER);
			expect(audits).not.toContain(RULE_TITLE_MARKER);
		});
	});
});

describe("review IPC —— 开始、模型门与未知作业", () => {
	it("按 rulesetId 读取规则包；缺规则包 / 坏路径 / 无模型都在创建作业前拒绝，事件日志不记正文", async () => {
		await withCwd(WS, async () => {
			expect(await invoke(INVOKE.reviewStart, { paths: ["a.md"], rulesetId: "不存在" })).toMatchObject({
				ok: false,
				reason: "not-found",
			});
			const noRuleset = await invoke(INVOKE.reviewStart, { paths: ["a.md"] });
			expect(noRuleset).toMatchObject({ ok: false, reason: "invalid-ruleset" });
			expect(noRuleset.message).toContain("审阅规则包");
			const saved = await invoke(INVOKE.reviewSaveRuleset, {
				name: "模型门规则包",
				instruction: INSTRUCTION_MARKER,
				rules: RULE_PAYLOAD,
			});
			expect(saved.ok).toBe(true);
			const outside = await invoke(INVOKE.reviewStart, {
				paths: ["../outside.md"],
				rulesetId: saved.ruleset.id,
			});
			expect(outside).toMatchObject({ ok: false, reason: "outside-workspace" });
			const started = await invoke(INVOKE.reviewStart, {
				paths: ["a.md", "c.pdf"],
				rulesetId: saved.ruleset.id,
				instruction: "额外补充-六三三",
			});
			expect(started).toMatchObject({ ok: false, reason: "no-model" });
			expect(started.message).toContain("模型");
			const inline = await invoke(INVOKE.reviewStart, {
				paths: ["a.md"],
				ruleset: { name: "内联规则包", instruction: INSTRUCTION_MARKER, rules: RULE_PAYLOAD },
			});
			expect(inline).toMatchObject({ ok: false, reason: "no-model" });
			const failures = eventEntries().filter((entry) => entry.kind === "review_start_failed");
			expect(failures.length).toBeGreaterThanOrEqual(3);
			for (const entry of failures) {
				expect(entry).not.toHaveProperty("instruction");
				expect(entry).not.toHaveProperty("paths");
				expect(entry).not.toHaveProperty("ruleset");
			}
			const text = eventLogText();
			expect(text).not.toContain(INSTRUCTION_MARKER);
			expect(text).not.toContain(RULE_TITLE_MARKER);
			expect(text).not.toContain("额外补充-六三三");
			const state = await invoke(INVOKE.reviewState);
			expect(state.ok).toBe(true);
			expect(state.job).toBeNull();
			expect(state.jobs).toEqual([]);
		});
	});

	it("未知 jobId 的状态 / 取消 / 采纳状态 / 导出都是可读失败（不抛）", async () => {
		await withCwd(WS, async () => {
			expect(await invoke(INVOKE.reviewState, { jobId: "review-nope" })).toEqual({
				ok: true,
				job: null,
				jobs: [],
			});
			expect(await invoke(INVOKE.reviewCancel, { jobId: "review-nope" })).toMatchObject({
				ok: false,
				reason: "not-found",
			});
			expect(await invoke(INVOKE.reviewCancel, "review-nope")).toMatchObject({ ok: false, reason: "not-found" });
			expect(
				await invoke(INVOKE.reviewSetFindingIncluded, {
					jobId: "review-nope",
					fileIndex: 0,
					findingIndex: 0,
					included: false,
				}),
			).toMatchObject({ ok: false, reason: "not-found" });
			expect(await invoke(INVOKE.reviewExport, { jobId: "review-nope" })).toMatchObject({
				ok: false,
				reason: "not-found",
			});
		});
	});
});
