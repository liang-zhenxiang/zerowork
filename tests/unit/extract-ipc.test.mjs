/**
 * 资料抽取台 IPC 接线单测（`src/main/daemon/session-files.js`，#771）。
 *
 * 盯住只有把 daemon 模块真的加载起来才看得清的几条：
 *   1. 无工作区 / 临时任务目录时列表、方案读写、开始与导出回 `no-workspace`；
 *   2. 工作区文件清单含 `.pdf` 等五种扩展名，返回相对路径；
 *   3. 方案保存 / 列表 / 删除经 IPC 走通，审计与事件日志只记文件名 / 标识，
 *      不记补充说明或字段说明正文；
 *   4. 开始入口按 `schemaId` 读取方案、按 `schema` 内联方案；无模型门在创建
 *      作业前拒绝并只记原因；
 *   5. 未知 jobId 的状态 / 取消 / 编辑 / 纳入 / 导出都是可读失败（不抛）。
 *
 * 导入 session-files 的方式与 batch-docs-ipc.test.mjs 相同：在动态 import 之前
 * 注入 process.parentPort 桩并把配置目录指向临时目录；不调用 start()。
 */
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const ROOT = mkdtempSync(join(tmpdir(), "zw-extract-ipc-"));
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
writeFileSync(join(WS, "a.md"), "甲方：甲公司");
writeFileSync(join(WS, "b.txt"), "会议纪要");
writeFileSync(join(WS, "c.pdf"), "%PDF-1.4");
writeFileSync(join(WS, "d.docx"), "PK");
writeFileSync(join(WS, "e.markdown"), "# 标题");
writeFileSync(join(WS, "ignore.json"), "{}");
mkdirSync(join(WS, "sub"), { recursive: true });
writeFileSync(join(WS, "sub", "f.md"), "子目录文档");

const INSTRUCTION_MARKER = "机密补充说明正文-五三一";
const FIELD_DESCRIPTION_MARKER = "机密字段说明正文-五三二";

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

describe("extract IPC —— 通道与工作区边界", () => {
	it("10 条通道都已注册且对应 handler 存在", () => {
		const channels = [
			INVOKE.extractListFiles,
			INVOKE.extractListSchemas,
			INVOKE.extractSaveSchema,
			INVOKE.extractDeleteSchema,
			INVOKE.extractStart,
			INVOKE.extractState,
			INVOKE.extractCancel,
			INVOKE.extractUpdateCell,
			INVOKE.extractSetIncluded,
			INVOKE.extractExport,
		];
		for (const channel of channels) {
			expect(typeof handlers[channel], channel).toBe("function");
		}
	});

	it("无工作区时列表 / 方案读写 / 开始 / 导出回 no-workspace，状态回空", async () => {
		await withCwd("", async () => {
			for (const channel of [
				INVOKE.extractListFiles,
				INVOKE.extractListSchemas,
				INVOKE.extractSaveSchema,
				INVOKE.extractDeleteSchema,
				INVOKE.extractStart,
				INVOKE.extractExport,
			]) {
				const result = await invoke(channel, {});
				expect(result, channel).toMatchObject({ ok: false, reason: "no-workspace" });
			}
			const state = await invoke(INVOKE.extractState);
			expect(state).toEqual({ ok: true, job: null, jobs: [] });
		});
	});

	it("临时任务目录不算工作区", async () => {
		await withCwd(tempTasksDir(), async () => {
			expect(await invoke(INVOKE.extractListFiles)).toMatchObject({ ok: false, reason: "no-workspace" });
			expect(await invoke(INVOKE.extractListSchemas)).toMatchObject({ ok: false, reason: "no-workspace" });
			expect(
				await invoke(INVOKE.extractStart, { paths: ["a.md"], schema: { name: "x", fields: [{ key: "a" }] } }),
			).toMatchObject({ ok: false, reason: "no-workspace" });
		});
	});
});

