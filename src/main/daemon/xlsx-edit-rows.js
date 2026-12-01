/**
 * xlsx 插入/删除行的 Node 端封装（#540）。
 *
 * 引擎是 `resources/xlsx-engine/edit_rows.py`（Python 标准库）。这里只做请求翻译、
 * 契约解析与错误映射 —— 与 xlsx-set-cell.js 同一形态。
 *
 * `unsupported-structure` 是**产品语义上的拒绝**（结构复杂的表请在 Excel 里处理），
 * 不是「重试一下就好」的故障；错误信息里会带具体是公式 / 合并 / 图表等哪一类。
 */
import { join } from "node:path";
import { defaultRun } from "./doc-extract.js";

const DEFAULT_EDIT_ROWS_SCRIPT = "edit_rows.py";
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;

/** 引擎错误码 → 一句人能看懂的归类。原始 `error` 仍然原样附在后面。 */
const ROW_EDIT_HINTS = {
	"bad-input": "请求参数不合法",
	"not-xlsx": "目标不是有效的 .xlsx 包",
	"missing-sheet": "工作表不存在",
	"missing-row": "行不存在或插入位置不合法",
	"unsupported-structure": "表的结构不受支持",
	"bad-xml": "工作表不是合法 XML",
	"io-error": "读写文件失败",
	"self-check-failed": "写后自检失败，原文件未被修改",
};

class XlsxRowsError extends Error {
	constructor(code, message) {
		super(message);
		this.name = "XlsxRowsError";
		this.code = code;
	}
}

