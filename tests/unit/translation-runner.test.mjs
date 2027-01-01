/**
 * 双语对照翻译台执行器（`src/main/daemon/translation-runner.js`，#817）单元测试。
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
import { TRANSLATION_MAX_FILE_BYTES, TRANSLATION_MAX_FILES } from "../../src/main/daemon/translation-core.js";
import {
	TRANSLATION_FILE_EXTENSIONS,
	TRANSLATION_RUNNER_REASONS,
	createTranslationRunner,
	listTranslationFiles,
	resolveTranslationFiles,
} from "../../src/main/daemon/translation-runner.js";

const ROOT = mkdtempSync(join(tmpdir(), "zw-translation-runner-"));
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

async function makeDocx(paragraphs, extra = {}) {
	const zip = new JSZip();
	zip.file("[Content_Types].xml", '<?xml version="1.0"?><Types/>');
	zip.file("extra/keep.txt", "其他条目原样保留");
	for (const [name, content] of Object.entries(extra)) zip.file(name, content);
	const body = paragraphs
		.map((item) => {
			if (item === "") return "<w:p/>";
			const runs = Array.isArray(item) ? item : [item];
			return `<w:p><w:pPr><w:jc w:val="left"/></w:pPr>${runs
				.map((text) => `<w:r><w:rPr><w:b/></w:rPr><w:t>${text}</w:t></w:r>`)
				.join("")}</w:p>`;
		})
		.join("");
	zip.file(
		"word/document.xml",
		`<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
	);
	return zip.generateAsync({ type: "nodebuffer" });
}

const GLOSSARY = {
	name: "中英商务术语",
	description: "测试术语表",
	entries: [
		{ source: "甲方", target: "Party A" },
		{ source: "合同", target: "Contract" },
	],
};

function recorded() {
	const audits = [];
	const events = [];
	const errors = [];
	return {
		audits,
		events,
		errors,
		options: {
			audit: (record) => audits.push(record),
			pushEvent: (event) => events.push(event),
			reportError: (message) => errors.push(message),
		},
	};
}

function makeHostFactory(reply, state = { calls: [], disposed: 0, aborted: 0, options: [] }) {
	const createHost = async (options) => {
		state.options.push(options);
		const host = {
			markCompareRun() {},
			async prompt(prompt) {
				state.calls.push(prompt);
				const result = typeof reply === "function" ? await reply(prompt, state.calls.length, options) : reply;
				if (result === "__HANG__") {
					await new Promise((resolve) => {
						state.releaseHang = resolve;
					});
					return;
				}
				if (result === "__ERROR__") {
					options.emit({ type: "run_error", message: "上游模型报错" });
					return;
				}
				options.emit({ type: "assistant_done", message: { text: result } });
			},
			async abort() {
				state.aborted += 1;
				options.emit({ type: "run_finished", outcome: "cancelled" });
				const release = state.releaseHang;
				state.releaseHang = undefined;
				if (typeof release === "function") release();
			},
			dispose() {
				state.disposed += 1;
			},
		};
		return host;
	};
	return { createHost, state };
}

function modelDeps(extra = {}) {
	return {
		getModelKey: () => "demo-model",
		getCatalog: async () => ({ isUsable: (key) => key === "demo-model" }),
		...extra,
	};
}

function replyTranslations(map) {
	return JSON.stringify({ translations: Object.entries(map).map(([id, text]) => ({ id: Number(id), text })) });
}

async function waitFor(fn, timeout = 3000) {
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
		const listed = listTranslationFiles(ws);
		expect(listed.files.map((file) => file.name).sort()).toEqual(["a.md", "b.txt", "c.markdown", "d.docx"]);
		expect(TRANSLATION_FILE_EXTENSIONS).toEqual([".docx", ".md", ".markdown", ".txt"]);
	});

	it("解析失败路径：空、过多、重复、不支持扩展、越界、符号链接、空文件、超大文件", () => {
		const ws = makeWorkspace("resolve", { "a.md": "内容", "b.txt": "内容", "empty.txt": "" });
		expect(resolveTranslationFiles({ workspaceDir: ws, paths: [] })).toMatchObject({
			ok: false,
			reason: "invalid-selection",
		});
		expect(
			resolveTranslationFiles({
				workspaceDir: ws,
				paths: Array.from({ length: TRANSLATION_MAX_FILES + 1 }, () => "a.md"),
			}),
		).toMatchObject({ ok: false, reason: "too-many" });
		expect(resolveTranslationFiles({ workspaceDir: ws, paths: ["a.md", "a.md"] })).toMatchObject({
			ok: false,
			reason: "duplicate",
		});
		expect(resolveTranslationFiles({ workspaceDir: ws, paths: ["../x.md"] })).toMatchObject({
			ok: false,
			reason: "outside-workspace",
		});
		expect(resolveTranslationFiles({ workspaceDir: ws, paths: ["empty.txt"] })).toMatchObject({
			ok: false,
			reason: "empty-file",
		});
		writeFileSync(join(ws, "x.pdf"), "x");
		expect(resolveTranslationFiles({ workspaceDir: ws, paths: ["x.pdf"] })).toMatchObject({
			ok: false,
			reason: "unsupported-ext",
		});
		symlinkSync(join(ws, "a.md"), join(ws, "link.md"));
		expect(resolveTranslationFiles({ workspaceDir: ws, paths: ["link.md"] })).toMatchObject({
			ok: false,
			reason: "symlink",
		});
		const big = join(ws, "big.txt");
		writeFileSync(big, "x");
		truncateSync(big, TRANSLATION_MAX_FILE_BYTES + 1);
		expect(resolveTranslationFiles({ workspaceDir: ws, paths: ["big.txt"] })).toMatchObject({
			ok: false,
			reason: "too-large",
		});
		expect(resolveTranslationFiles({ workspaceDir: ws, paths: ["a.md"] })).toMatchObject({ ok: true });
		expect(resolveTranslationFiles({ workspaceDir: ws, paths: ["missing.md"] })).toMatchObject({
			ok: false,
			reason: "missing",
		});
	});
});

describe("翻译执行、公开状态与事件", () => {
	it("逐段翻译文本文件，缺失段落标 missing，公开状态不含路径与正文外的内部字段", async () => {
		const ws = makeWorkspace("translate", { "a.md": "# 标题\n\n甲方签订合同。\n\n乙方履行义务。\n\n第三段" });
		const rec = recorded();
		const host = makeHostFactory(
			replyTranslations({ 1: "# Title", 2: "Party A signs the Contract.", 4: "Third paragraph" }),
			{ calls: [], disposed: 0, aborted: 0, options: [] },
		);
		const runner = createTranslationRunner({
			...rec.options,
			...modelDeps(),
			createHost: host.createHost,
			now: () => new Date(2027, 0, 2, 9, 5).getTime(),
		});
		const started = await runner.start({
			workspaceDir: ws,
			paths: ["a.md"],
			targetLanguage: "en",
			glossary: GLOSSARY,
			instruction: "保持正式语气",
		});
		expect(started).toMatchObject({ ok: true, jobId: "translate-1" });
		expect(started.job.glossary).toEqual({ name: "中英商务术语", entryCount: 2 });
		await waitFor(() => runner.getState("translate-1", { workspaceDir: ws }).job.status === "done");
		const job = runner.getState("translate-1", { workspaceDir: ws }).job;
		expect(job.status).toBe("done");
		expect(job.sourceLanguage).toBe("auto");
		expect(job.counts).toMatchObject({ total: 1, done: 1, failed: 0 });
		expect(job.counts.paragraphs).toEqual({ total: 4, translated: 3, missing: 1 });
		const file = job.files[0];
		expect(file.status).toBe("done");
		expect(file.paragraphs.map((p) => p.status)).toEqual(["done", "done", "missing", "done"]);
		expect(file.paragraphs[2]).toMatchObject({ id: 3, source: "乙方履行义务。", translation: "", status: "missing" });
		expect(file.counts).toEqual({ total: 4, translated: 3, missing: 1 });

		const prompt = host.state.calls[0];
		expect(prompt).toContain("English");
		expect(prompt).toContain("- 甲方 → Party A");
		expect(prompt).toContain("保持正式语气");
		expect(prompt).toContain("[2] 甲方签订合同。");
		expect(host.state.options[0]).toMatchObject({
			modelKey: "demo-model",
			cwd: ws,
			toolsOverride: [],
			extensions: [],
			inMemorySession: true,
		});

		const serialized = JSON.stringify(job);
		expect(serialized).not.toContain(ws);
		expect(serialized).not.toContain("absPath");
		expect(serialized).not.toContain("sha256");
		expect(serialized).not.toContain("docIndexes");
		expect(serialized).not.toContain("Party A → ");
		expect(rec.events.some((event) => event.type === "job" && event.status === "done")).toBe(true);
		expect(rec.events.some((event) => event.type === "file" && event.index === 0 && event.file.status === "done")).toBe(true);
		expect(host.state.disposed).toBe(1);
		expect(rec.errors).toEqual([]);
	});

	it("docx 只翻译正文非空段落，损坏 / 空文档 / 过长 / 段数过多单份失败不拖垮其它份", async () => {
		const ws = makeWorkspace("docx-and-failures", {});
		writeFileSync(
			join(ws, "合同.docx"),
			await makeDocx([["甲方", "签订合同。"], "", "第二段"]),
		);
		writeFileSync(join(ws, "bad.docx"), "not zip");
		writeFileSync(join(ws, "blank.md"), "   \n");
		writeFileSync(join(ws, "long.txt"), "长".repeat(24001));
		writeFileSync(
			join(ws, "many.txt"),
			Array.from({ length: 301 }, (_, i) => `第${i}段`).join("\n"),
		);
		const rec = recorded();
		const host = makeHostFactory(replyTranslations({ 1: "Party A signs the Contract.", 2: "Second paragraph" }));
		const runner = createTranslationRunner({ ...rec.options, ...modelDeps(), createHost: host.createHost });
		const started = await runner.start({
			workspaceDir: ws,
			paths: ["合同.docx", "bad.docx", "blank.md", "long.txt", "many.txt"],
			targetLanguage: "en",
		});
		expect(started.ok).toBe(true);
		await waitFor(() => runner.getState(started.jobId, { workspaceDir: ws }).job.status === "done");
		const job = runner.getState(started.jobId, { workspaceDir: ws }).job;
		expect(job.files.map((file) => file.status)).toEqual(["done", "failed", "failed", "failed", "failed"]);
		expect(job.files[0].paragraphs.map((p) => p.source)).toEqual(["甲方签订合同。", "第二段"]);
		expect(job.files[1].error).toContain("不是有效的 .docx");
		expect(job.files[2].error).toContain("没有可供翻译的文本内容");
		expect(job.files[3].error).toContain("24000 字符");
		expect(job.files[4].error).toContain("300 段");
		expect(host.state.calls).toHaveLength(1);
	});

	it("校验入参、模型门与并行任务", async () => {
		const ws = makeWorkspace("validation", { "a.md": "内容" });
		const runner = createTranslationRunner({
			...recorded().options,
			...modelDeps(),
			createHost: makeHostFactory(replyTranslations({ 1: "x" })).createHost,
		});
		expect(await runner.start(null)).toMatchObject({ ok: false, reason: "invalid-request" });
		expect(await runner.start({ workspaceDir: ws, paths: ["a.md"], targetLanguage: "auto" })).toMatchObject({
			ok: false,
			reason: "invalid-language",
		});
		expect(
			await runner.start({ workspaceDir: ws, paths: ["a.md"], targetLanguage: "en", sourceLanguage: "xx" }),
		).toMatchObject({ ok: false, reason: "invalid-language" });
		expect(
			await runner.start({
				workspaceDir: ws,
				paths: ["a.md"],
				targetLanguage: "en",
				glossary: { name: "", entries: [] },
			}),
		).toMatchObject({ ok: false, reason: "invalid-glossary" });
		expect(
			await runner.start({
				workspaceDir: ws,
				paths: ["a.md"],
				targetLanguage: "en",
				glossary: { name: "g", entries: [{ source: "a", target: "" }] },
			}),
		).toMatchObject({ ok: false, reason: "invalid-term" });
		expect(
			await runner.start({
				workspaceDir: ws,
				paths: ["a.md"],
				targetLanguage: "en",
				instruction: "x".repeat(1001),
			}),
		).toMatchObject({ ok: false, reason: "invalid-request" });
		expect(
			await runner.start({ workspaceDir: ws, paths: ["../x.md"], targetLanguage: "en" }),
		).toMatchObject({ ok: false, reason: "outside-workspace" });

		const noModel = createTranslationRunner({ ...recorded().options, getModelKey: () => "" });
		expect(await noModel.start({ workspaceDir: ws, paths: ["a.md"], targetLanguage: "en" })).toMatchObject({
			ok: false,
			reason: "no-model",
		});
		const unavailable = createTranslationRunner({
			...recorded().options,
			getModelKey: () => "demo-model",
			getCatalog: async () => ({ isUsable: () => false }),
		});
		expect(await unavailable.start({ workspaceDir: ws, paths: ["a.md"], targetLanguage: "en" })).toMatchObject({
			ok: false,
			reason: "model-unavailable",
		});
		const catalogError = createTranslationRunner({
			...recorded().options,
			getModelKey: () => "demo-model",
			getCatalog: async () => {
				throw new Error("目录坏了");
			},
		});
		expect(await catalogError.start({ workspaceDir: ws, paths: ["a.md"], targetLanguage: "en" })).toMatchObject({
			ok: false,
			reason: "catalog-error",
		});

		let release;
		const gate = new Promise((resolve) => {
			release = resolve;
		});
		const busyRunner = createTranslationRunner({
			...recorded().options,
			...modelDeps(),
			createHost: makeHostFactory(async () => {
				await gate;
				return replyTranslations({ 1: "x" });
			}).createHost,
		});
		const first = await busyRunner.start({ workspaceDir: ws, paths: ["a.md"], targetLanguage: "en" });
		expect(first.ok).toBe(true);
		expect(await busyRunner.start({ workspaceDir: ws, paths: ["a.md"], targetLanguage: "en" })).toMatchObject({
			ok: false,
			reason: "busy",
		});
		release();
		await waitFor(() => busyRunner.getState(first.jobId, { workspaceDir: ws }).job.status === "done");
		for (const reason of ["no-model", "model-unavailable", "catalog-error", "busy", "changed", "already-exists"]) {
			expect(TRANSLATION_RUNNER_REASONS).toContain(reason);
		}
	});

	it("上游错误 / 非法输出只让该份失败；取消后不再发起下一份", async () => {
		const ws = makeWorkspace("cancel", { "a.md": "第一段", "b.md": "第二段", "c.md": "第三段" });
		const rec = recorded();
		const host = makeHostFactory(async (_prompt, count) => {
			if (count === 1) return "__ERROR__";
			return replyTranslations({ 1: "x" });
		});
		const runner = createTranslationRunner({ ...rec.options, ...modelDeps(), createHost: host.createHost });
		const started = await runner.start({
			workspaceDir: ws,
			paths: ["a.md", "b.md"],
			targetLanguage: "en",
		});
		await waitFor(() => runner.getState(started.jobId, { workspaceDir: ws }).job.status === "done");
		expect(runner.getState(started.jobId, { workspaceDir: ws }).job.files.map((f) => f.status)).toEqual([
			"failed",
			"done",
		]);
		expect(runner.getState(started.jobId, { workspaceDir: ws }).job.files[0].error).toContain("上游模型报错");

		const invalid = makeHostFactory(() => '{"translations": "nope"}');
		const invalidRunner = createTranslationRunner({
			...recorded().options,
			...modelDeps(),
			createHost: invalid.createHost,
		});
		const badStart = await invalidRunner.start({ workspaceDir: ws, paths: ["a.md"], targetLanguage: "en" });
		await waitFor(() => invalidRunner.getState(badStart.jobId, { workspaceDir: ws }).job.status === "done");
		expect(invalidRunner.getState(badStart.jobId, { workspaceDir: ws }).job.files[0].status).toBe("failed");
		expect(invalidRunner.getState(badStart.jobId, { workspaceDir: ws }).job.files[0].error).toContain("translations");

		const slow = makeHostFactory(async (prompt) => {
			if (prompt.includes("[1] 第一段")) return "__HANG__";
			return replyTranslations({ 1: "x" });
		});
		const cancelRunner = createTranslationRunner({
			...recorded().options,
			...modelDeps(),
			createHost: slow.createHost,
		});
		const cancelStart = await cancelRunner.start({
			workspaceDir: ws,
			paths: ["a.md", "b.md", "c.md"],
			targetLanguage: "en",
		});
		await waitFor(() => slow.state.calls.length >= 1);
		expect(cancelRunner.cancel(cancelStart.jobId)).toEqual({ ok: true });
		await waitFor(
			() => cancelRunner.getState(cancelStart.jobId, { workspaceDir: ws }).job.status === "cancelled",
		);
		const cancelledJob = cancelRunner.getState(cancelStart.jobId, { workspaceDir: ws }).job;
		expect(cancelledJob.files.map((f) => f.status)).toEqual(["cancelled", "cancelled", "cancelled"]);
		expect(slow.state.calls).toHaveLength(1);
		expect(slow.state.aborted).toBe(1);
		expect(cancelRunner.cancel("missing")).toMatchObject({ ok: false, reason: "not-found" });
	});

	it("超时中断单份文档", async () => {
		const ws = makeWorkspace("timeout", { "a.md": "一段" });
		const rec = recorded();
		const slow = makeHostFactory(() => "__HANG__");
		const runner = createTranslationRunner({
			...rec.options,
			...modelDeps(),
			timeoutMs: 20,
			createHost: slow.createHost,
		});
		const started = await runner.start({ workspaceDir: ws, paths: ["a.md"], targetLanguage: "en" });
		await waitFor(() => runner.getState(started.jobId, { workspaceDir: ws }).job.status === "done");
		const file = runner.getState(started.jobId, { workspaceDir: ws }).job.files[0];
		expect(file.status).toBe("failed");
		expect(file.error).toContain("翻译超时");
	});
});

describe("逐段编辑与单段重译", () => {
	it("编辑译文保存：空文本置 missing，边界校验，运行中拒绝", async () => {
		const ws = makeWorkspace("edit", { "a.txt": "第一段\n第二段" });
		const host = makeHostFactory(replyTranslations({ 1: "First" }));
		const runner = createTranslationRunner({ ...recorded().options, ...modelDeps(), createHost: host.createHost });
		const started = await runner.start({ workspaceDir: ws, paths: ["a.txt"], targetLanguage: "en" });
		await waitFor(() => runner.getState(started.jobId, { workspaceDir: ws }).job.status === "done");

		const edited = runner.updateParagraphTranslation({
			jobId: started.jobId,
			fileIndex: 0,
			paragraphId: 2,
			text: "  Second (edited)  ",
		});
		expect(edited.ok).toBe(true);
		expect(edited.job.files[0].paragraphs[1]).toMatchObject({
			translation: "Second (edited)",
			status: "done",
		});
		expect(edited.job.counts.paragraphs).toEqual({ total: 2, translated: 2, missing: 0 });
		const cleared = runner.updateParagraphTranslation({
			jobId: started.jobId,
			fileIndex: 0,
			paragraphId: 1,
			text: "   ",
		});
		expect(cleared.ok).toBe(true);
		expect(cleared.job.files[0].paragraphs[0]).toMatchObject({ translation: "", status: "missing" });

		expect(
			runner.updateParagraphTranslation({ jobId: started.jobId, fileIndex: 0, paragraphId: 9, text: "x" }),
		).toMatchObject({ ok: false, reason: "invalid-paragraph" });
		expect(
			runner.updateParagraphTranslation({ jobId: started.jobId, fileIndex: 5, paragraphId: 1, text: "x" }),
		).toMatchObject({ ok: false, reason: "invalid-file" });
		expect(
			runner.updateParagraphTranslation({ jobId: started.jobId, fileIndex: 0, paragraphId: 1, text: 1 }),
		).toMatchObject({ ok: false, reason: "invalid-text" });
		expect(
			runner.updateParagraphTranslation({
				jobId: started.jobId,
				fileIndex: 0,
				paragraphId: 1,
				text: "x".repeat(5001),
			}),
		).toMatchObject({ ok: false, reason: "invalid-text" });
		expect(
			runner.updateParagraphTranslation({ jobId: "missing", fileIndex: 0, paragraphId: 1, text: "x" }),
		).toMatchObject({ ok: false, reason: "not-found" });

		let release;
		const gate = new Promise((resolve) => {
			release = resolve;
		});
		const slowRunner = createTranslationRunner({
			...recorded().options,
			...modelDeps(),
			createHost: makeHostFactory(async () => {
				await gate;
				return replyTranslations({ 1: "x" });
			}).createHost,
		});
		const running = await slowRunner.start({ workspaceDir: ws, paths: ["a.txt"], targetLanguage: "en" });
		expect(
			slowRunner.updateParagraphTranslation({ jobId: running.jobId, fileIndex: 0, paragraphId: 1, text: "x" }),
		).toMatchObject({ ok: false, reason: "busy" });
		release();
		await waitFor(() => slowRunner.getState(running.jobId, { workspaceDir: ws }).job.status === "done");
	});

	it("重译本段只更新该段；模型门与失败保留原值", async () => {
		const ws = makeWorkspace("retranslate", { "a.txt": "第一段\n第二段" });
		const host = makeHostFactory((_prompt, count) =>
			count === 1 ? replyTranslations({ 1: "First", 2: "Second" }) : replyTranslations({ 1: "First v2" }),
		);
		const runner = createTranslationRunner({
			...recorded().options,
			...modelDeps(),
			createHost: host.createHost,
		});
		const started = await runner.start({ workspaceDir: ws, paths: ["a.txt"], targetLanguage: "en" });
		await waitFor(() => runner.getState(started.jobId, { workspaceDir: ws }).job.status === "done");
		const retranslated = await runner.retranslateParagraph({
			jobId: started.jobId,
			fileIndex: 0,
			paragraphId: 1,
		});
		expect(retranslated.ok).toBe(true);
		expect(retranslated.job.files[0].paragraphs.map((p) => p.translation)).toEqual(["First v2", "Second"]);
		expect(host.state.calls).toHaveLength(2);
		expect(host.state.calls[1]).toContain("[1] 第一段");

		const failingHost = makeHostFactory((_prompt, count) =>
			count === 1 ? replyTranslations({ 1: "First" }) : "not json",
		);
		const failingRunner = createTranslationRunner({
			...recorded().options,
			...modelDeps(),
			createHost: failingHost.createHost,
		});
		const failStart = await failingRunner.start({ workspaceDir: ws, paths: ["a.txt"], targetLanguage: "en" });
		await waitFor(() => failingRunner.getState(failStart.jobId, { workspaceDir: ws }).job.status === "done");
		const failed = await failingRunner.retranslateParagraph({
			jobId: failStart.jobId,
			fileIndex: 0,
			paragraphId: 1,
		});
		expect(failed).toMatchObject({ ok: false, reason: "invalid-output" });
		expect(failingRunner.getState(failStart.jobId, { workspaceDir: ws }).job.files[0].paragraphs[0].translation).toBe(
			"First",
		);

		const missingOutput = makeHostFactory((_prompt, count) =>
			count === 1 ? replyTranslations({ 1: "First" }) : replyTranslations({}),
		);
		const missingRunner = createTranslationRunner({
			...recorded().options,
			...modelDeps(),
			createHost: missingOutput.createHost,
		});
		const mStart = await missingRunner.start({ workspaceDir: ws, paths: ["a.txt"], targetLanguage: "en" });
		await waitFor(() => missingRunner.getState(mStart.jobId, { workspaceDir: ws }).job.status === "done");
		expect(
			await missingRunner.retranslateParagraph({ jobId: mStart.jobId, fileIndex: 0, paragraphId: 1 }),
		).toMatchObject({ ok: false, reason: "invalid-output" });

		const noModelRunner = createTranslationRunner({
			...recorded().options,
			getModelKey: () => "",
			createHost: makeHostFactory(replyTranslations({ 1: "x" })).createHost,
		});
		const noModelStart = await noModelRunner.start({ workspaceDir: ws, paths: ["a.txt"], targetLanguage: "en" });
		expect(noModelStart).toMatchObject({ ok: false, reason: "no-model" });
	});
});

describe("导出：双语 Markdown / docx、重名、改源与事务", () => {
	it("导出文本双语文档：默认 双语结果/、缺失标未翻译、重名（2）、原文档不变、审计不含原文译文", async () => {
		const ws = makeWorkspace("export-text", { "说明.txt": "甲方签订合同。\n第二段\n第三段" });
		const rec = recorded();
		const host = makeHostFactory(replyTranslations({ 1: "Party A signs the Contract.", 2: "Second paragraph" }));
		const runner = createTranslationRunner({
			...rec.options,
			...modelDeps(),
			createHost: host.createHost,
			now: () => new Date(2027, 0, 2, 9, 5).getTime(),
		});
		const started = await runner.start({
			workspaceDir: ws,
			paths: ["说明.txt"],
			targetLanguage: "en",
			glossary: GLOSSARY,
		});
		await waitFor(() => runner.getState(started.jobId, { workspaceDir: ws }).job.status === "done");
		const exported = await runner.exportReport({ jobId: started.jobId });
		expect(exported).toMatchObject({ ok: true, documents: 1, paragraphs: 3, translated: 2, missing: 1 });
		expect(exported.files[0]).toMatchObject({
			fileName: "双语-说明-20270102-0905.md",
			relPath: "双语结果/双语-说明-20270102-0905.md",
		});
		const outPath = join(ws, "双语结果", exported.files[0].fileName);
		const output = readFileSync(outPath, "utf8");
		expect(output).toContain("# 双语对照 · 说明.txt（English）");
		expect(output).toContain("**原文**\n\n甲方签订合同。\n\n**译文**\n\nParty A signs the Contract.");
		expect(output).toContain("**原文**\n\n第三段\n\n**译文**\n\n（未翻译）");
		expect(readFileSync(join(ws, "说明.txt"), "utf8")).toBe("甲方签订合同。\n第二段\n第三段");
		expect(rec.audits.at(-1).detail).toContain("双语导出：双语结果，1 份文档，2 段已翻译");
		const serializedAudit = JSON.stringify(rec.audits);
		expect(serializedAudit).not.toContain("甲方");
		expect(serializedAudit).not.toContain("Party A");
		expect(serializedAudit).not.toContain("签订合同");

		const again = await runner.exportReport({ jobId: started.jobId });
		expect(again.files[0].fileName).toBe("双语-说明-20270102-0905（2）.md");
		expect(readdirSync(join(ws, "双语结果")).length).toBe(2);
		expect(readFileSync(outPath, "utf8")).toBe(output);

		const custom = await runner.exportReport({ jobId: started.jobId, outputDir: "输出/双语" });
		expect(custom.files[0].relPath).toBe("输出/双语/双语-说明-20270102-0905.md");
	});

	it("导出 docx 双语：原段落保留、每组段落后插入译段落、属性与其它 zip 条目保留、可重新打开", async () => {
		const buffer = await makeDocx([["甲方", "签订合同。"], "", "第二段"]);
		const ws = makeWorkspace("export-docx", {});
		writeFileSync(join(ws, "合同.docx"), buffer);
		const rec = recorded();
		const host = makeHostFactory(replyTranslations({ 1: "Party A signs the Contract." }));
		const runner = createTranslationRunner({
			...rec.options,
			...modelDeps(),
			createHost: host.createHost,
			now: () => new Date(2027, 0, 2, 9, 5).getTime(),
		});
		const started = await runner.start({
			workspaceDir: ws,
			paths: ["合同.docx"],
			targetLanguage: "en",
		});
		await waitFor(() => runner.getState(started.jobId, { workspaceDir: ws }).job.status === "done");
		const exported = await runner.exportReport({ jobId: started.jobId });
		expect(exported.ok, JSON.stringify(exported)).toBe(true);
		expect(exported.files[0].fileName).toBe("双语-合同-20270102-0905.docx");
		const outPath = join(ws, "双语结果", exported.files[0].fileName);
		const zip = await JSZip.loadAsync(readFileSync(outPath));
		const xml = await zip.file("word/document.xml").async("string");
		expect(xml).toContain("甲方");
		expect(xml).toContain("签订合同。");
		expect(xml).toContain("Party A signs the Contract.");
		expect(xml).toContain("（未翻译）");
		expect(xml).toContain("<w:pPr><w:jc w:val=\"left\"/></w:pPr>");
		expect(xml).toContain("<w:rPr><w:b/></w:rPr>");
		const paragraphMatches = xml.match(/<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g) ?? [];
		// 2 个非空原段落 + 各插入 1 段译文
		expect(paragraphMatches).toHaveLength(4);
		expect(await zip.file("extra/keep.txt").async("string")).toBe("其他条目原样保留");
		expect(readFileSync(join(ws, "合同.docx")).equals(buffer)).toBe(true);
		const reopened = await JSZip.loadAsync(readFileSync(outPath));
		expect(await reopened.file("word/document.xml").async("string")).toBe(xml);
	});

	it("源文件变化 / 越界输出目录 / 输出目录为符号链接 / 无成功文档时拒绝且不留文件", async () => {
		const ws = makeWorkspace("export-guard", { "a.md": "第一段", "bad.docx": "not zip" });
		const rec = recorded();
		const runner = createTranslationRunner({
			...rec.options,
			...modelDeps(),
			createHost: makeHostFactory(replyTranslations({ 1: "First" })).createHost,
			now: () => new Date(2027, 0, 2, 9, 5).getTime(),
		});
		const started = await runner.start({ workspaceDir: ws, paths: ["a.md"], targetLanguage: "en" });
		await waitFor(() => runner.getState(started.jobId, { workspaceDir: ws }).job.status === "done");
		const outside = await runner.exportReport({ jobId: started.jobId, outputDir: "../越界目录" });
		expect(outside).toMatchObject({ ok: false, reason: "outside-workspace" });
		expect(existsSync(join(ws, "..", "越界目录"))).toBe(false);
		expect(existsSync(join(ws, "双语结果"))).toBe(false);

		const outsideTarget = makeWorkspace("outside-target");
		symlinkSync(outsideTarget, join(ws, "链接目录"));
		expect(await runner.exportReport({ jobId: started.jobId, outputDir: "链接目录" })).toMatchObject({
			ok: false,
			reason: "symlink",
		});
		expect(readdirSync(outsideTarget)).toEqual([]);

		writeFileSync(join(ws, "a.md"), "第一段\n追加内容");
		const changed = await runner.exportReport({ jobId: started.jobId });
		expect(changed).toMatchObject({ ok: false, reason: "changed" });
		expect(existsSync(join(ws, "双语结果"))).toBe(false);

		const failed = await runner.start({ workspaceDir: ws, paths: ["bad.docx"], targetLanguage: "en" });
		await waitFor(() => runner.getState(failed.jobId, { workspaceDir: ws }).job.status === "done");
		expect(await runner.exportReport({ jobId: failed.jobId })).toMatchObject({
			ok: false,
			reason: "nothing-to-export",
		});
		expect(await runner.exportReport({ jobId: "missing" })).toMatchObject({ ok: false, reason: "not-found" });
	});

	it("按工作区隔离状态，且最多保留 10 个已完成作业", async () => {
		const wsA = makeWorkspace("iso-a", { "a.md": "第一段" });
		const wsB = makeWorkspace("iso-b", { "b.md": "第一段" });
		const runner = createTranslationRunner({
			...recorded().options,
			...modelDeps(),
			createHost: makeHostFactory(replyTranslations({ 1: "First" })).createHost,
		});
		const ids = [];
		for (let index = 0; index < 11; index += 1) {
			const started = await runner.start({ workspaceDir: wsA, paths: ["a.md"], targetLanguage: "en" });
			ids.push(started.jobId);
			await waitFor(() => runner.getState(started.jobId, { workspaceDir: wsA }).job.status === "done");
		}
		expect(ids[0]).toBe("translate-1");
		expect(ids.at(-1)).toBe("translate-11");
		const stateA = runner.getState(undefined, { workspaceDir: wsA });
		expect(stateA.jobs).toHaveLength(10);
		expect(stateA.jobs.some((item) => item.id === "translate-1")).toBe(false);
		const stateB = runner.getState(undefined, { workspaceDir: wsB });
		expect(stateB).toMatchObject({ ok: true, job: null, jobs: [] });
		const bJob = await runner.start({ workspaceDir: wsB, paths: ["b.md"], targetLanguage: "en" });
		await waitFor(() => runner.getState(bJob.jobId, { workspaceDir: wsB }).job.status === "done");
		expect(runner.getState(bJob.jobId, { workspaceDir: wsA }).job).toBeNull();
	});
});
