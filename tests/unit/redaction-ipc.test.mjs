/**
 * 脱敏工作台 IPC 接线单测（`src/main/daemon/session-files.js`，#798）。
 */
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, describe, expect, it } from "vitest";

const ROOT = mkdtempSync(join(tmpdir(), "zw-redaction-ipc-"));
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
const SENSITIVE_EMAIL = "ipc-secret@example.com";
const SENSITIVE_PHONE = "13800138000";
const CUSTOM_TERM = "机密代号-IPC-七九八";
writeFileSync(join(WS, "a.md"), `联系 ${SENSITIVE_EMAIL} 或 ${SENSITIVE_PHONE}，${CUSTOM_TERM}`);
writeFileSync(join(WS, "b.txt"), "普通文本");
writeFileSync(join(WS, "c.markdown"), "# 标题");
writeFileSync(join(WS, "d.docx"), "not zip");
writeFileSync(join(WS, "e.pdf"), "%PDF");
writeFileSync(join(WS, "ignore.json"), "{}");
mkdirSync(join(WS, "sub"), { recursive: true });
writeFileSync(join(WS, "sub", "f.md"), "子目录");

const PROFILE = {
	name: "IPC测试方案",
	description: "用于 IPC 单测",
	categories: ["email", "phone"],
	customTerms: [CUSTOM_TERM],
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

async function waitFor(fn, timeout = 3000) {
	const start = Date.now();
	while (!(await fn())) {
		if (Date.now() - start > timeout) throw new Error("waitFor timeout");
		await delay(10);
	}
}

describe("redaction IPC —— 通道与工作区边界", () => {
	it("10 条 invoke 通道都已注册", () => {
		const names = [
			"redactionListFiles",
			"redactionListProfiles",
			"redactionSaveProfile",
			"redactionDeleteProfile",
			"redactionStart",
			"redactionState",
			"redactionCancel",
			"redactionSetHitAction",
			"redactionSetAllHits",
			"redactionExport",
		];
		const channels = names.map((name) => {
			expect(typeof INVOKE[name], name).toBe("string");
			expect(typeof handlers[INVOKE[name]], INVOKE[name]).toBe("function");
			return INVOKE[name];
		});
		expect(new Set(channels).size).toBe(10);
	});

	it("无工作区时列表 / 方案读写 / 开始 / 导出回 no-workspace，状态回空", async () => {
		await withCwd("", async () => {
			for (const channel of [
				INVOKE.redactionListFiles,
				INVOKE.redactionListProfiles,
				INVOKE.redactionSaveProfile,
				INVOKE.redactionDeleteProfile,
				INVOKE.redactionStart,
				INVOKE.redactionExport,
			]) {
				expect(await invoke(channel, {}), channel).toMatchObject({ ok: false, reason: "no-workspace" });
			}
			expect(await invoke(INVOKE.redactionState)).toEqual({ ok: true, job: null, jobs: [] });
		});
	});

	it("临时任务目录不算工作区", async () => {
		await withCwd(tempTasksDir(), async () => {
			expect(await invoke(INVOKE.redactionListFiles)).toMatchObject({ ok: false, reason: "no-workspace" });
			expect(await invoke(INVOKE.redactionStart, { paths: ["a.md"], profile: PROFILE })).toMatchObject({
				ok: false,
				reason: "no-workspace",
			});
		});
	});
});

describe("redaction IPC —— 文件清单与方案存储", () => {
	it("文件清单只含 .docx/.md/.markdown/.txt", async () => {
		await withCwd(WS, async () => {
			const listed = await invoke(INVOKE.redactionListFiles);
			expect(listed.ok).toBe(true);
			expect(listed.root).toBe(WS);
			expect(listed.files.map((file) => file.path.replace(/\\/g, "/")).sort()).toEqual(
				["a.md", "b.txt", "c.markdown", "d.docx", "sub/f.md"].sort(),
			);
		});
	});

	it("方案保存 / 编辑 / 删除走通，审计与事件不记自定义词，示例随列表返回", async () => {
		await withCwd(WS, async () => {
			const initial = await invoke(INVOKE.redactionListProfiles);
			expect(initial.ok).toBe(true);
			expect(initial.samples.map((item) => item.name)).toEqual(["通用隐私清理", "合同外发脱敏"]);
			expect(initial.profiles).toEqual([]);
			expect(initial.unloaded).toEqual([]);

			const saved = await invoke(INVOKE.redactionSaveProfile, PROFILE);
			expect(saved.ok, JSON.stringify(saved)).toBe(true);
			expect(saved.profile.id).toBe("IPC测试方案");
			expect(saved.updated).toBe(false);
			const filePath = join(WS, ".zerowork", "redaction-profiles", "IPC测试方案.json");
			expect(existsSync(filePath)).toBe(true);
			expect(readFileSync(filePath, "utf8")).toContain(CUSTOM_TERM);

			const edited = await invoke(INVOKE.redactionSaveProfile, {
				id: "IPC测试方案",
				...PROFILE,
				description: "编辑后的描述",
			});
			expect(edited).toMatchObject({ ok: true, updated: true });
			expect(edited.profile.description).toBe("编辑后的描述");

			expect(await invoke(INVOKE.redactionSaveProfile, { name: "", categories: ["email"] })).toMatchObject({
				ok: false,
				reason: "invalid-profile",
			});
			expect(
				await invoke(INVOKE.redactionSaveProfile, { id: "../evil", name: "x", categories: ["email"] }),
			).toMatchObject({ ok: false, reason: "invalid-id" });

			writeFileSync(join(WS, ".zerowork", "redaction-profiles", "坏文件.json"), "{ nope");
			const listed = await invoke(INVOKE.redactionListProfiles);
			expect(listed.profiles.map((item) => item.id)).toEqual(["IPC测试方案"]);
			expect(listed.unloaded).toHaveLength(1);

			const deleted = await invoke(INVOKE.redactionDeleteProfile, { id: "IPC测试方案" });
			expect(deleted).toEqual({ ok: true, id: "IPC测试方案" });
			expect(existsSync(filePath)).toBe(false);
			expect(await invoke(INVOKE.redactionDeleteProfile, { id: "IPC测试方案" })).toMatchObject({
				ok: false,
				reason: "not-found",
			});

			const entries = eventLogText()
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line));
			const kinds = entries
				.filter((entry) => entry.kind === "redaction_profile_saved" || entry.kind === "redaction_profile_deleted")
				.map((entry) => entry.kind);
			expect(kinds).toEqual(["redaction_profile_saved", "redaction_profile_saved", "redaction_profile_deleted"]);
			expect(eventLogText()).not.toContain(CUSTOM_TERM);
			const audits = auditLogText();
			expect(audits).toContain("脱敏方案保存：IPC测试方案.json");
			expect(audits).toContain("脱敏方案删除：IPC测试方案.json");
			expect(audits).not.toContain(CUSTOM_TERM);
		});
	});
});