function excerpt(text, max = 400) {
	const trimmed = text.trim();
	return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`;
}

function requireNonEmptyString(value, name) {
	if (typeof value !== "string" || value === "") {
		throw new XlsxRowsError("bad-request", `xlsx 行操作缺少必填参数 ${name}（必须是非空字符串）`);
	}
	if (value.includes("\0")) {
		throw new XlsxRowsError("bad-request", `xlsx 行操作的参数 ${name} 含 NUL 字符`);
	}
	return value;
}

function optionalPositiveNumber(value, name, fallback) {
	if (value === void 0) return fallback;
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		throw new XlsxRowsError("bad-request", `xlsx 行操作的参数 ${name} 必须是正数（收到 ${String(value)}）`);
	}
	return value;
}

function normalizeRequest(req) {
	if (typeof req !== "object" || req === null) {
		throw new XlsxRowsError("bad-request", "xlsx 行操作的请求必须是对象");
	}
	const python = requireNonEmptyString(req.python, "python");
	const engineDir = requireNonEmptyString(req.engineDir, "engineDir");
	const inputPath = requireNonEmptyString(req.inputPath, "inputPath");
	const outputPath = requireNonEmptyString(req.outputPath, "outputPath");
	const sheet = requireNonEmptyString(req.sheet, "sheet");
	if (req.action !== "insert" && req.action !== "delete") {
		throw new XlsxRowsError("bad-request", `xlsx 行操作的 action 只能是 insert 或 delete（收到 ${String(req.action)}）`);
	}
	if (!Number.isInteger(req.row) || req.row < 1) {
		throw new XlsxRowsError("bad-request", `xlsx 行操作的 row 必须是 >= 1 的整数（收到 ${String(req.row)}）`);
	}
	return {
		python,
		engineDir,
		scriptPath: join(engineDir, DEFAULT_EDIT_ROWS_SCRIPT),
		inputPath,
		outputPath,
		sheet,
		action: req.action,
		row: req.row,
		timeoutMs: optionalPositiveNumber(req.timeoutMs, "timeoutMs", DEFAULT_TIMEOUT_MS),
		maxOutputBytes: optionalPositiveNumber(req.maxOutputBytes, "maxOutputBytes", DEFAULT_MAX_OUTPUT_BYTES),
	};
}

function contractError(detail) {
	return new XlsxRowsError("engine-output-invalid", `引擎输出不符合契约：${detail}`);
}

function parseSuccess(stdout) {
	let parsed;
	try {
		parsed = JSON.parse(stdout.trim());
	} catch {
		throw contractError(`stdout 不是 JSON：${excerpt(stdout)}`);
	}
	if (typeof parsed !== "object" || parsed === null || parsed.ok !== true) {
		throw contractError(`stdout 缺少 ok:true：${excerpt(stdout)}`);
	}
	const { sheet, action, row, rows_before: rowsBefore, rows_after: rowsAfter, entries } = parsed;
	if (typeof sheet !== "string" || sheet === "") throw contractError("sheet 字段缺失或不是非空字符串");
	if (action !== "insert" && action !== "delete") throw contractError(`action 字段不合约（收到 ${String(action)}）`);
	if (!Number.isInteger(row) || row < 1) throw contractError(`row 字段不是正整数（收到 ${String(row)}）`);
	if (!Number.isInteger(rowsBefore) || rowsBefore < 0) throw contractError("rows_before 字段不是非负整数");
	if (!Number.isInteger(rowsAfter) || rowsAfter < 0) throw contractError("rows_after 字段不是非负整数");
	if (!Number.isInteger(entries) || entries < 1) throw contractError("entries 字段不是正整数");
	return { sheet, action, row, rowsBefore, rowsAfter, entries };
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
		const hint = ROW_EDIT_HINTS[code];
		return new XlsxRowsError(
			code,
			hint === void 0 ? `xlsx 行操作失败（${code}）：${detail}` : `xlsx 行操作失败（${hint}）：${detail}`,
		);
	}
	return contractError(`引擎以退出码 ${String(exitCode)} 失败且 stderr 不是契约 JSON：${excerpt(stderr)}`);
}

/**
 * 插入 / 删除一整行（受控 v1：结构复杂的表会被引擎拒绝）。
 *
 * @returns {Promise<{sheet:string, action:string, row:number, rowsBefore:number, rowsAfter:number, entries:number}>}
 */
async function editXlsxRows(req, run = defaultRun) {
	const options = normalizeRequest(req);
	if (typeof run !== "function") {
		throw new XlsxRowsError("bad-request", "xlsx 行操作的 run 参数必须是函数");
	}
	const outcome = await run({
		command: options.python,
		args: [
			options.scriptPath,
			`--in=${options.inputPath}`,
			`--out=${options.outputPath}`,
			`--sheet=${options.sheet}`,
			`--action=${options.action}`,
			`--row=${options.row}`,
		],
		cwd: options.engineDir,
		env: { PYTHONPATH: options.engineDir },
		timeoutMs: options.timeoutMs,
		maxOutputBytes: options.maxOutputBytes,
	}).catch((error) => {
		const detail = error instanceof Error ? error.message : String(error);
		throw new XlsxRowsError("spawn-failed", `Python 调用失败：${detail}（${options.python}）`);
	});
	if (typeof outcome !== "object" || outcome === null) {
		throw contractError("run 没有返回 { code, stdout, stderr } 形态的结果");
	}
	if (outcome.timedOut === true) {
		throw new XlsxRowsError("timeout", `xlsx 行操作超时（>${options.timeoutMs}ms）。可重试一次；反复超时请检查文件是否过大或磁盘异常。`);
	}
	if (outcome.outputTruncated === true) {
		throw new XlsxRowsError("output-too-large", `引擎输出超过上限（${options.maxOutputBytes} 字节）`);
	}
	if (outcome.code === null) {
		throw new XlsxRowsError("spawn-failed", `Python 未能启动：${outcome.error ?? "未知原因"}（${options.python}）`);
	}
	const stdout = typeof outcome.stdout === "string" ? outcome.stdout : "";
	const stderr = typeof outcome.stderr === "string" ? outcome.stderr : "";
	if (outcome.code === 0) return parseSuccess(stdout);
	throw parseFailure(stderr, outcome.code);
}

export {
	DEFAULT_EDIT_ROWS_SCRIPT,
	DEFAULT_MAX_OUTPUT_BYTES,
	DEFAULT_TIMEOUT_MS,
	ROW_EDIT_HINTS,
	XlsxRowsError,
	editXlsxRows,
	normalizeRequest,
	parseSuccess,
};
