/**
 * 脱敏工作台执行器（`src/main/daemon/redaction-runner.js`，#798）单元测试。
 */
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import JSZip from "jszip";
import { afterAll, describe, expect, it } from "vitest";
import {
	REDACTION_MAX_FILE_BYTES,
	REDACTION_MAX_FILES,
	normalizeRedactionProfile,
} from "../../src/main/daemon/redaction-core.js";
import {
	REDACTION_FILE_EXTENSIONS,
	REDACTION_RUNNER_REASONS,
	createRedactionRunner,
	listRedactionFiles,
	resolveRedactionFiles,
} from "../../src/main/daemon/redaction-runner.js";

const ROOT = mkdtempSync(join(tmpdir(), "zw-redaction-runner-"));
afterAll(() => {
	rmSync(ROOT, { recursive: true, force: true });
});

function makeWorkspace(name, files = {}) {
	const dir = join(ROOT, name);
	mkdirSync(dir, { recursive: true });
	for (const [relative, content] of Object.entries(files)) {
		const full = join(dir, relative);
		mkdirSync(join(full, ".."), { recursive: true });
		writeFileSync(full, content);
	}
	return dir;
}

async function makeDocxWithRuns(paragraphRuns) {
	const zip = new JSZip();
	zip.file("[Content_Types].xml", '<?xml version="1.0"?><Types/>');
	zip.file("extra/keep.txt", "其他条目原样保留");
	const paragraphs = paragraphRuns
		.map((runs) => `<w:p>${runs.map((text) => `<w:r><w:t>${text}</w:t></w:r>`).join("")}</w:p>`)
		.join("");
	zip.file(
		"word/document.xml",
		`<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs}</w:body></w:document>`,
	);
	return zip.generateAsync({ type: "nodebuffer" });
}

const PROFILE = normalizeRedactionProfile({
	name: "通用隐私清理",
	description: "测试",
	categories: ["email", "phone", "id_card", "bank_card", "ip", "url"],
	customTerms: ["内部代号-绝密"],
}).profile;

const SOURCE_A =
	"联系 alice@example.com 或 13800138000。\n身份证 11010519491231002X，卡号 4111111111111111。\n内部代号-绝密 见 https://example.com/a。";
const SOURCE_B = "会议记录：普通内容，无敏感信息。";

function recorded() {
	const audits = [];
	const events = [];
	const errors = [];
	return { audits, events, errors, options: { audit: (r) => audits.push(r), pushEvent: (e) => events.push(e), reportError: (m) => errors.push(m) } };
}

async function waitFor(fn, timeout = 2000) {
	const start = Date.now();
	while (!(await fn())) {
		if (Date.now() - start > timeout) throw new Error("waitFor timeout");
		await delay(5);
	}
}

describe("文件列表与路径校验", () => {
	it("列出 .docx/.md/.markdown/.txt，忽略其他扩展名", () => {
		const ws = makeWorkspace("list", {
			"a.md": "x",
			"b.txt": "y",
			"c.markdown": "z",
			"d.docx": "not zip",
			"e.pdf": "x",
			"f.json": "{}",
		});
		const listed = listRedactionFiles(ws);
		expect(listed.files.map((file) => file.name).sort()).toEqual(["a.md", "b.txt", "c.markdown", "d.docx"]);
		expect(REDACTION_FILE_EXTENSIONS).toEqual([".docx", ".md", ".markdown", ".txt"]);
	});

	it("解析失败路径：空、过多、重复、不支持扩展、越界、符号链接、空文件、超大文件", () => {
		const ws = makeWorkspace("resolve", { "a.md": "内容", "b.txt": "内容", "empty.txt": "" });
		expect(resolveRedactionFiles({ workspaceDir: ws, paths: [] })).toMatchObject({ ok: false, reason: "invalid-selection" });
		expect(resolveRedactionFiles({ workspaceDir: ws, paths: Array.from({ length: REDACTION_MAX_FILES + 1 }, () => "a.md") })).toMatchObject({ ok: false, reason: "too-many" });
		expect(resolveRedactionFiles({ workspaceDir: ws, paths: ["a.md", "a.md"] })).toMatchObject({ ok: false, reason: "duplicate" });
		expect(resolveRedactionFiles({ workspaceDir: ws, paths: ["../x.md"] })).toMatchObject({ ok: false, reason: "outside-workspace" });
		expect(resolveRedactionFiles({ workspaceDir: ws, paths: ["empty.txt"] })).toMatchObject({ ok: false, reason: "empty-file" });
		writeFileSync(join(ws, "x.pdf"), "x");
		expect(resolveRedactionFiles({ workspaceDir: ws, paths: ["x.pdf"] })).toMatchObject({ ok: false, reason: "unsupported-ext" });
		symlinkSync(join(ws, "a.md"), join(ws, "link.md"));
		expect(resolveRedactionFiles({ workspaceDir: ws, paths: ["link.md"] })).toMatchObject({ ok: false, reason: "symlink" });
		const big = join(ws, "big.txt");
		writeFileSync(big, "x");
		truncateSync(big, REDACTION_MAX_FILE_BYTES + 1);
		expect(resolveRedactionFiles({ workspaceDir: ws, paths: ["big.txt"] })).toMatchObject({ ok: false, reason: "too-large" });
		expect(resolveRedactionFiles({ workspaceDir: ws, paths: ["a.md"] })).toMatchObject({ ok: true });
		expect(resolveRedactionFiles({ workspaceDir: ws, paths: ["missing.md"] })).toMatchObject({ ok: false, reason: "missing" });
	});
});