describe("extract IPC —— 文件清单与方案存储", () => {
	it("工作区文件清单含 pdf/docx/md/markdown/txt，返回相对路径并忽略 json", async () => {
		await withCwd(WS, async () => {
			const listed = await invoke(INVOKE.extractListFiles);
			expect(listed.ok).toBe(true);
			expect(listed.root).toBe(WS);
			expect(listed.files.map((file) => file.path.replace(/\\/g, "/")).sort()).toEqual(
				["a.md", "b.txt", "c.pdf", "d.docx", "e.markdown", "sub/f.md"].sort(),
			);
			expect(listed.truncated).toBe(false);
		});
	});

	it("方案保存 / 列表 / 删除走通；审计与事件日志只记文件名不记正文；内置示例随列表返回", async () => {
		await withCwd(WS, async () => {
			const initial = await invoke(INVOKE.extractListSchemas);
			expect(initial.ok).toBe(true);
			expect(initial.samples.map((item) => item.name)).toEqual(["合同关键信息", "会议行动项"]);
			expect(initial.schemas).toEqual([]);
			expect(initial.unloaded).toEqual([]);

			const saved = await invoke(INVOKE.extractSaveSchema, {
				name: "单测方案",
				description: "用于 IPC 单测",
				instruction: INSTRUCTION_MARKER,
				fields: [
					{ key: "party", label: "甲方", type: "text", description: FIELD_DESCRIPTION_MARKER },
					{ key: "amount", label: "金额", type: "number", required: false },
				],
			});
			expect(saved.ok, JSON.stringify(saved)).toBe(true);
			expect(saved.schema.id).toBe("单测方案");
			expect(saved.updated).toBe(false);
			const schemaPath = join(WS, ".zerowork", "extractors", "单测方案.json");
			expect(existsSync(schemaPath)).toBe(true);
			expect(readFileSync(schemaPath, "utf8")).toContain(INSTRUCTION_MARKER);

			const listed = await invoke(INVOKE.extractListSchemas);
			expect(listed.schemas.map((item) => item.id)).toEqual(["单测方案"]);
			expect(listed.schemas[0].fields).toHaveLength(2);

			writeFileSync(join(WS, ".zerowork", "extractors", "坏文件.json"), "{ not json");
			const withBad = await invoke(INVOKE.extractListSchemas);
			expect(withBad.schemas.map((item) => item.id)).toEqual(["单测方案"]);
			expect(withBad.unloaded).toHaveLength(1);
			expect(withBad.unloaded[0].fileName).toBe("坏文件.json");

			expect(
				await invoke(INVOKE.extractSaveSchema, { name: "", fields: [{ key: "a" }] }),
			).toMatchObject({ ok: false, reason: "invalid-schema" });
			expect(
				await invoke(INVOKE.extractSaveSchema, { id: "../evil", name: "x", fields: [{ key: "a" }] }),
			).toMatchObject({ ok: false, reason: "invalid-id" });

			const deleted = await invoke(INVOKE.extractDeleteSchema, { id: "单测方案" });
			expect(deleted).toEqual({ ok: true, id: "单测方案" });
			expect(existsSync(schemaPath)).toBe(false);
			expect(await invoke(INVOKE.extractDeleteSchema, { id: "单测方案" })).toMatchObject({
				ok: false,
				reason: "not-found",
			});

			const entries = eventEntries().filter(
				(entry) => entry.kind === "extract_schema_saved" || entry.kind === "extract_schema_deleted",
			);
			expect(entries.map((entry) => entry.kind)).toEqual([
				"extract_schema_saved",
				"extract_schema_deleted",
			]);
			expect(entries[0]).toMatchObject({ id: "单测方案", updated: false });
			expect(eventLogText()).not.toContain(INSTRUCTION_MARKER);
			expect(eventLogText()).not.toContain(FIELD_DESCRIPTION_MARKER);

			const audits = auditLogText();
			expect(audits).toContain("抽取方案保存：单测方案.json");
			expect(audits).toContain("抽取方案删除：单测方案.json");
			expect(audits).not.toContain(INSTRUCTION_MARKER);
			expect(audits).not.toContain(FIELD_DESCRIPTION_MARKER);
		});
	});
});

