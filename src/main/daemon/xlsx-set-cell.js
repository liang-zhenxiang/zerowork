/**
 * xlsx 单元格写入引擎的 Node 端封装（#514）。
 *
 * 引擎是 `resources/xlsx-engine/set_cell.py`（Python 标准库，契约见脚本头注释）。
 * 这里只做三件事：把请求翻译成 CLI 参数、解析「单行 JSON + 退出码 0/1」契约、
 * 把超时 / 截断 / 进程未启动 / 非契约输出与引擎错误码映射成**可诊断**的错误。
 *
 * 不做路径 / 工作区校验（那是工具层的事），不解析 xlsx（全部交给引擎）。
 *
 * 与 docx 的错误分类一致：`formula-cell` / `merged-cell` / `missing-sheet` /
 * `missing-cell` 是**产品语义上的拒绝**（让用户先在 Excel 里处理），
 * 不是「重试一下就好」的故障。
 */
import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultRun } from "./doc-extract.js";

/** 引擎脚本名（相对 `engineDir`）。 */
const DEFAULT_SET_CELL_SCRIPT = "set_cell.py";

/** 单次写入是纯内存操作，30s 足够；超时说明环境异常。 */
const DEFAULT_TIMEOUT_MS = 30_000;

/** 成功输出只有一行 JSON，64 KiB 已远超正常体积。 */
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;

/** 引擎错误码 → 一句人能看懂的归类。原始 `error` 仍然原样附在后面。 */
const XLSX_FAILURE_HINTS = {
	"bad-input": "请求参数不合法",
	"not-xlsx": "目标不是有效的 .xlsx 包",
	"missing-sheet": "工作表不存在",
	"missing-cell": "单元格不存在",
	"formula-cell": "目标是公式单元格",
	"merged-cell": "目标在合并区域内且不是锚点",
	"bad-xml": "工作表不是合法 XML",
	"io-error": "读写文件失败",
	"self-check-failed": "写后自检失败，原文件未被修改",
};

class XlsxCellError extends Error {
	constructor(code, message) {
		super(message);
		this.name = "XlsxCellError";
		this.code = code;
	}
}

