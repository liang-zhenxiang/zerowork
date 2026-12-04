/**
 * pptx 单页文本替换（#559）的单元测试。
 *
 * 两层：
 * - **Node 封装**（`src/main/daemon/pptx-patch.js`）用注入的 `run` 覆盖请求翻译与
 *   契约 / 错误映射；
 * - **真跑引擎**（`resources/pptx-engine/replace_text.py`）用夹具验证：演示顺序的
 *   页码解析、唯一命中替换、run 格式保留、其余 zip 条目逐字节一致，以及
 *   找不到 / 多处命中 / 跨 run / 缺页的拒绝。
 *
 * 引擎只用标准库；本机没有解释器时整组显式跳过。
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import JSZip from "jszip";
import {
	DEFAULT_PATCH_SCRIPT,
	PptxPatchError,
	inspectPptx,
	normalizeRequest,
	patchPptx,
} from "../../src/main/daemon/pptx-patch.js";

vi.setConfig({ testTimeout: 30_000 });

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const ENGINE = join(ROOT, "resources", "pptx-engine", DEFAULT_PATCH_SCRIPT);
const FIXTURES = join(ROOT, "tests", "fixtures", "pptx");
const BASIC = join(FIXTURES, "text-basic.pptx");
const REORDERED = join(FIXTURES, "reordered.pptx");
const SLIDE1 = "ppt/slides/slide1.xml";
const SLIDE2 = "ppt/slides/slide2.xml";

let dirs = [];

function tempDir() {
	const dir = mkdtempSync(join(tmpdir(), "zerowork-pptx-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	dirs = [];
});

function sha256Bytes(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
}

async function inspectZip(path) {
	const zip = await JSZip.loadAsync(readFileSync(path));
	const entries = [];
	for (const name of Object.keys(zip.files).sort()) {
		const file = zip.file(name);
		entries.push({ name, sha256: file === null ? null : sha256Bytes(await file.async("nodebuffer")) });
	}
	return entries;
}

function makeReq(overrides = {}) {
	return {
		python: "python3",
		engineDir: join(ROOT, "resources", "pptx-engine"),
		inputPath: "/tmp/in.pptx",
		outputPath: "/tmp/out.pptx",
		slide: 1,
		find: "本季度营收增长",
		replace: "本季度净收入增长",
		...overrides,
	};
}

function fakeRun(outcome) {
	const calls = [];
	const run = async (req) => {
		calls.push(req);
		return outcome;
	};
	return { run, calls };
}

async function capture(promise) {
	try {
		await promise;
		return null;
	} catch (error) {
		return error;
	}
}

const OK = {
	ok: true,
	edits: 1,
	slides: [1],
	slide: 1,
	part: SLIDE1,
	entries: 6,
	changed: 1,
	bytes_before: 21,
	bytes_after: 24,
	other_entries_unchanged: true,
};

const OK_INSPECT = {
	ok: true,
	slide: 1,
	part: SLIDE1,
	context: { part: SLIDE1, title: "季度报告", paragraph: 2, text: "本季度营收增长", offset: 0, length: 7, slide: 1 },
};

const OK_BATCH = {
	ok: true,
	edits: 2,
	slides: [1, 2],
	entries: 6,
	changed: 2,
	other_entries_unchanged: true,
};

describe("契约：请求与解析", () => {
	it("请求翻译成 CLI 参数，成功输出映射为驼峰字段", async () => {
		const { run, calls } = fakeRun({ code: 0, stdout: `${JSON.stringify(OK)}\n`, stderr: "" });
		const result = await patchPptx(makeReq(), run);
		expect(result).toEqual({
			edits: 1,
			slides: [1],
			entries: 6,
			changed: 1,
			otherEntriesUnchanged: true,
			slide: 1,
			part: SLIDE1,
			bytesBefore: 21,
			bytesAfter: 24,
		});
		expect(calls[0].args).toEqual([
			ENGINE,
			"--in=/tmp/in.pptx",
			"--out=/tmp/out.pptx",
			"--slide=1",
			"--find=本季度营收增长",
			"--replace=本季度净收入增长",
		]);
	});

	it.each([
		["缺 python", { python: "" }],
		["slide 不是整数", { slide: 1.5 }],
		["slide 为 0", { slide: 0 }],
		["find 为空", { find: "" }],
		["replace 不是字符串", { replace: undefined }],
		["缺 outputPath", { outputPath: "" }],
		["edits 为空", { slide: void 0, find: void 0, replace: void 0, edits: [] }],
		["edits 与单条同时给出", { edits: [{ slide: 1, find: "x", replace: "y" }] }],
		["edits 超过 20 条", { slide: void 0, find: void 0, replace: void 0, edits: Array.from({ length: 21 }, () => ({ slide: 1, find: "x", replace: "y" })) }],
		["edits 的 slide 为 0", { slide: void 0, find: void 0, replace: void 0, edits: [{ slide: 0, find: "x", replace: "y" }] }],
	])("参数不合法（%s）→ bad-request，且不启动进程", async (_label, overrides) => {
		const { run, calls } = fakeRun({ code: 0, stdout: `${JSON.stringify(OK)}\n`, stderr: "" });
		const error = await capture(patchPptx(makeReq(overrides), run));
		expect(error).toBeInstanceOf(PptxPatchError);
		expect(error.code).toBe("bad-request");
		expect(calls).toHaveLength(0);
	});

	it.each([
		["missing-slide", "幻灯片不存在"],
		["not-found", "找不到要替换的原文"],
		["multiple-matches", "多处命中"],
		["cross-run", "拆在多个 run"],
		["not-pptx", "不是有效的 .pptx"],
	])("引擎错误码 %s → 可读错误并保留原因", async (code, hint) => {
		const { run } = fakeRun({
			code: 1,
			stdout: "",
			stderr: `${JSON.stringify({ ok: false, code, error: "引擎原始说明" })}\n`,
		});
		const error = await capture(patchPptx(makeReq(), run));
		expect(error.code).toBe(code);
		expect(error.message).toContain(hint);
		expect(error.message).toContain("引擎原始说明");
	});

	it("成功 JSON 字段不合约 / 超时 / 未启动 / 非契约输出", async () => {
		for (const patch of [
			{ changed: 2 },
			{ edits: 0 },
			{ slides: [] },
			{ slide: 0 },
			{ part: "ppt/other.xml" },
			{ entries: 0 },
			{ other_entries_unchanged: false },
		]) {
			const { run } = fakeRun({ code: 0, stdout: `${JSON.stringify({ ...OK, ...patch })}\n`, stderr: "" });
			expect((await capture(patchPptx(makeReq(), run))).code).toBe("engine-output-invalid");
		}
		expect((await capture(patchPptx(makeReq(), fakeRun({ code: null, timedOut: true, stdout: "", stderr: "" }).run))).code).toBe("timeout");
		expect((await capture(patchPptx(makeReq(), fakeRun({ code: null, stdout: "", stderr: "", error: "ENOENT" }).run))).code).toBe("spawn-failed");
		expect((await capture(patchPptx(makeReq(), fakeRun({ code: 1, stdout: "", stderr: "Traceback" }).run))).code).toBe("engine-output-invalid");
	});

	it("edits 请求写成临时 JSON，用 --edits-file 传入，跑完清理", async () => {
		let seen;
		let seenPath;
		const run = async (req) => {
			const arg = req.args.find((value) => value.startsWith("--edits-file="));
			seenPath = arg.slice("--edits-file=".length);
			seen = JSON.parse(readFileSync(seenPath, "utf8"));
			return { code: 0, stdout: `${JSON.stringify(OK_BATCH)}\n`, stderr: "" };
		};
		const result = await patchPptx(
			makeReq({
				slide: void 0,
				find: void 0,
				replace: void 0,
				edits: [
					{ slide: 1, find: "本季度营收增长", replace: "新营收" },
					{ slide: 2, find: "第二页内容", replace: "新第二页" },
				],
			}),
			run,
		);
		expect(seen).toEqual([
			{ slide: 1, find: "本季度营收增长", replace: "新营收" },
			{ slide: 2, find: "第二页内容", replace: "新第二页" },
		]);
		expect(result).toEqual({ edits: 2, slides: [1, 2], entries: 6, changed: 2, otherEntriesUnchanged: true });
		expect(existsSync(seenPath)).toBe(false);
	});

	it("inspect：请求翻译与上下文解析", async () => {
		const { run, calls } = fakeRun({ code: 0, stdout: `${JSON.stringify(OK_INSPECT)}\n`, stderr: "" });
		const result = await inspectPptx(
			{ python: "python3", engineDir: join(ROOT, "resources", "pptx-engine"), inputPath: BASIC, slide: 1, find: "本季度营收增长" },
			run,
		);
		expect(result).toEqual({
			slide: 1,
			part: SLIDE1,
			title: "季度报告",
			paragraph: 2,
			text: "本季度营收增长",
			offset: 0,
			length: 7,
		});
		expect(calls[0].args).toEqual([ENGINE, `--in=${BASIC}`, "--slide=1", "--find=本季度营收增长", "--inspect"]);
		expect(calls[0].args).not.toContain("--out");
	});

	it("inspect：错误的 context 字段被判为契约外", async () => {
		for (const patch of [{ context: null }, { context: { ...OK_INSPECT.context, length: 0 } }, { context: { ...OK_INSPECT.context, offset: -1 } }]) {
			const { run } = fakeRun({ code: 0, stdout: `${JSON.stringify({ ...OK_INSPECT, ...patch })}\n`, stderr: "" });
			const error = await capture(
				inspectPptx({ python: "python3", engineDir: "x", inputPath: "/tmp/a.pptx", slide: 1, find: "x" }, run),
			);
			expect(error.code).toBe("engine-output-invalid");
		}
	});

	it("normalizeRequest 允许空 replace（删除文字）", () => {
		expect(normalizeRequest(makeReq({ replace: "" })).replace).toBe("");
	});
});

function detectPython() {
	const candidates = [];
	if (process.env.ZW_PYTHON) candidates.push([process.env.ZW_PYTHON, []]);
	candidates.push(["python3", []], ["python", []], ["py", ["-3"]]);
	for (const [command, prefix] of candidates) {
		const probe = spawnSync(command, [...prefix, "--version"], { encoding: "utf8", windowsHide: true, timeout: 10_000 });
		if (probe.status === 0) return { command, prefix };
	}
	return null;
}

const PYTHON = detectPython();

function runEngine(args) {
	return spawnSync(PYTHON.command, [...PYTHON.prefix, ENGINE, ...args], {
		encoding: "utf8",
		windowsHide: true,
		timeout: 60_000,
	});
}

function expectNoOutput(path) {
	expect(existsSync(path)).toBe(false);
}

async function slideXml(path, name) {
	const zip = await JSZip.loadAsync(readFileSync(path));
	return zip.file(name).async("string");
}

const describeEngine = PYTHON === null ? describe.skip : describe;

describeEngine("真跑引擎（需要 python3 / python / py -3；本机没有解释器时整组跳过）", () => {
	it("替换第 1 页唯一命中的文字：目标 a:t 变化、rPr 保留、其余条目逐字节一致", async () => {
		const dir = tempDir();
		const out = join(dir, "out.pptx");
		const before = await inspectZip(BASIC);
		const result = runEngine([
			`--in=${BASIC}`,
			`--out=${out}`,
			"--slide=1",
			"--find=本季度营收增长",
			"--replace=本季度净收入增长",
		]);
		expect(result.status, result.stderr).toBe(0);
		const report = JSON.parse(result.stdout.trim());
		expect(report).toMatchObject({ ok: true, slide: 1, part: SLIDE1, changed: 1, other_entries_unchanged: true });

		const xml = await slideXml(out, SLIDE1);
		expect(xml).toContain("<a:t>本季度净收入增长</a:t>");
		expect(xml).not.toContain("<a:t>本季度营收增长</a:t>");
		/* run 的格式原样保留，没有被重排或丢失。 */
		expect(xml).toContain('<a:rPr lang="zh-CN" sz="2400"/><a:t>本季度净收入增长</a:t>');
		expect(xml).toContain('<a:rPr lang="zh-CN" sz="4000" b="1"/><a:t>季度报告</a:t>');

		const after = await inspectZip(out);
		const changed = after.filter((entry, index) => entry.sha256 !== before[index].sha256).map((entry) => entry.name);
		expect(changed).toEqual([SLIDE1]);
		/* 第 2 页里也有同样的原文，但它不该被动。 */
		expect(await slideXml(out, SLIDE2)).toContain("<a:t>本季度营收增长</a:t>");
	});

	it("未指定页里的相同文字不受影响（第 2 页独立替换）", async () => {
		const dir = tempDir();
		const out = join(dir, "slide2.pptx");
		const result = runEngine([`--in=${BASIC}`, `--out=${out}`, "--slide=2", "--find=本季度营收增长", "--replace=第二页的新文字"]);
		expect(result.status, result.stderr).toBe(0);
		expect(JSON.parse(result.stdout.trim()).part).toBe(SLIDE2);
		expect(await slideXml(out, SLIDE2)).toContain("<a:t>第二页的新文字</a:t>");
		expect(await slideXml(out, SLIDE1)).toContain("<a:t>本季度营收增长</a:t>");
	});

	it("页码按演示顺序解析：打乱文件顺序后第 1 页仍是第 1 页", () => {
		const dir = tempDir();
		const out = join(dir, "reordered.pptx");
		const result = runEngine([`--in=${REORDERED}`, `--out=${out}`, "--slide=1", "--find=第二页内容", "--replace=新第二页"]);
		expect(result.status, result.stderr).toBe(0);
		const report = JSON.parse(result.stdout.trim());
		expect(report.part).toBe(SLIDE2);
	});

	it("替换文字里的 XML 特殊字符被正确转义，重新解析后文本一致", async () => {
		const dir = tempDir();
		const out = join(dir, "escape.pptx");
		const replaced = "A&B <C>";
		const result = runEngine([`--in=${BASIC}`, `--out=${out}`, "--slide=1", "--find=本季度营收增长", `--replace=${replaced}`]);
		expect(result.status, result.stderr).toBe(0);
		const xml = await slideXml(out, SLIDE1);
		expect(xml).toContain("<a:t>A&amp;B &lt;C&gt;</a:t>");
	});

	it("同格式相邻 run 合并替换：新文字写入第一个 run、其余清空、节点与格式不变", async () => {
		const dir = tempDir();
		const out = join(dir, "cross.pptx");
		const result = runEngine([`--in=${BASIC}`, `--out=${out}`, "--slide=1", "--find=跨 run 的文本", "--replace=合并后的整句"]);
		expect(result.status, result.stderr).toBe(0);
		const report = JSON.parse(result.stdout.trim());
		expect(report).toMatchObject({ ok: true, edits: 1, changed: 1 });

		const xml = await slideXml(out, SLIDE1);
		expect(xml).toContain("<a:t>合并后的整句</a:t>");
		expect(xml).toContain('<a:rPr lang="zh-CN" sz="2400"/><a:t></a:t>');
		/* 两个 run 都还在（节点不删除），格式保留。 */
		expect((xml.match(/<a:r>/g) ?? []).length).toBe(8);
		const before = await inspectZip(BASIC);
		const after = await inspectZip(out);
		const changed = after.filter((entry, index) => entry.sha256 !== before[index].sha256).map((entry) => entry.name);
		expect(changed).toEqual([SLIDE1]);
	});

	it("批量替换：两条都成功、涉及两页、其余条目不变", async () => {
		const dir = tempDir();
		const out = join(dir, "batch.pptx");
		const edits = join(dir, "edits.json");
		writeFileSync(
			edits,
			JSON.stringify([
				{ slide: 1, find: "本季度营收增长", replace: "新营收" },
				{ slide: 2, find: "第二页内容", replace: "新第二页" },
			]),
			"utf8",
		);
		const result = runEngine([`--in=${BASIC}`, `--out=${out}`, `--edits-file=${edits}`]);
		expect(result.status, result.stderr).toBe(0);
		expect(JSON.parse(result.stdout.trim())).toMatchObject({ edits: 2, slides: [1, 2], changed: 2 });
		expect(await slideXml(out, SLIDE1)).toContain("<a:t>新营收</a:t>");
		expect(await slideXml(out, SLIDE2)).toContain("<a:t>新第二页</a:t>");
	});

	it("批量中第 2 条失败 → 整次不写，错误指明第 2 条", () => {
		const dir = tempDir();
		const never = join(dir, "never.pptx");
		const edits = join(dir, "bad.json");
		writeFileSync(
			edits,
			JSON.stringify([
				{ slide: 1, find: "本季度营收增长", replace: "新营收" },
				{ slide: 1, find: "不存在的文字", replace: "x" },
			]),
			"utf8",
		);
		const result = runEngine([`--in=${BASIC}`, `--out=${never}`, `--edits-file=${edits}`]);
		expect(result.status).toBe(1);
		const error = JSON.parse(result.stderr.trim());
		expect(error.code).toBe("not-found");
		expect(error.error).toContain("第 2 条");
		expectNoOutput(never);
	});

	it("找不到 / 多处命中 / 格式不同的跨 run → 可读拒绝，且不产出文件", () => {
		const dir = tempDir();
		const never = join(dir, "never.pptx");
		const cases = [
			["本季度营收增长（出现在第 3 页）", "missing-slide", ["--slide=3"]],
			["不存在的文字", "not-found", ["--slide=1"]],
			["重复文字", "multiple-matches", ["--slide=1"]],
			["格式 不同", "cross-run", ["--slide=1"]],
		];
		for (const [_label, code, extra] of cases) {
			const find = _label.split("（")[0];
			const result = runEngine([`--in=${BASIC}`, `--out=${never}`, ...extra, `--find=${find}`, "--replace=x"]);
			expect(result.status).toBe(1);
			expect(JSON.parse(result.stderr.trim()).code).toBe(code);
			expectNoOutput(never);
		}
	});

	it("非法包 / 缺 presentation → 可读拒绝", () => {
		const dir = tempDir();
		const bad = join(dir, "bad.pptx");
		writeFileSync(bad, "not a zip");
		const never = join(dir, "never.pptx");
		const notZip = runEngine([`--in=${bad}`, `--out=${never}`, "--slide=1", "--find=x", "--replace=y"]);
		expect(notZip.status).toBe(1);
		expect(JSON.parse(notZip.stderr.trim()).code).toBe("not-pptx");
		expectNoOutput(never);
	});

	it("只读 inspect：单 run / 跨 run 的标题、段落与偏移正确，原文件不变", async () => {
		const before = sha256Bytes(readFileSync(BASIC));
		const single = runEngine([`--in=${BASIC}`, "--slide=1", "--find=本季度营收增长", "--inspect"]);
		expect(single.status, single.stderr).toBe(0);
		expect(JSON.parse(single.stdout.trim()).context).toMatchObject({
			title: "季度报告",
			paragraph: 2,
			text: "本季度营收增长",
			offset: 0,
			length: 7,
		});
		const cross = runEngine([`--in=${BASIC}`, "--slide=1", "--find=跨 run 的文本", "--inspect"]);
		expect(cross.status, cross.stderr).toBe(0);
		const context = JSON.parse(cross.stdout.trim()).context;
		expect(context.text).toBe("跨 run 的文本");
		expect(context.paragraph).toBe(3);
		expect(context.offset).toBe(0);
		/* 只读：原文件字节完全不变，也不会产出输出文件。 */
		expect(sha256Bytes(readFileSync(BASIC))).toBe(before);
	});

	it("只读 inspect：找不到时返回可读错误", () => {
		const result = runEngine([`--in=${BASIC}`, "--slide=1", "--find=不存在的文字", "--inspect"]);
		expect(result.status).toBe(1);
		expect(JSON.parse(result.stderr.trim()).code).toBe("not-found");
	});

	it("替换前后相同 / 空原文 → bad-input", () => {
		const dir = tempDir();
		const never = join(dir, "never.pptx");
		const same = runEngine([`--in=${BASIC}`, `--out=${never}`, "--slide=1", "--find=本季度营收增长", "--replace=本季度营收增长"]);
		expect(same.status).toBe(1);
		expect(JSON.parse(same.stderr.trim()).code).toBe("bad-input");
		const empty = runEngine([`--in=${BASIC}`, `--out=${never}`, "--slide=1", "--find=", "--replace=y"]);
		expect(empty.status).toBe(1);
		expect(JSON.parse(empty.stderr.trim()).code).toBe("bad-input");
		expectNoOutput(never);
	});
});
