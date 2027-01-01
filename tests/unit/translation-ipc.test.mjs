/**
 * 双语对照翻译台 IPC 接线单测（`src/main/daemon/session-files.js`，#817）。
 */
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const ROOT = mkdtempSync(join(tmpdir(), "zw-translation-ipc-"));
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
const SOURCE_MARKER = "商务条款原文-七九八";
const TRANSLATION_MARKER = "Term source 甲方 marker";
const INSTRUCTION_MARKER = "补充要求-保持正式";
writeFileSync(join(WS, "a.md"), `# 标题\n\n${SOURCE_MARKER}`);
writeFileSync(join(WS, "b.txt"), "普通文本");
writeFileSync(join(WS, "c.markdown"), "# 标题");
writeFileSync(join(WS, "d.docx"), "not zip");
writeFileSync(join(WS, "e.pdf"), "%PDF");
writeFileSync(join(WS, "ignore.json"), "{}");
mkdirSync(join(WS, "sub"), { recursive: true });
writeFileSync(join(WS, "sub", "f.md"), "子目录");

const GLOSSARY = {
	name: "IPC测试术语表",
	description: "用于 IPC 单测",
	entries: [
		{ source: "甲方", target: TRANSLATION_MARKER },
		{ source: "合同", target: "Contract" },
	],
};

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

describe("translation IPC —— 通道与工作区边界", () => {
	it("10 条 invoke 通道都已注册", () => {
		const names = [
			"translationListFiles",
			"translationListGlossaries",
			"translationSaveGlossary",
			"translationDeleteGlossary",
			"translationStart",
			"translationState",
			"translationCancel",
			"translationUpdateParagraph",
			"translationRetranslateParagraph",
			"translationExport",
		];
		const channels = names.map((name) => {
			expect(typeof INVOKE[name], name).toBe("string");
			expect(typeof handlers[INVOKE[name]], INVOKE[name]).toBe("function");
			return INVOKE[name];
		});
		expect(new Set(channels).size).toBe(10);
	});

	it("无工作区时列表 / 术语表读写 / 开始 / 导出回 no-workspace，状态回空", async () => {
		await withCwd("", async () => {
			for (const channel of [
				INVOKE.translationListFiles,
				INVOKE.translationListGlossaries,
				INVOKE.translationSaveGlossary,
				INVOKE.translationDeleteGlossary,
				INVOKE.translationStart,
				INVOKE.translationExport,
			]) {
				expect(await invoke(channel, {}), channel).toMatchObject({ ok: false, reason: "no-workspace" });
			}
			expect(await invoke(INVOKE.translationState)).toEqual({ ok: true, job: null, jobs: [] });
		});
	});

	it("临时任务目录不算工作区", async () => {
		await withCwd(tempTasksDir(), async () => {
			expect(await invoke(INVOKE.translationListFiles)).toMatchObject({ ok: false, reason: "no-workspace" });
			expect(await invoke(INVOKE.translationStart, { paths: ["a.md"], targetLanguage: "en" })).toMatchObject({
				ok: false,
				reason: "no-workspace",
			});
		});
	});
});

