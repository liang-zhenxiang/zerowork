/**
 * xlsx 单元格写入（#514）的单元测试。
 *
 * 两层：
 * - **Node 封装**（`src/main/daemon/xlsx-set-cell.js`）用注入的 `run` 覆盖契约解析与
 *   错误映射（成功 JSON、引擎错误码、超时、输出截断、进程未启动、非契约输出）；
 * - **真跑引擎**（`resources/xlsx-engine/set_cell.py`）用 `tests/fixtures/xlsx/` 的
 *   夹具验证：字符串/数字写入保留样式、共享字符串只改目标单元格、公式与合并区域
 *   拒绝且不产出文件、其余条目逐字节一致。
 *
 * 引擎只用标准库；本机没有解释器时整组显式跳过（describe 名字里写明原因）。
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import JSZip from "jszip";
import {
	DEFAULT_SET_CELL_SCRIPT,
	XlsxCellError,
	inspectXlsxCell,
	setXlsxCell,
	setXlsxCells,
} from "../../src/main/daemon/xlsx-set-cell.js";

vi.setConfig({ testTimeout: 30_000 });

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const ENGINE = join(ROOT, "resources", "xlsx-engine", DEFAULT_SET_CELL_SCRIPT);
const FIXTURES = join(ROOT, "tests", "fixtures", "xlsx");
const INLINE = join(FIXTURES, "inline-strings.xlsx");
const SHARED = join(FIXTURES, "shared-strings.xlsx");

let dirs = [];

function tempDir() {
	const dir = mkdtempSync(join(tmpdir(), "zerowork-xlsx-set-"));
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
		engineDir: join(ROOT, "resources", "xlsx-engine"),
		inputPath: "/tmp/in.xlsx",
		outputPath: "/tmp/out.xlsx",
		sheet: "数据",
		cell: "B2",
		value: "新文本",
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

const WRITE_OK = { ok: true, sheet: "数据", cell: "B2", kind: "string", old: "旧", value: "新文本", entries: 7 };
const INSPECT_OK = { ok: true, sheet: "数据", cell: "B2", kind: "string", old: "旧", merged: null };

function successOutcome(report) {
	return { code: 0, stdout: `${JSON.stringify(report)}\n`, stderr: "" };
}

function failureOutcome(code, error, exitCode = 1) {
	return { code: exitCode, stdout: "", stderr: `${JSON.stringify({ ok: false, code, error })}\n` };
}

describe("契约：请求翻译与校验", () => {
	it("写入请求带 --in/--out/--sheet/--cell/--value/--type，且 cwd 与 PYTHONPATH 指向引擎目录", async () => {
		const { run, calls } = fakeRun(successOutcome(WRITE_OK));
		const result = await setXlsxCell(makeReq(), run);
		const { ok: _ok, ...rest } = WRITE_OK;
		expect(result).toEqual(rest);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({
			command: "python3",
			cwd: join(ROOT, "resources", "xlsx-engine"),
			env: { PYTHONPATH: join(ROOT, "resources", "xlsx-engine") },
		});
		expect(calls[0].args).toEqual([
			ENGINE,
			"--in=/tmp/in.xlsx",
			"--out=/tmp/out.xlsx",
			"--sheet=数据",
			"--cell=B2",
			"--value=新文本",
			"--type=string",
		]);
	});

	it("数字类型与自定义超时/输出上限", async () => {
		const { run, calls } = fakeRun(successOutcome({ ...WRITE_OK, kind: "number", value: "1.5" }));
		await setXlsxCell(makeReq({ value: "1.5", type: "number", timeoutMs: 1234, maxOutputBytes: 2048 }), run);
		expect(calls[0].args).toContain("--type=number");
		expect(calls[0].timeoutMs).toBe(1234);
		expect(calls[0].maxOutputBytes).toBe(2048);
	});

	it.each([
		["缺 python", { python: "" }],
		["缺 sheet", { sheet: "" }],
		["缺 cell", { cell: "" }],
		["value 不是字符串", { value: 1 }],
		["type 不合约", { type: "date" }],
		["缺 outputPath", { outputPath: "" }],
	])("参数不合法（%s）→ bad-request，且不启动进程", async (_label, overrides) => {
		const { run, calls } = fakeRun(successOutcome(WRITE_OK));
		const error = await capture(setXlsxCell(makeReq(overrides), run));
		expect(error).toBeInstanceOf(XlsxCellError);
		expect(error.code).toBe("bad-request");
		expect(calls).toHaveLength(0);
	});

	it("inspect 请求不带 --out/--value，返回 kind/old/merged", async () => {
		const { run, calls } = fakeRun(successOutcome(INSPECT_OK));
		const result = await inspectXlsxCell({ python: "python3", engineDir: join(ROOT, "resources", "xlsx-engine"), inputPath: "/tmp/a.xlsx", sheet: "数据", cell: "B2" }, run);
		const { ok: _inspected, ...rest } = INSPECT_OK;
		expect(result).toEqual(rest);
		expect(calls[0].args).toEqual([ENGINE, "--inspect", "--in=/tmp/a.xlsx", "--sheet=数据", "--cell=B2"]);
	});
});

describe("契约：输出解析与错误映射", () => {
	it.each([
		["missing-sheet", "工作表不存在"],
		["missing-cell", "单元格不存在"],
		["formula-cell", "公式单元格"],
		["merged-cell", "合并区域"],
		["not-xlsx", "不是有效的 .xlsx"],
	])("引擎错误码 %s → 可读错误并保留原因", async (code, hint) => {
		const { run } = fakeRun(failureOutcome(code, "引擎原始说明"));
		const error = await capture(setXlsxCell(makeReq(), run));
		expect(error).toBeInstanceOf(XlsxCellError);
		expect(error.code).toBe(code);
		expect(error.message).toContain(hint);
		expect(error.message).toContain("引擎原始说明");
	});

	it("成功 JSON 字段不合约 → engine-output-invalid", async () => {
		for (const patch of [
			{ kind: "date" },
			{ entries: 0 },
			{ old: 1 },
			{ sheet: "" },
		]) {
			const { run } = fakeRun(successOutcome({ ...WRITE_OK, ...patch }));
			expect((await capture(setXlsxCell(makeReq(), run))).code).toBe("engine-output-invalid");
		}
	});

	it("超时 / 输出截断 / 进程未启动 / 非契约输出", async () => {
		expect((await capture(setXlsxCell(makeReq(), fakeRun({ code: null, stdout: "", stderr: "", timedOut: true }).run))).code).toBe("timeout");
		expect((await capture(setXlsxCell(makeReq(), fakeRun({ code: 0, stdout: "", stderr: "", outputTruncated: true }).run))).code).toBe("output-too-large");
		expect((await capture(setXlsxCell(makeReq(), fakeRun({ code: null, stdout: "", stderr: "", error: "ENOENT" }).run))).code).toBe("spawn-failed");
		expect((await capture(setXlsxCell(makeReq(), fakeRun({ code: 1, stdout: "", stderr: "Traceback" }).run))).code).toBe("engine-output-invalid");
		expect((await capture(setXlsxCell(makeReq(), async () => void 0))).code).toBe("engine-output-invalid");
	});
});

describe("契约：批量写入", () => {
	const CELLS = [
		{ sheet: "数据", cell: "B2", value: "新值" },
		{ sheet: "汇总", cell: "A1", value: "合计新值" },
	];
	const OK = {
		ok: true,
		count: 2,
		entries: 7,
		cells: [
			{ sheet: "数据", cell: "B2", kind: "string", old: "旧", value: "新值" },
			{ sheet: "汇总", cell: "A1", kind: "string", old: "旧2", value: "合计新值" },
		],
	};

	it("cells 写成临时 JSON、用 --cells-file 调用，并在结束后清理", async () => {
		let seen = "";
		const run = async (req) => {
			const arg = req.args.find((item) => item.startsWith("--cells-file="));
			seen = arg.slice("--cells-file=".length);
			expect(existsSync(seen)).toBe(true);
			expect(JSON.parse(readFileSync(seen, "utf8"))).toHaveLength(2);
			return { code: 0, stdout: `${JSON.stringify(OK)}\n`, stderr: "" };
		};
		const result = await setXlsxCells(
			{ python: "python3", engineDir: join(ROOT, "resources", "xlsx-engine"), inputPath: "/tmp/a.xlsx", outputPath: "/tmp/b.xlsx", cells: CELLS },
			run,
		);
		expect(result).toMatchObject({ count: 2, entries: 7 });
		expect(result.cells).toHaveLength(2);
		expect(existsSync(seen)).toBe(false);
	});

	it("空数组 / 超过 100 条 / 条目不合法 → bad-request，且不启动进程", async () => {
		for (const cells of [
			[],
			Array.from({ length: 101 }, (_, index) => ({ sheet: "数据", cell: "A1", value: index })),
			[{ sheet: "", cell: "B2", value: "x" }],
			[{ sheet: "数据", cell: "B2" }],
			[{ sheet: "数据", cell: "B2", value: "x", type: "date" }],
		]) {
			let called = 0;
			const run = async () => {
				called += 1;
				return { code: 0, stdout: `${JSON.stringify(OK)}\n`, stderr: "" };
			};
			const error = await capture(
				setXlsxCells({ python: "python3", engineDir: join(ROOT, "resources", "xlsx-engine"), inputPath: "/tmp/a.xlsx", outputPath: "/tmp/b.xlsx", cells }, run),
			);
			expect(error.code).toBe("bad-request");
			expect(called).toBe(0);
		}
	});

	it("响应 count / cells 不一致或字段不合约 → engine-output-invalid", async () => {
		for (const patch of [{ count: 1 }, { cells: [] }, { cells: [{ sheet: "数据", cell: "B2", kind: "date", old: "x", value: "y" }] }]) {
			const run = async () => ({ code: 0, stdout: `${JSON.stringify({ ...OK, ...patch })}\n`, stderr: "" });
			const error = await capture(
				setXlsxCells({ python: "python3", engineDir: join(ROOT, "resources", "xlsx-engine"), inputPath: "/tmp/a.xlsx", outputPath: "/tmp/b.xlsx", cells: CELLS }, run),
			);
			expect(error.code).toBe("engine-output-invalid");
		}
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

async function sheetXml(path, name = "xl/worksheets/sheet1.xml") {
	const zip = await JSZip.loadAsync(readFileSync(path));
	return zip.file(name).async("string");
}

const describeEngine = PYTHON === null ? describe.skip : describe;

describeEngine("真跑引擎（需要 python3 / python / py -3；本机没有解释器时整组跳过）", () => {
	it("字符串写入：保留 s 样式与其它单元格，其余条目逐字节一致", async () => {
		const dir = tempDir();
		const out = join(dir, "inline-out.xlsx");
		const before = await inspectZip(INLINE);
		const result = runEngine([`--in=${INLINE}`, `--out=${out}`, "--sheet=数据", "--cell=B2", "--value=改后的文本"]);
		expect(result.status, result.stderr).toBe(0);
		const report = JSON.parse(result.stdout.trim());
		expect(report).toMatchObject({ ok: true, sheet: "数据", cell: "B2", kind: "string", old: "本季度营收", value: "改后的文本" });

		const xml = await sheetXml(out);
		expect(xml).toContain('<c r="B2" t="inlineStr"><is><t>改后的文本</t></is></c>');
		expect(xml).toContain('<c r="A2" t="inlineStr"><is><t>本季度营收</t></is></c>');
		/* 样式单元格（C2 s="2"）与公式都没被碰。 */
		expect(xml).toContain('<c r="C2" s="2"><v>123.45</v></c>');
		expect(xml).toContain("<f>C2*2</f>");

		const after = await inspectZip(out);
		const changed = after.filter((entry, index) => entry.sha256 !== before[index].sha256).map((entry) => entry.name);
		expect(changed).toEqual(["xl/worksheets/sheet1.xml"]);
	});

	it("数字写入：保留 s，去掉 t 属性", async () => {
		const dir = tempDir();
		const out = join(dir, "number-out.xlsx");
		const result = runEngine([`--in=${INLINE}`, `--out=${out}`, "--sheet=数据", "--cell=C2", "--value=99.5", "--type=number"]);
		expect(result.status, result.stderr).toBe(0);
		const xml = await sheetXml(out);
		expect(xml).toContain('<c r="C2" s="2"><v>99.5</v></c>');
		expect(JSON.parse(result.stdout.trim()).kind).toBe("number");
	});

	it("共享字符串：只改目标单元格，另一个引用者与 sharedStrings 不变", async () => {
		const dir = tempDir();
		const out = join(dir, "shared-out.xlsx");
		const before = await inspectZip(SHARED);
		const result = runEngine([`--in=${SHARED}`, `--out=${out}`, "--sheet=数据", "--cell=A1", "--value=只改 A1"]);
		expect(result.status, result.stderr).toBe(0);
		expect(JSON.parse(result.stdout.trim()).old).toBe("共享文本");

		const xml = await sheetXml(out);
		expect(xml).toContain('<c r="A1" t="inlineStr"><is><t>只改 A1</t></is></c>');
		expect(xml).toContain('<c r="B1" t="s"><v>0</v></c>');

		const zip = await JSZip.loadAsync(readFileSync(out));
		const shared = await zip.file("xl/sharedStrings.xml").async("string");
		expect(shared).toContain("<t>共享文本</t>");

		const after = await inspectZip(out);
		const changed = after.filter((entry, index) => entry.sha256 !== before[index].sha256).map((entry) => entry.name);
		expect(changed).toEqual(["xl/worksheets/sheet1.xml"]);
	});

	it("公式单元格 → formula-cell，且不产出输出文件", () => {
		const dir = tempDir();
		const out = join(dir, "never.xlsx");
		const result = runEngine([`--in=${INLINE}`, `--out=${out}`, "--sheet=数据", "--cell=D2", "--value=1"]);
		expect(result.status).toBe(1);
		expect(JSON.parse(result.stderr.trim()).code).toBe("formula-cell");
		expectNoOutput(out);
	});

	it("合并区域非锚点 → merged-cell；锚点可以写", () => {
		const dir = tempDir();
		const out = join(dir, "merged-anchor.xlsx");
		const rejected = runEngine([`--in=${INLINE}`, `--out=${join(dir, "never.xlsx")}`, "--sheet=数据", "--cell=F2", "--value=x"]);
		expect(rejected.status).toBe(1);
		expect(JSON.parse(rejected.stderr.trim()).code).toBe("merged-cell");
		expectNoOutput(join(dir, "never.xlsx"));

		const ok = runEngine([`--in=${INLINE}`, `--out=${out}`, "--sheet=数据", "--cell=E2", "--value=合并后的值"]);
		expect(ok.status, ok.stderr).toBe(0);
	});

	it("工作表 / 单元格不存在 → 可读拒绝，不产出文件", () => {
		const dir = tempDir();
		for (const [args, code, hint] of [
			[["--sheet=不存在", "--cell=A1", "--value=x"], "missing-sheet", "工作表"],
			[["--sheet=数据", "--cell=Z99", "--value=x"], "missing-cell", "没有单元格"],
		]) {
			const result = runEngine([`--in=${INLINE}`, `--out=${join(dir, "never.xlsx")}`, ...args]);
			expect(result.status).toBe(1);
			const error = JSON.parse(result.stderr.trim());
			expect(error.code).toBe(code);
			expect(error.error).toContain(hint);
			expectNoOutput(join(dir, "never.xlsx"));
		}
	});

	it("inspect：读出字符串/数字/公式/合并状态", () => {
		for (const [cell, kind] of [["A2", "string"], ["C2", "number"], ["D2", "formula"]]) {
			const result = runEngine([`--in=${INLINE}`, "--inspect", "--sheet=数据", `--cell=${cell}`]);
			expect(result.status, result.stderr).toBe(0);
			expect(JSON.parse(result.stdout.trim())).toMatchObject({ kind, cell });
		}
		const merged = JSON.parse(runEngine([`--in=${INLINE}`, "--inspect", "--sheet=数据", "--cell=E2"]).stdout.trim());
		expect(merged.merged).toBe("E2:F2");
	});

	it("非法 .xlsx（不是 zip）→ not-xlsx，且不产出文件", () => {
		const dir = tempDir();
		const bad = join(dir, "bad.xlsx");
		writeFileSync(bad, "not a zip");
		const out = join(dir, "never.xlsx");
		const result = runEngine([`--in=${bad}`, `--out=${out}`, "--sheet=数据", "--cell=A1", "--value=x"]);
		expect(result.status).toBe(1);
		expect(JSON.parse(result.stderr.trim()).code).toBe("not-xlsx");
		expectNoOutput(out);
	});

	it("批量：跨两个工作表写入成功，其余条目逐字节一致", async () => {
		const dir = tempDir();
		const out = join(dir, "batch-out.xlsx");
		const cellsFile = join(dir, "cells.json");
		writeFileSync(
			cellsFile,
			JSON.stringify([
				{ sheet: "数据", cell: "B2", value: "批量改后的值" },
				{ sheet: "汇总", cell: "A1", value: "批量合计" },
			]),
		);
		const before = await inspectZip(INLINE);
		const result = runEngine([`--in=${INLINE}`, `--out=${out}`, `--cells-file=${cellsFile}`]);
		expect(result.status, result.stderr).toBe(0);
		const report = JSON.parse(result.stdout.trim());
		expect(report).toMatchObject({ ok: true, count: 2 });
		expect(report.cells.map((cell) => `${cell.sheet}!${cell.cell}`)).toEqual(["数据!B2", "汇总!A1"]);

		const sheet1 = await sheetXml(out, "xl/worksheets/sheet1.xml");
		const sheet2 = await sheetXml(out, "xl/worksheets/sheet2.xml");
		expect(sheet1).toContain("批量改后的值");
		expect(sheet2).toContain("批量合计");
		const after = await inspectZip(out);
		const changed = after.filter((entry, index) => entry.sha256 !== before[index].sha256).map((entry) => entry.name);
		expect(changed).toEqual(["xl/worksheets/sheet1.xml", "xl/worksheets/sheet2.xml"]);
	});

	it("批量：重复单元格 → 拒绝且不产出文件", () => {
		const dir = tempDir();
		const out = join(dir, "never.xlsx");
		const cellsFile = join(dir, "dup.json");
		writeFileSync(cellsFile, JSON.stringify([{ sheet: "数据", cell: "B2", value: "a" }, { sheet: "数据", cell: "b2", value: "b" }]));
		const result = runEngine([`--in=${INLINE}`, `--out=${out}`, `--cells-file=${cellsFile}`]);
		expect(result.status).toBe(1);
		const error = JSON.parse(result.stderr.trim());
		expect(error.code).toBe("bad-input");
		expect(error.error).toContain("重复");
		expectNoOutput(out);
	});

	it("批量：第 2 条公式 → 整次不写（第 1 条也不落盘）", () => {
		const dir = tempDir();
		const out = join(dir, "never.xlsx");
		const cellsFile = join(dir, "formula.json");
		writeFileSync(cellsFile, JSON.stringify([{ sheet: "数据", cell: "B2", value: "a" }, { sheet: "数据", cell: "D2", value: "x" }]));
		const result = runEngine([`--in=${INLINE}`, `--out=${out}`, `--cells-file=${cellsFile}`]);
		expect(result.status).toBe(1);
		const error = JSON.parse(result.stderr.trim());
		expect(error.code).toBe("formula-cell");
		expect(error.error).toContain("第 2 条");
		expectNoOutput(out);
	});

	it("输出沿用源文件权限位（POSIX）", () => {
		if (process.platform === "win32") return;
		const dir = tempDir();
		const src = join(dir, "mode.xlsx");
		const out = join(dir, "mode-out.xlsx");
		copyFileSync(INLINE, src);
		chmodSync(src, 0o640);
		const result = runEngine([`--in=${src}`, `--out=${out}`, "--sheet=数据", "--cell=B2", "--value=x"]);
		expect(result.status).toBe(0);
		expect(statSync(out).mode & 0o777).toBe(0o640);
	});
});
