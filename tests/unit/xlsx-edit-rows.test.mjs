/**
 * xlsx 插入/删除行（#540）的单元测试。
 *
 * 两层：
 * - **Node 封装**（`src/main/daemon/xlsx-edit-rows.js`）用注入的 `run` 覆盖请求翻译与
 *   契约/错误映射；
 * - **真跑引擎**（`resources/xlsx-engine/edit_rows.py`）用 `data-table.xlsx` 验证：
 *   插入/删除后行号与单元格引用平移、dimension 更新、其余条目逐字节一致；公式 /
 *   合并 / 条件格式 / 数据验证 / 自动筛选 / 表格对象 / 绘图 / 超链接 / 冻结窗格
 *   逐类拒绝且不产出文件。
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
	DEFAULT_EDIT_ROWS_SCRIPT,
	XlsxRowsError,
	editXlsxRows,
} from "../../src/main/daemon/xlsx-edit-rows.js";

vi.setConfig({ testTimeout: 30_000 });

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const ENGINE = join(ROOT, "resources", "xlsx-engine", DEFAULT_EDIT_ROWS_SCRIPT);
const FIXTURES = join(ROOT, "tests", "fixtures", "xlsx");
const DATA_TABLE = join(FIXTURES, "data-table.xlsx");
const COMPLEX = join(FIXTURES, "inline-strings.xlsx");
const SHEET1 = "xl/worksheets/sheet1.xml";

let dirs = [];

function tempDir() {
	const dir = mkdtempSync(join(tmpdir(), "zerowork-xlsx-rows-"));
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
		action: "delete",
		row: 3,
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

const OK = { ok: true, sheet: "数据", action: "delete", row: 3, rows_before: 5, rows_after: 4, entries: 7 };

describe("契约：请求与解析", () => {
	it("请求翻译成 CLI 参数，成功输出映射为驼峰字段", async () => {
		const { run, calls } = fakeRun({ code: 0, stdout: `${JSON.stringify(OK)}\n`, stderr: "" });
		const result = await editXlsxRows(makeReq(), run);
		expect(result).toEqual({ sheet: "数据", action: "delete", row: 3, rowsBefore: 5, rowsAfter: 4, entries: 7 });
		expect(calls[0].args).toEqual([
			ENGINE,
			"--in=/tmp/in.xlsx",
			"--out=/tmp/out.xlsx",
			"--sheet=数据",
			"--action=delete",
			"--row=3",
		]);
	});

	it.each([
		["缺 python", { python: "" }],
		["action 不合约", { action: "move" }],
		["row 不是整数", { row: 1.5 }],
		["row 为 0", { row: 0 }],
		["缺 sheet", { sheet: "" }],
		["缺 outputPath", { outputPath: "" }],
	])("参数不合法（%s）→ bad-request，且不启动进程", async (_label, overrides) => {
		const { run, calls } = fakeRun({ code: 0, stdout: `${JSON.stringify(OK)}\n`, stderr: "" });
		const error = await capture(editXlsxRows(makeReq(overrides), run));
		expect(error).toBeInstanceOf(XlsxRowsError);
		expect(error.code).toBe("bad-request");
		expect(calls).toHaveLength(0);
	});

	it.each([
		["missing-sheet", "工作表不存在"],
		["missing-row", "行不存在"],
		["unsupported-structure", "表的结构不受支持"],
		["not-xlsx", "不是有效的 .xlsx"],
	])("引擎错误码 %s → 可读错误并保留原因", async (code, hint) => {
		const { run } = fakeRun({
			code: 1,
			stdout: "",
			stderr: `${JSON.stringify({ ok: false, code, error: "引擎原始说明" })}\n`,
		});
		const error = await capture(editXlsxRows(makeReq(), run));
		expect(error.code).toBe(code);
		expect(error.message).toContain(hint);
		expect(error.message).toContain("引擎原始说明");
	});

	it("成功 JSON 字段不合约 / 超时 / 未启动 / 非契约输出", async () => {
		for (const patch of [{ rows_after: -1 }, { action: "move" }, { entries: 0 }]) {
			const { run } = fakeRun({ code: 0, stdout: `${JSON.stringify({ ...OK, ...patch })}\n`, stderr: "" });
			expect((await capture(editXlsxRows(makeReq(), run))).code).toBe("engine-output-invalid");
		}
		expect((await capture(editXlsxRows(makeReq(), fakeRun({ code: null, timedOut: true, stdout: "", stderr: "" }).run))).code).toBe("timeout");
		expect((await capture(editXlsxRows(makeReq(), fakeRun({ code: null, stdout: "", stderr: "", error: "ENOENT" }).run))).code).toBe("spawn-failed");
		expect((await capture(editXlsxRows(makeReq(), fakeRun({ code: 1, stdout: "", stderr: "Traceback" }).run))).code).toBe("engine-output-invalid");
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

async function sheetXml(path, name = SHEET1) {
	const zip = await JSZip.loadAsync(readFileSync(path));
	return zip.file(name).async("string");
}

async function withFeature(featureXml, { inside = false } = {}) {
	const zip = await JSZip.loadAsync(readFileSync(DATA_TABLE));
	const sheet = await zip.file(SHEET1).async("string");
	const patched = inside
		? sheet.replace("</sheetData>", `${featureXml}</sheetData>`)
		: sheet.replace("</sheetData>", `</sheetData>${featureXml}`);
	zip.file(SHEET1, patched, { createFolders: false });
	return zip.generateAsync({ type: "nodebuffer" });
}

const describeEngine = PYTHON === null ? describe.skip : describe;

describeEngine("真跑引擎（需要 python3 / python / py -3；本机没有解释器时整组跳过）", () => {
	it("删除第 3 行：行数与引用平移、dimension 更新、其余条目逐字节一致", async () => {
		const dir = tempDir();
		const out = join(dir, "deleted.xlsx");
		const before = await inspectZip(DATA_TABLE);
		const result = runEngine([`--in=${DATA_TABLE}`, `--out=${out}`, "--sheet=数据", "--action=delete", "--row=3"]);
		expect(result.status, result.stderr).toBe(0);
		const report = JSON.parse(result.stdout.trim());
		expect(report).toMatchObject({ ok: true, rows_before: 5, rows_after: 4 });

		const xml = await sheetXml(out);
		expect(xml).toContain('<dimension ref="A1:B4"/>');
		expect(xml).not.toContain('r="5"');
		expect(xml).toContain('<row r="3"><c r="A3" t="inlineStr"><is><t>合计</t></is></c>');
		expect(xml).toContain('<row r="4"><c r="A4" t="inlineStr"><is><t>备注</t></is></c>');
		expect(xml).toContain('<c r="B3" s="1"><v>200</v></c>');

		const after = await inspectZip(out);
		const changed = after.filter((entry, index) => entry.sha256 !== before[index].sha256).map((entry) => entry.name);
		expect(changed).toEqual([SHEET1]);
	});

	it("在第 2 行前插入：空行 + 后续引用平移、dimension 更新", async () => {
		const dir = tempDir();
		const out = join(dir, "inserted.xlsx");
		const result = runEngine([`--in=${DATA_TABLE}`, `--out=${out}`, "--sheet=数据", "--action=insert", "--row=2"]);
		expect(result.status, result.stderr).toBe(0);
		expect(JSON.parse(result.stdout.trim())).toMatchObject({ rows_before: 5, rows_after: 6 });

		const xml = await sheetXml(out);
		expect(xml).toContain('<dimension ref="A1:B6"/>');
		expect(xml).toContain('<row r="2"></row>');
		expect(xml).toContain('<row r="3"><c r="A3" t="inlineStr"><is><t>本季度</t></is></c>');
		expect(xml).toContain('<row r="6"><c r="A6" t="inlineStr"><is><t>备注</t></is></c>');
	});

	it("插入到末尾（max+1）允许；超出范围拒绝", () => {
		const dir = tempDir();
		const out = join(dir, "append.xlsx");
		const ok = runEngine([`--in=${DATA_TABLE}`, `--out=${out}`, "--sheet=数据", "--action=insert", "--row=6"]);
		expect(ok.status, ok.stderr).toBe(0);

		const never = join(dir, "never.xlsx");
		const bad = runEngine([`--in=${DATA_TABLE}`, `--out=${never}`, "--sheet=数据", "--action=insert", "--row=9"]);
		expect(bad.status).toBe(1);
		expect(JSON.parse(bad.stderr.trim()).code).toBe("missing-row");
		expectNoOutput(never);
	});

	it("删除不存在的行 → missing-row，且不产出文件", () => {
		const dir = tempDir();
		const out = join(dir, "never.xlsx");
		const result = runEngine([`--in=${DATA_TABLE}`, `--out=${out}`, "--sheet=数据", "--action=delete", "--row=9"]);
		expect(result.status).toBe(1);
		expect(JSON.parse(result.stderr.trim()).code).toBe("missing-row");
		expectNoOutput(out);
	});

	it.each([
		["公式", '<row r="6"><c r="A6"><f>1+1</f><v/></c></row>', { inside: true }],
		["合并单元格", '<mergeCells count="1"><mergeCell ref="A1:B1"/></mergeCells>', {}],
		["条件格式", '<conditionalFormatting sqref="A1"><cfRule type="cellIs" operator="greaterThan" formula="1"/></conditionalFormatting>', {}],
		["数据验证", '<dataValidations count="1"><dataValidation sqref="A1" type="list"/></dataValidations>', {}],
		["自动筛选", '<autoFilter ref="A1:B5"/>', {}],
		["表格对象", '<tableParts count="1"><tablePart r:id="rId1"/></tableParts>', {}],
		["绘图", '<drawing r:id="rId1"/>', {}],
		["超链接", '<hyperlinks><hyperlink ref="A1" location="Sheet2!A1"/></hyperlinks>', {}],
		["冻结窗格", '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft"/>', {}],
		["分页符", '<rowBreaks count="1"><brk id="2" max="16383" man="1"/></rowBreaks>', {}],
	])("复杂特征（%s）→ unsupported-structure，不产出文件", async (label, feature, options) => {
		const dir = tempDir();
		const bad = join(dir, `${label}.xlsx`);
		const out = join(dir, "never.xlsx");
		writeFileSync(bad, await withFeature(feature, options));
		const result = runEngine([`--in=${bad}`, `--out=${out}`, "--sheet=数据", "--action=delete", "--row=2"]);
		expect(result.status).toBe(1);
		const error = JSON.parse(result.stderr.trim());
		expect(error.code).toBe("unsupported-structure");
		expectNoOutput(out);
	});

	it("真实复杂夹具（公式 + 合并）直接拒绝", () => {
		const dir = tempDir();
		const out = join(dir, "never.xlsx");
		const result = runEngine([`--in=${COMPLEX}`, `--out=${out}`, "--sheet=数据", "--action=delete", "--row=2"]);
		expect(result.status).toBe(1);
		expect(JSON.parse(result.stderr.trim()).code).toBe("unsupported-structure");
		expectNoOutput(out);
	});

	it("非法包 / 缺失工作表 → 可读拒绝", () => {
		const dir = tempDir();
		const bad = join(dir, "bad.xlsx");
		writeFileSync(bad, "not a zip");
		const out = join(dir, "never.xlsx");
		const notZip = runEngine([`--in=${bad}`, `--out=${out}`, "--sheet=数据", "--action=delete", "--row=1"]);
		expect(notZip.status).toBe(1);
		expect(JSON.parse(notZip.stderr.trim()).code).toBe("not-xlsx");

		const missing = runEngine([`--in=${DATA_TABLE}`, `--out=${out}`, "--sheet=不存在", "--action=delete", "--row=1"]);
		expect(missing.status).toBe(1);
		expect(JSON.parse(missing.stderr.trim()).code).toBe("missing-sheet");
		expectNoOutput(out);
	});
});