describe("扫描、事件与公开状态", () => {
	it("顺序扫描文本文件，返回命中上下文、计数与事件；公开状态不含路径与原文", async () => {
		const ws = makeWorkspace("scan", { "a.md": SOURCE_A, "b.txt": SOURCE_B });
		const rec = recorded();
		const runner = createRedactionRunner(rec.options);
		const started = runner.start({ workspaceDir: ws, paths: ["a.md", "b.txt"], profile: PROFILE });
		expect(started).toMatchObject({ ok: true, jobId: "redact-1" });
		expect(started.job.profile).toEqual({
			name: "通用隐私清理",
			description: "测试",
			categories: ["email", "phone", "id_card", "bank_card", "ip", "url"],
			customTermsCount: 1,
		});
		await waitFor(() => runner.getState("redact-1", { workspaceDir: ws }).job.status === "done");
		const job = runner.getState("redact-1", { workspaceDir: ws }).job;
		expect(job.status).toBe("done");
		expect(job.counts).toMatchObject({ total: 2, done: 2, failed: 0 });
		expect(job.counts.hits.total).toBe(6);
		expect(job.counts.hits.redacted).toBe(6);
		expect(job.counts.hits.byCategory).toMatchObject({ email: 1, phone: 1, id_card: 1, bank_card: 1, custom: 1, url: 1 });
		const fileA = job.files[0];
		expect(fileA.hits.map((hit) => hit.category)).toEqual(["email", "phone", "id_card", "bank_card", "custom", "url"]);
		expect(fileA.hits[0]).toMatchObject({
			index: 0,
			label: "邮箱",
			token: "[邮箱]",
			text: "alice@example.com",
			action: "redact",
		});
		expect(fileA.hits[0].before).toContain("联系");
		expect(fileA.hits[0].after).toContain("或");
		expect(job.files[1].hits).toEqual([]);
		expect(JSON.stringify(job)).not.toContain(ws);
		expect(JSON.stringify(job)).not.toContain("absPath");
		expect(JSON.stringify(job)).not.toContain("sha256");
		expect(JSON.stringify(job)).not.toContain(SOURCE_A);
		expect(rec.events.some((event) => event.type === "job" && event.status === "done")).toBe(true);
		expect(rec.events.some((event) => event.type === "file" && event.index === 0 && event.file.status === "done")).toBe(true);
		expect(rec.errors).toEqual([]);
	});

	it("损坏 docx / 空文本 / 单份失败不拖垮其它份", async () => {
		const ws = makeWorkspace("failure", { "ok.md": "邮箱 a@b.com", "bad.docx": "not zip", "blank.md": "   \n" });
		const runner = createRedactionRunner(recorded().options);
		const started = runner.start({ workspaceDir: ws, paths: ["bad.docx", "blank.md", "ok.md"], profile: PROFILE });
		expect(started.ok).toBe(true);
		await waitFor(() => runner.getState(started.jobId, { workspaceDir: ws }).job.status === "done");
		const job = runner.getState(started.jobId, { workspaceDir: ws }).job;
		expect(job.files.map((file) => file.status)).toEqual(["failed", "failed", "done"]);
		expect(job.files[0].error).toContain("不是有效的 .docx");
		expect(job.files[1].error).toContain("没有可供扫描的文本内容");
		expect(job.files[2].hits).toHaveLength(1);
	});

	it("拒绝非法方案与并行任务（未知原因在闭集内）", async () => {
		const ws = makeWorkspace("busy", { "a.md": SOURCE_A });
		let release;
		const gate = new Promise((resolve) => {
			release = resolve;
		});
		const runner = createRedactionRunner({
			...recorded().options,
			extractSource: async (file, maxChars) => {
				await gate;
				const { defaultExtractSource } = await import("../../src/main/daemon/redaction-runner.js");
				return defaultExtractSource(file, maxChars);
			},
		});
		expect(runner.start({ workspaceDir: ws, paths: ["a.md"], profile: { name: "", categories: [] } })).toMatchObject({
			ok: false,
			reason: "invalid-profile",
		});
		const first = runner.start({ workspaceDir: ws, paths: ["a.md"], profile: PROFILE });
		expect(first.ok).toBe(true);
		expect(runner.start({ workspaceDir: ws, paths: ["a.md"], profile: PROFILE })).toMatchObject({ ok: false, reason: "busy" });
		release();
		await waitFor(() => runner.getState(first.jobId, { workspaceDir: ws }).job.status === "done");
		for (const reason of ["invalid-profile", "busy", "already-exists", "changed"]) {
			expect(REDACTION_RUNNER_REASONS).toContain(reason);
		}
	});
});