describe("redaction IPC —— 扫描、决策、导出与未知作业", () => {
	it("开始前校验入参；完整走通扫描 → 保留 → 导出，审计不记敏感值", async () => {
		await withCwd(WS, async () => {
			expect(await invoke(INVOKE.redactionStart, { paths: ["a.md"], profile: { name: "", categories: [] } })).toMatchObject({
				ok: false,
				reason: "invalid-profile",
			});
			expect(await invoke(INVOKE.redactionStart, { paths: ["../outside.md"], profile: PROFILE })).toMatchObject({
				ok: false,
				reason: "outside-workspace",
			});
			const failedStart = eventLogText();
			expect(failedStart).toContain("redaction_start_failed");
			expect(failedStart).not.toContain(CUSTOM_TERM);

			const started = await invoke(INVOKE.redactionStart, { paths: ["a.md"], profile: PROFILE });
			expect(started.ok, JSON.stringify(started)).toBe(true);
			expect(started.jobId).toMatch(/^redact-\d+$/);
			await waitFor(async () => {
				const state = await invoke(INVOKE.redactionState, { jobId: started.jobId });
				return state.ok === true && state.job?.status === "done";
			});
			const state = await invoke(INVOKE.redactionState, { jobId: started.jobId });
			expect(state.job.files[0].hits).toHaveLength(3);

			const kept = await invoke(INVOKE.redactionSetHitAction, {
				jobId: started.jobId,
				fileIndex: 0,
				hitIndex: 0,
				action: "keep",
			});
			expect(kept.ok).toBe(true);
			expect(kept.job.counts.hits).toMatchObject({ total: 3, redacted: 2, kept: 1 });
			const allKept = await invoke(INVOKE.redactionSetAllHits, {
				jobId: started.jobId,
				action: "keep",
			});
			expect(allKept.job.counts.hits).toMatchObject({ redacted: 0, kept: 3 });
			await invoke(INVOKE.redactionSetHitAction, {
				jobId: started.jobId,
				fileIndex: 0,
				hitIndex: 0,
				action: "redact",
			});
			await invoke(INVOKE.redactionSetAllHits, { jobId: started.jobId, action: "redact" });

			const exported = await invoke(INVOKE.redactionExport, { jobId: started.jobId });
			expect(exported.ok, JSON.stringify(exported)).toBe(true);
			expect(exported).toMatchObject({ documents: 1, redacted: 3, kept: 0 });
			const outPath = join(WS, "脱敏结果", exported.files[0].fileName);
			expect(existsSync(outPath)).toBe(true);
			const output = readFileSync(outPath, "utf8");
			expect(output).toContain("[邮箱]");
			expect(output).toContain("[手机号]");
			expect(output).toContain("[自定义词]");
			expect(output).not.toContain(SENSITIVE_EMAIL);
			expect(readFileSync(join(WS, "a.md"), "utf8")).toContain(SENSITIVE_EMAIL);

			const audits = auditLogText();
			expect(audits).toContain("脱敏导出：脱敏结果");
			expect(audits).not.toContain(SENSITIVE_EMAIL);
			expect(audits).not.toContain(SENSITIVE_PHONE);
			expect(audits).not.toContain(CUSTOM_TERM);
			const events = eventLogText();
			expect(events).toContain("redaction_exported");
			expect(events).not.toContain(SENSITIVE_EMAIL);
			expect(events).not.toContain(SENSITIVE_PHONE);
			expect(events).not.toContain(CUSTOM_TERM);
		});
	});

	it("未知 jobId 的状态 / 取消 / 决策 / 导出都是可读失败", async () => {
		await withCwd(WS, async () => {
			expect(await invoke(INVOKE.redactionState, { jobId: "redact-999" })).toMatchObject({ ok: true, job: null });
			expect(await invoke(INVOKE.redactionCancel, { jobId: "redact-999" })).toMatchObject({ ok: false, reason: "not-found" });
			expect(
				await invoke(INVOKE.redactionSetHitAction, { jobId: "redact-999", fileIndex: 0, hitIndex: 0, action: "keep" }),
			).toMatchObject({ ok: false, reason: "not-found" });
			expect(await invoke(INVOKE.redactionSetAllHits, { jobId: "redact-999", action: "keep" })).toMatchObject({
				ok: false,
				reason: "not-found",
			});
			expect(await invoke(INVOKE.redactionExport, { jobId: "redact-999" })).toMatchObject({
				ok: false,
				reason: "not-found",
			});
		});
	});
});