describe("extract IPC —— 开始、模型门与未知作业", () => {
	it("按 schemaId 读取方案；缺方案 / 坏路径 / 无模型都在创建作业前拒绝，事件日志不记正文", async () => {
		await withCwd(WS, async () => {
			const missing = await invoke(INVOKE.extractStart, {
				paths: ["a.md"],
				schemaId: "不存在的方案",
			});
			expect(missing).toMatchObject({ ok: false, reason: "not-found" });

			const noSchema = await invoke(INVOKE.extractStart, { paths: ["a.md"] });
			expect(noSchema).toMatchObject({ ok: false, reason: "invalid-schema" });
			expect(noSchema.message).toContain("抽取方案");

			const saved = await invoke(INVOKE.extractSaveSchema, {
				name: "模型门方案",
				instruction: INSTRUCTION_MARKER,
				fields: [{ key: "party", label: "甲方", type: "text", description: FIELD_DESCRIPTION_MARKER }],
			});
			expect(saved.ok).toBe(true);

			const outside = await invoke(INVOKE.extractStart, {
				paths: ["../outside.md"],
				schemaId: saved.schema.id,
			});
			expect(outside).toMatchObject({ ok: false, reason: "outside-workspace" });

			const started = await invoke(INVOKE.extractStart, {
				paths: ["a.md", "c.pdf"],
				schemaId: saved.schema.id,
				instruction: "额外补充-五三三",
			});
			expect(started).toMatchObject({ ok: false, reason: "no-model" });
			expect(started.message).toContain("模型");

			const inline = await invoke(INVOKE.extractStart, {
				paths: ["a.md"],
				schema: {
					name: "内联方案",
					instruction: INSTRUCTION_MARKER,
					fields: [{ key: "party", label: "甲方", type: "text" }],
				},
			});
			expect(inline).toMatchObject({ ok: false, reason: "no-model" });

			const failures = eventEntries().filter((entry) => entry.kind === "extract_start_failed");
			expect(failures.length).toBeGreaterThanOrEqual(3);
			for (const entry of failures) {
				expect(entry).not.toHaveProperty("instruction");
				expect(entry).not.toHaveProperty("paths");
				expect(entry).not.toHaveProperty("schema");
			}
			const text = eventLogText();
			expect(text).not.toContain(INSTRUCTION_MARKER);
			expect(text).not.toContain(FIELD_DESCRIPTION_MARKER);
			expect(text).not.toContain("额外补充-五三三");

			const state = await invoke(INVOKE.extractState);
			expect(state.ok).toBe(true);
			expect(state.job).toBeNull();
			expect(state.jobs).toEqual([]);
		});
	});

	it("未知 jobId 的状态 / 取消 / 编辑 / 纳入 / 导出都是可读失败（不抛）", async () => {
		await withCwd(WS, async () => {
			const state = await invoke(INVOKE.extractState, { jobId: "extract-nope" });
			expect(state).toEqual({ ok: true, job: null, jobs: [] });

			expect(await invoke(INVOKE.extractCancel, { jobId: "extract-nope" })).toMatchObject({
				ok: false,
				reason: "not-found",
			});
			expect(await invoke(INVOKE.extractCancel, "extract-nope")).toMatchObject({
				ok: false,
				reason: "not-found",
			});
			expect(
				await invoke(INVOKE.extractUpdateCell, {
					jobId: "extract-nope",
					rowIndex: 0,
					fieldKey: "party",
					value: "x",
				}),
			).toMatchObject({ ok: false, reason: "not-found" });
			expect(
				await invoke(INVOKE.extractSetIncluded, { jobId: "extract-nope", rowIndex: 0, included: false }),
			).toMatchObject({ ok: false, reason: "not-found" });
			expect(await invoke(INVOKE.extractExport, { jobId: "extract-nope", format: "csv" })).toMatchObject({
				ok: false,
				reason: "not-found",
			});
		});
	});
});