describe("逐条决策与取消", () => {
	it("setHitAction / setAllHits 修改决策并更新计数；非法索引 / action 被拒绝", async () => {
		const ws = makeWorkspace("decide", { "a.md": SOURCE_A, "b.txt": "电话 13800138000" });
		const runner = createRedactionRunner(recorded().options);
		const started = runner.start({ workspaceDir: ws, paths: ["a.md", "b.txt"], profile: PROFILE });
		await waitFor(() => runner.getState(started.jobId, { workspaceDir: ws }).job.status === "done");
		const keep = runner.setHitAction({ jobId: started.jobId, fileIndex: 0, hitIndex: 0, action: "keep" });
		expect(keep.ok).toBe(true);
		expect(keep.job.files[0].hits[0].action).toBe("keep");
		expect(keep.job.counts.hits).toMatchObject({ total: 7, redacted: 6, kept: 1 });
		expect(runner.setHitAction({ jobId: started.jobId, fileIndex: 9, hitIndex: 0, action: "keep" })).toMatchObject({
			ok: false,
			reason: "invalid-file",
		});
		expect(runner.setHitAction({ jobId: started.jobId, fileIndex: 0, hitIndex: 99, action: "keep" })).toMatchObject({
			ok: false,
			reason: "invalid-hit",
		});
		expect(runner.setHitAction({ jobId: started.jobId, fileIndex: 0, hitIndex: 0, action: "drop" })).toMatchObject({
			ok: false,
			reason: "invalid-action",
		});
		const all = runner.setAllHits({ jobId: started.jobId, fileIndex: 1, action: "keep" });
		expect(all.job.files[1].hits[0].action).toBe("keep");
		expect(all.job.counts.hits).toMatchObject({ total: 7, redacted: 5, kept: 2 });
		expect(runner.setAllHits({ jobId: started.jobId, action: "redact" }).job.counts.hits).toMatchObject({
			redacted: 7,
			kept: 0,
		});
		expect(runner.setHitAction({ jobId: "missing", fileIndex: 0, hitIndex: 0, action: "keep" })).toMatchObject({
			ok: false,
			reason: "not-found",
		});
	});

	it("取消后不再处理下一份，未开始 / 进行中的文档标为 cancelled", async () => {
		const ws = makeWorkspace("cancel", { "a.md": SOURCE_A, "b.txt": SOURCE_B });
		let calls = 0;
		const runner = createRedactionRunner({
			...recorded().options,
			extractSource: async (file, maxChars) => {
				calls += 1;
				await delay(30);
				const { defaultExtractSource } = await import("../../src/main/daemon/redaction-runner.js");
				return defaultExtractSource(file, maxChars);
			},
		});
		const started = runner.start({ workspaceDir: ws, paths: ["a.md", "b.txt"], profile: PROFILE });
		await waitFor(() => calls >= 1);
		expect(runner.setHitAction({ jobId: started.jobId, fileIndex: 0, hitIndex: 0, action: "keep" })).toMatchObject({
			ok: false,
			reason: "busy",
		});
		expect(runner.cancel(started.jobId)).toEqual({ ok: true });
		await waitFor(() => runner.getState(started.jobId, { workspaceDir: ws }).job.status === "cancelled");
		const job = runner.getState(started.jobId, { workspaceDir: ws }).job;
		expect(job.files.map((file) => file.status)).toEqual(["cancelled", "cancelled"]);
		expect(calls).toBe(1);
		expect(runner.cancel("missing")).toMatchObject({ ok: false, reason: "not-found" });
	});
});