describe("translation IPC —— 文件清单与术语表存储", () => {
	it("文件清单只含 .docx/.md/.markdown/.txt", async () => {
		await withCwd(WS, async () => {
			const listed = await invoke(INVOKE.translationListFiles);
			expect(listed.ok).toBe(true);
			expect(listed.root).toBe(WS);
			expect(listed.files.map((file) => file.path.replace(/\\/g, "/")).sort()).toEqual(
				["a.md", "b.txt", "c.markdown", "d.docx", "sub/f.md"].sort(),
			);
		});
	});

	it("术语表保存 / 编辑 / 删除走通，审计与事件不记术语正文，示例随列表返回", async () => {
		await withCwd(WS, async () => {
			const initial = await invoke(INVOKE.translationListGlossaries);
			expect(initial.ok).toBe(true);
			expect(initial.samples.map((item) => item.name)).toEqual(["中英商务术语", "中英产品术语"]);
			expect(initial.glossaries).toEqual([]);
			expect(initial.unloaded).toEqual([]);

			const saved = await invoke(INVOKE.translationSaveGlossary, GLOSSARY);
			expect(saved.ok, JSON.stringify(saved)).toBe(true);
			expect(saved.glossary.id).toBe("IPC测试术语表");
			expect(saved.updated).toBe(false);
			const filePath = join(WS, ".zerowork", "glossaries", "IPC测试术语表.json");
			expect(existsSync(filePath)).toBe(true);
			expect(readFileSync(filePath, "utf8")).toContain(TRANSLATION_MARKER);

			const edited = await invoke(INVOKE.translationSaveGlossary, {
				id: "IPC测试术语表",
				...GLOSSARY,
				description: "编辑后的描述",
			});
			expect(edited).toMatchObject({ ok: true, updated: true });
			expect(edited.glossary.description).toBe("编辑后的描述");

			expect(await invoke(INVOKE.translationSaveGlossary, { name: "", entries: GLOSSARY.entries })).toMatchObject({
				ok: false,
				reason: "invalid-glossary",
			});
			expect(
				await invoke(INVOKE.translationSaveGlossary, { id: "../evil", name: "x", ...GLOSSARY }),
			).toMatchObject({ ok: false, reason: "invalid-id" });

			writeFileSync(join(WS, ".zerowork", "glossaries", "坏文件.json"), "{ nope");
			const listed = await invoke(INVOKE.translationListGlossaries);
			expect(listed.glossaries.map((item) => item.id)).toEqual(["IPC测试术语表"]);
			expect(listed.unloaded).toHaveLength(1);

			const deleted = await invoke(INVOKE.translationDeleteGlossary, { id: "IPC测试术语表" });
			expect(deleted).toEqual({ ok: true, id: "IPC测试术语表" });
			expect(existsSync(filePath)).toBe(false);
			expect(await invoke(INVOKE.translationDeleteGlossary, { id: "IPC测试术语表" })).toMatchObject({
				ok: false,
				reason: "not-found",
			});

			const entries = eventEntries();
			const kinds = entries
				.filter(
					(entry) =>
						entry.kind === "translation_glossary_saved" || entry.kind === "translation_glossary_deleted",
				)
				.map((entry) => entry.kind);
			expect(kinds).toEqual([
				"translation_glossary_saved",
				"translation_glossary_saved",
				"translation_glossary_deleted",
			]);
			expect(eventLogText()).not.toContain(TRANSLATION_MARKER);
			const audits = auditLogText();
			expect(audits).toContain("术语表保存：IPC测试术语表.json");
			expect(audits).toContain("术语表删除：IPC测试术语表.json");
			expect(audits).not.toContain(TRANSLATION_MARKER);
		});
	});
});

describe("translation IPC —— 开始、校验、未知作业", () => {
	it("开始前校验入参；无模型在创建作业前拒绝；事件日志不记补充要求或术语正文", async () => {
		await withCwd(WS, async () => {
			expect(
				await invoke(INVOKE.translationStart, { paths: ["a.md"], targetLanguage: "auto" }),
			).toMatchObject({ ok: false, reason: "invalid-language" });
			expect(
				await invoke(INVOKE.translationStart, {
					paths: ["a.md"],
					targetLanguage: "en",
					glossary: { name: "", entries: [] },
				}),
			).toMatchObject({ ok: false, reason: "invalid-glossary" });
			expect(
				await invoke(INVOKE.translationStart, { paths: ["../outside.md"], targetLanguage: "en" }),
			).toMatchObject({ ok: false, reason: "outside-workspace" });
			const noModel = await invoke(INVOKE.translationStart, {
				paths: ["a.md"],
				targetLanguage: "en",
				instruction: INSTRUCTION_MARKER,
				glossary: GLOSSARY,
			});
			expect(noModel).toMatchObject({ ok: false, reason: "no-model" });
			expect(noModel.message).toContain("模型");

			const failures = eventEntries().filter((entry) => entry.kind === "translation_start_failed");
			expect(failures.length).toBeGreaterThanOrEqual(4);
			for (const entry of failures) {
				expect(entry).not.toHaveProperty("instruction");
				expect(entry).not.toHaveProperty("glossary");
				expect(entry).not.toHaveProperty("paths");
			}
			const text = eventLogText();
			expect(text).not.toContain(INSTRUCTION_MARKER);
			expect(text).not.toContain(TRANSLATION_MARKER);
			expect(text).not.toContain(SOURCE_MARKER);
		});
	});

	it("未知 jobId 的状态 / 取消 / 编辑 / 重译 / 导出都是可读失败（不抛）", async () => {
		await withCwd(WS, async () => {
			expect(await invoke(INVOKE.translationState, { jobId: "translate-999" })).toMatchObject({
				ok: true,
				job: null,
			});
			expect(await invoke(INVOKE.translationCancel, { jobId: "translate-999" })).toMatchObject({
				ok: false,
				reason: "not-found",
			});
			expect(
				await invoke(INVOKE.translationUpdateParagraph, {
					jobId: "translate-999",
					fileIndex: 0,
					paragraphId: 1,
					text: "x",
				}),
			).toMatchObject({ ok: false, reason: "not-found" });
			expect(
				await invoke(INVOKE.translationRetranslateParagraph, {
					jobId: "translate-999",
					fileIndex: 0,
					paragraphId: 1,
				}),
			).toMatchObject({ ok: false, reason: "not-found" });
			expect(await invoke(INVOKE.translationExport, { jobId: "translate-999" })).toMatchObject({
				ok: false,
				reason: "not-found",
			});
		});
	});
});