function excerpt(text, max = 400) {
	const trimmed = text.trim();
	return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`;
}

function requireNonEmptyString(value, name) {
	if (typeof value !== "string" || value === "") {
		throw new XlsxCellError("bad-request", `xlsx 引擎缺少必填参数 ${name}（必须是非空字符串）`);
	}
	if (value.includes("\0")) {
		throw new XlsxCellError("bad-request", `xlsx 引擎的参数 ${name} 含 NUL 字符`);
	}
	return value;
}

function optionalPositiveNumber(value, name, fallback) {
	if (value === void 0) return fallback;
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		throw new XlsxCellError("bad-request", `xlsx 引擎的参数 ${name} 必须是正数（收到 ${String(value)}）`);
	}
	return value;
}

function normalizeCommon(req) {
	if (typeof req !== "object" || req === null) {
		throw new XlsxCellError("bad-request", "xlsx 引擎的请求必须是对象");
	}
	const python = requireNonEmptyString(req.python, "python");
	const engineDir = requireNonEmptyString(req.engineDir, "engineDir");
	const inputPath = requireNonEmptyString(req.inputPath, "inputPath");
	const sheet = requireNonEmptyString(req.sheet, "sheet");
	const cell = requireNonEmptyString(req.cell, "cell");
	return {
		python,
		engineDir,
		scriptPath: join(engineDir, DEFAULT_SET_CELL_SCRIPT),
		inputPath,
		sheet,
		cell,
		timeoutMs: optionalPositiveNumber(req.timeoutMs, "timeoutMs", DEFAULT_TIMEOUT_MS),
		maxOutputBytes: optionalPositiveNumber(req.maxOutputBytes, "maxOutputBytes", DEFAULT_MAX_OUTPUT_BYTES),
	};
}

function normalizeWriteRequest(req) {
	const common = normalizeCommon(req);
	const outputPath = requireNonEmptyString(req.outputPath, "outputPath");
	if (typeof req.value !== "string") {
		throw new XlsxCellError("bad-request", "xlsx 写入缺少必填参数 value（必须是字符串）");
	}
	const type = req.type === void 0 ? "string" : req.type;
	if (type !== "string" && type !== "number") {
		throw new XlsxCellError("bad-request", `xlsx 写入的 type 只能是 string 或 number（收到 ${String(type)}）`);
	}
	return { ...common, outputPath, value: req.value, type };
}

function contractError(detail) {
	return new XlsxCellError("engine-output-invalid", `引擎输出不符合契约：${detail}`);
}

function parseInspectSuccess(stdout) {
	let parsed;
	try {
		parsed = JSON.parse(stdout.trim());
	} catch {
		throw contractError(`stdout 不是 JSON：${excerpt(stdout)}`);
	}
	if (typeof parsed !== "object" || parsed === null || parsed.ok !== true) {
		throw contractError(`stdout 缺少 ok:true：${excerpt(stdout)}`);
	}
	const { sheet, cell, kind, old, merged } = parsed;
	if (typeof sheet !== "string" || sheet === "" || typeof cell !== "string" || cell === "") {
		throw contractError("sheet / cell 字段缺失或不是非空字符串");
	}
	if (!["string", "number", "boolean", "formula", "empty"].includes(kind)) {
		throw contractError(`kind 字段不合约（收到 ${String(kind)}）`);
	}
	if (typeof old !== "string") throw contractError("old 字段不是字符串");
	if (merged !== null && typeof merged !== "string") throw contractError("merged 既不是字符串也不是 null");
	return { sheet, cell, kind, old, merged };
}

function parseWriteSuccess(stdout) {
	let parsed;
	try {
		parsed = JSON.parse(stdout.trim());
	} catch {
		throw contractError(`stdout 不是 JSON：${excerpt(stdout)}`);
	}
	if (typeof parsed !== "object" || parsed === null || parsed.ok !== true) {
		throw contractError(`stdout 缺少 ok:true：${excerpt(stdout)}`);
	}
	const { sheet, cell, kind, old, value, entries } = parsed;
	if (typeof sheet !== "string" || sheet === "" || typeof cell !== "string" || cell === "") {
		throw contractError("sheet / cell 字段缺失或不是非空字符串");
	}
	if (kind !== "string" && kind !== "number") throw contractError(`kind 字段不合约（收到 ${String(kind)}）`);
	if (typeof old !== "string" || typeof value !== "string") throw contractError("old / value 字段不是字符串");
	if (!Number.isInteger(entries) || entries < 1) throw contractError(`entries 不是正整数（收到 ${String(entries)}）`);
	return { sheet, cell, kind, old, value, entries };
}

function parseFailure(stderr, exitCode) {
	let parsed;
	try {
		parsed = JSON.parse(stderr.trim());
	} catch {
		parsed = void 0;
	}
	if (typeof parsed === "object" && parsed !== null && "error" in parsed) {
		if (parsed.ok === true) {
			return contractError(`引擎以退出码 ${String(exitCode)} 失败却声称 ok:true：${excerpt(stderr)}`);
		}
		const code = typeof parsed.code === "string" && parsed.code !== "" ? parsed.code : "unknown";
		const detail = typeof parsed.error === "string" && parsed.error !== "" ? parsed.error : "引擎未给出原因";
		const hint = XLSX_FAILURE_HINTS[code];
		return new XlsxCellError(
			code,
			hint === void 0 ? `xlsx 单元格写入失败（${code}）：${detail}` : `xlsx 单元格写入失败（${hint}）：${detail}`,
		);
	}
	return contractError(`引擎以退出码 ${String(exitCode)} 失败且 stderr 不是契约 JSON：${excerpt(stderr)}`);
}

async function runEngine(command, options, run) {
	if (typeof run !== "function") {
		throw new XlsxCellError("bad-request", "xlsx 引擎的 run 参数必须是函数");
	}
	const outcome = await run({
		command,
		args: options.args,
		cwd: options.engineDir,
		env: { PYTHONPATH: options.engineDir },
		timeoutMs: options.timeoutMs,
		maxOutputBytes: options.maxOutputBytes,
	}).catch((error) => {
		const detail = error instanceof Error ? error.message : String(error);
		throw new XlsxCellError("spawn-failed", `Python 调用失败：${detail}（${command}）`);
	});
	if (typeof outcome !== "object" || outcome === null) {
		throw contractError("run 没有返回 { code, stdout, stderr } 形态的结果");
	}
	if (outcome.timedOut === true) {
		throw new XlsxCellError("timeout", `xlsx 写入超时（>${options.timeoutMs}ms）。可重试一次；反复超时请检查文件是否过大或磁盘异常。`);
	}
	if (outcome.outputTruncated === true) {
		throw new XlsxCellError("output-too-large", `引擎输出超过上限（${options.maxOutputBytes} 字节）`);
	}
	if (outcome.code === null) {
		throw new XlsxCellError("spawn-failed", `Python 未能启动：${outcome.error ?? "未知原因"}（${command}）`);
	}
	const stdout = typeof outcome.stdout === "string" ? outcome.stdout : "";
	const stderr = typeof outcome.stderr === "string" ? outcome.stderr : "";
	if (outcome.code === 0) return stdout;
	throw parseFailure(stderr, outcome.code);
}

/**
 * 只读一个单元格的旧值（不写文件）。
 * @returns {Promise<{sheet:string, cell:string, kind:string, old:string, merged:string|null}>}
 */
/** 批量请求：只需要 python / engineDir / inputPath / outputPath / cells。 */
function normalizeCellsRequest(req) {
	if (typeof req !== "object" || req === null) {
		throw new XlsxCellError("bad-request", "xlsx 批量写入的请求必须是对象");
	}
	const python = requireNonEmptyString(req.python, "python");
	const engineDir = requireNonEmptyString(req.engineDir, "engineDir");
	const inputPath = requireNonEmptyString(req.inputPath, "inputPath");
	const outputPath = requireNonEmptyString(req.outputPath, "outputPath");
	if (!Array.isArray(req.cells) || req.cells.length === 0) {
		throw new XlsxCellError("bad-request", "xlsx 批量写入的 cells 必须是非空数组");
	}
	if (req.cells.length > 100) {
		throw new XlsxCellError("bad-request", `xlsx 批量写入一次最多 100 个单元格（收到 ${req.cells.length} 个）`);
	}
	const cells = req.cells.map((item, index) => {
		if (typeof item !== "object" || item === null || Array.isArray(item)) {
			throw new XlsxCellError("bad-request", `xlsx 批量写入的第 ${index + 1} 条不是对象`);
		}
		const sheet = requireNonEmptyString(item.sheet, `cells[${index}].sheet`);
		const cell = requireNonEmptyString(item.cell, `cells[${index}].cell`);
		if (typeof item.value !== "string" && typeof item.value !== "number") {
			throw new XlsxCellError("bad-request", `xlsx 批量写入的第 ${index + 1} 条缺少 value（字符串或数字）`);
		}
		const type = item.type === void 0 ? (typeof item.value === "number" ? "number" : "string") : item.type;
		if (type !== "string" && type !== "number") {
			throw new XlsxCellError("bad-request", `xlsx 批量写入的第 ${index + 1} 条 type 只能是 string 或 number`);
		}
		return { sheet, cell, value: item.value, type };
	});
	return {
		python,
		engineDir,
		scriptPath: join(engineDir, DEFAULT_SET_CELL_SCRIPT),
		inputPath,
		outputPath,
		cells,
		timeoutMs: optionalPositiveNumber(req.timeoutMs, "timeoutMs", DEFAULT_TIMEOUT_MS),
		maxOutputBytes: optionalPositiveNumber(req.maxOutputBytes, "maxOutputBytes", DEFAULT_MAX_OUTPUT_BYTES),
	};
}

function parseCellsSuccess(stdout) {
	let parsed;
	try {
		parsed = JSON.parse(stdout.trim());
	} catch {
		throw contractError(`stdout 不是 JSON：${excerpt(stdout)}`);
	}
	if (typeof parsed !== "object" || parsed === null || parsed.ok !== true) {
		throw contractError(`stdout 缺少 ok:true：${excerpt(stdout)}`);
	}
	const { count, cells, entries } = parsed;
	if (!Number.isInteger(count) || count < 1) throw contractError(`count 不是正整数（收到 ${String(count)}）`);
	if (!Array.isArray(cells) || cells.length !== count) throw contractError("cells 数组与 count 不一致");
	if (!Number.isInteger(entries) || entries < 1) throw contractError(`entries 不是正整数（收到 ${String(entries)}）`);
	const normalized = cells.map((item) => {
		if (typeof item !== "object" || item === null) throw contractError("cells 里有非对象条目");
		const { sheet, cell, kind, old, value } = item;
		if (typeof sheet !== "string" || sheet === "" || typeof cell !== "string" || cell === "") {
			throw contractError("cells 条目缺少 sheet / cell");
		}
		if (kind !== "string" && kind !== "number") throw contractError(`cells 条目的 kind 不合约（收到 ${String(kind)}）`);
		if (typeof old !== "string" || typeof value !== "string") throw contractError("cells 条目的 old / value 不是字符串");
		return { sheet, cell, kind, old, value };
	});
	return { count, entries, cells: normalized };
}

/**
 * 一次写入多个单元格（#530）：全部先校验、全部通过才写（全有或全无）。
 *
 * 条目通过临时 JSON 文件交给引擎 —— 100 条的 JSON 直接放命令行参数在 Windows
 * 上有长度限制，文件更稳；无论成败都清理临时文件。
 */
async function setXlsxCells(req, run = defaultRun) {
	const options = normalizeCellsRequest(req);
	const file = join(tmpdir(), `zerowork-xlsx-cells-${randomUUID()}.json`);
	try {
		writeFileSync(file, JSON.stringify(options.cells, null, 2), "utf8");
		const stdout = await runEngine(
			options.python,
			{
				engineDir: options.engineDir,
				timeoutMs: options.timeoutMs,
				maxOutputBytes: options.maxOutputBytes,
				args: [
					options.scriptPath,
					`--in=${options.inputPath}`,
					`--out=${options.outputPath}`,
					`--cells-file=${file}`,
				],
			},
			run,
		);
		return parseCellsSuccess(stdout);
	} finally {
		rmSync(file, { force: true });
	}
}

async function inspectXlsxCell(req, run = defaultRun) {
	const options = normalizeCommon(req);
	const stdout = await runEngine(
		options.python,
		{
			engineDir: options.engineDir,
			timeoutMs: options.timeoutMs,
			maxOutputBytes: options.maxOutputBytes,
			args: [options.scriptPath, "--inspect", `--in=${options.inputPath}`, `--sheet=${options.sheet}`, `--cell=${options.cell}`],
		},
		run,
	);
	return parseInspectSuccess(stdout);
}

/**
 * 写入一个单元格。
 * @returns {Promise<{sheet:string, cell:string, kind:string, old:string, value:string, entries:number}>}
 */
async function setXlsxCell(req, run = defaultRun) {
	const options = normalizeWriteRequest(req);
	const stdout = await runEngine(
		options.python,
		{
			engineDir: options.engineDir,
			timeoutMs: options.timeoutMs,
			maxOutputBytes: options.maxOutputBytes,
			args: [
				options.scriptPath,
				`--in=${options.inputPath}`,
				`--out=${options.outputPath}`,
				`--sheet=${options.sheet}`,
				`--cell=${options.cell}`,
				`--value=${options.value}`,
				`--type=${options.type}`,
			],
		},
		run,
	);
	return parseWriteSuccess(stdout);
}

export {
	DEFAULT_MAX_OUTPUT_BYTES,
	DEFAULT_SET_CELL_SCRIPT,
	DEFAULT_TIMEOUT_MS,
	XLSX_FAILURE_HINTS,
	XlsxCellError,
	inspectXlsxCell,
	normalizeWriteRequest,
	parseCellsSuccess,
	parseInspectSuccess,
	parseWriteSuccess,
	setXlsxCell,
	setXlsxCells,
};