describe("导出：文本 / docx、重名、改源与事务", () => {
	it("导出文本脱敏副本：保留项原样、原文档不变、重名追加（2）、默认 脱敏结果/", async () => {
		const ws = makeWorkspace("export-text", { "a.md": SOURCE_A });
		const rec = recorded();
		const runner = createRedactionRunner({ ...rec.options, now: () => new Date(2026, 11, 27, 9, 7).getTime() });
		const started = runner.start({ workspaceDir: ws, paths: ["a.md"], profile: PROFILE });
		await waitFor(() => runner.getState(started.jobId, { workspaceDir: ws }).job.status === "done");
		runner.setHitAction({ jobId: started.jobId, fileIndex: 0, hitIndex: 0, action: "keep" });
		const exported = await runner.exportReport({ jobId: started.jobId });
		expect(exported).toMatchObject({
			ok: true,
			documents: 1,
			redacted: 5,
			kept: 1,
		});
		expect(exported.files[0].fileName).toBe("脱敏-a-20261227-0907.md");
		expect(exported.files[0].relPath).toBe("脱敏结果/脱敏-a-20261227-0907.md");
		const outPath = join(ws, "脱敏结果", "脱敏-a-20261227-0907.md");
		const output = readFileSync(outPath, "utf8");
		expect(output).toContain("联系 alice@example.com 或 [手机号]。");
		expect(output).toContain("[身份证号]");
		expect(output).toContain("[银行卡号]");
		expect(output).toContain("[自定义词]");
		expect(output).toContain("[网址]");
		expect(readFileSync(join(ws, "a.md"), "utf8")).toBe(SOURCE_A);
		expect(rec.audits.at(-1).detail).toContain("脱敏导出：脱敏结果，1 份文档，5 处已脱敏");
		expect(JSON.stringify(rec.audits)).not.toContain("alice@example.com");
		expect(JSON.stringify(rec.audits)).not.toContain("内部代号-绝密");

		const again = await runner.exportReport({ jobId: started.jobId });
		expect(again.files[0].fileName).toBe("脱敏-a-20261227-0907（2）.md");
		expect(readFileSync(outPath, "utf8")).toBe(output);
		expect(readdirSync(join(ws, "脱敏结果")).length).toBe(2);
	});

	it("docx：跨 run 命中替换到首个 run，其余格式 / 条目 / 原文字保留，导出物可重新打开", async () => {
		const buffer = await makeDocxWithRuns([
			["联系人 ali", "ce@example.com", "，电话 13800138000"],
			["普通段落保持不变"],
		]);
		const ws = makeWorkspace("export-docx", {});
		writeFileSync(join(ws, "合同.docx"), buffer);
		const runner = createRedactionRunner(recorded().options);
		const started = runner.start({ workspaceDir: ws, paths: ["合同.docx"], profile: PROFILE });
		await waitFor(() => runner.getState(started.jobId, { workspaceDir: ws }).job.status === "done");
		const job = runner.getState(started.jobId, { workspaceDir: ws }).job;
		expect(job.files[0].hits.map((hit) => hit.category)).toEqual(["email", "phone"]);
		const exported = await runner.exportReport({ jobId: started.jobId });
		expect(exported.ok).toBe(true);
		const outFile = exported.files[0].fileName;
		const outPath = join(ws, "脱敏结果", outFile);
		expect(existsSync(outPath)).toBe(true);
		const zip = await JSZip.loadAsync(readFileSync(outPath));
		const xml = await zip.file("word/document.xml").async("string");
		expect(xml).toContain("[邮箱]");
		expect(xml).toContain("[手机号]");
		expect(xml).not.toContain("alice@example.com");
		expect(xml).not.toContain("13800138000");
		expect(xml).toContain("普通段落保持不变");
		expect(xml).toContain("联系人");
		expect(xml).toContain("<w:r>");
		expect(await zip.file("extra/keep.txt").async("string")).toBe("其他条目原样保留");
		expect(readFileSync(join(ws, "合同.docx")).equals(buffer)).toBe(true);
	});

	it("源文件在扫描后变动 / 越界输出目录 / 无成功文档时拒绝导出且不留下文件", async () => {
		const ws = makeWorkspace("export-guard", { "a.md": SOURCE_A, "bad.docx": "not zip" });
		const runner = createRedactionRunner({ ...recorded().options, now: () => new Date(2026, 11, 27, 9, 7).getTime() });
		const started = runner.start({ workspaceDir: ws, paths: ["a.md"], profile: PROFILE });
		await waitFor(() => runner.getState(started.jobId, { workspaceDir: ws }).job.status === "done");
		const outside = await runner.exportReport({ jobId: started.jobId, outputDir: "../越界目录" });
		expect(outside).toMatchObject({ ok: false, reason: "outside-workspace" });
		expect(existsSync(join(ws, "..", "越界目录"))).toBe(false);
		expect(existsSync(join(ws, "脱敏结果"))).toBe(false);
		writeFileSync(join(ws, "a.md"), `${SOURCE_A}\n追加内容`);
		const changed = await runner.exportReport({ jobId: started.jobId });
		expect(changed).toMatchObject({ ok: false, reason: "changed" });
		expect(existsSync(join(ws, "脱敏结果"))).toBe(false);

		const failed = runner.start({ workspaceDir: ws, paths: ["bad.docx"], profile: PROFILE });
		await waitFor(() => runner.getState(failed.jobId, { workspaceDir: ws }).job.status === "done");
		expect(await runner.exportReport({ jobId: failed.jobId })).toMatchObject({
			ok: false,
			reason: "nothing-to-export",
		});
		expect(await runner.exportReport({ jobId: "missing" })).toMatchObject({ ok: false, reason: "not-found" });
	});

	it("按工作区隔离状态，且最多保留 10 个已完成作业", async () => {
		const wsA = makeWorkspace("iso-a", { "a.md": SOURCE_A });
		const wsB = makeWorkspace("iso-b", { "b.md": SOURCE_A });
		const runner = createRedactionRunner(recorded().options);
		const ids = [];
		for (let index = 0; index < 11; index += 1) {
			const started = runner.start({ workspaceDir: wsA, paths: ["a.md"], profile: PROFILE });
			ids.push(started.jobId);
			await waitFor(() => runner.getState(started.jobId, { workspaceDir: wsA }).job.status === "done");
		}
		expect(ids[0]).toBe("redact-1");
		expect(ids.at(-1)).toBe("redact-11");
		const stateA = runner.getState(undefined, { workspaceDir: wsA });
		expect(stateA.jobs).toHaveLength(10);
		expect(stateA.jobs.some((item) => item.id === "redact-1")).toBe(false);
		const stateB = runner.getState(undefined, { workspaceDir: wsB });
		expect(stateB).toMatchObject({ ok: true, job: null, jobs: [] });
		const bJob = runner.start({ workspaceDir: wsB, paths: ["b.md"], profile: PROFILE });
		await waitFor(() => runner.getState(bJob.jobId, { workspaceDir: wsB }).job.status === "done");
		expect(runner.getState(bJob.jobId, { workspaceDir: wsA }).job).toBeNull();
	});
});
