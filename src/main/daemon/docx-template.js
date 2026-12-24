/**
 * docx 模板渲染引擎的 Node 端封装（#755）。
 *
 * 引擎是 `resources/docx-engine/render_template.py`，契约见脚本头注释：
 * 输入模板 + 任务 JSON（每行一份的值与暂存文件名），在暂存目录产出多份 `.docx`；
 * 其余 zip 条目逐字节保留并做写后自检。这里只做四件事：
 *
 * 1. 校验请求并把任务 JSON 写进暂存目录（`defaultRun` 不接 stdin）；
 * 2. 拼 CLI 参数并调 `run`；
 * 3. 解析「单行 JSON + 退出码 0/1」契约；
 * 4. 把超时、输出截断、进程未启动、非契约输出与引擎错误码映射成可诊断的
 *    `DocxTemplateError`（错误码保留，调用方据此区分「模板问题」与「环境问题」）。
 *
 * 不做的事：不校验工作区路径 / 输出目录 / 唯一命名（那是 `template-runner.js`
 * 的职责），不覆盖已有文件（引擎在目标存在时也会拒绝）。
 */
import { randomBytes } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultRun } from "./doc-extract.js";

const DEFAULT_SCRIPT = "render_template.py";
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;

const ENGINE_FAILURE_HINTS = {
	"bad-input": "请求参数不合法",
	"not-docx": "模板不是有效的 .docx 包",
	"bad-xml": "模板 XML 无法安全解析",
	"missing-part": "模板缺少必要的 XML 部件",
	"unknown-placeholder": "模板里有无法识别或缺少数据的占位符",
	"cross-run": "占位符跨了格式不同的 run，无法安全替换",
	"self-check-failed": "写后自检失败，未产出该文件",
	"io-error": "读写文件失败",
};

class DocxTemplateError extends Error {
	constructor(code, message) {
		super(message);
		this.name = "DocxTemplateError";
		this.code = code;
	}
}

function errorMessage(error) {
	return error instanceof Error ? error.message : String(error);
}

function excerpt(text, max = 400) {
	const trimmed = String(text).trim();
	return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`;
}

function requireNonEmptyString(value, name) {
	if (typeof value !== "string" || value.trim() === "") {
		throw new DocxTemplateError("bad-request", `renderDocxTemplates 缺少必填参数 ${name}（必须是非空字符串）`);
	}
	if (value.includes("\0")) {
		throw new DocxTemplateError("bad-request", `renderDocxTemplates 的参数 ${name} 含 NUL 字符`);
	}
	return value;
}

function optionalPositiveNumber(value, name, fallback) {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		throw new DocxTemplateError("bad-request", `renderDocxTemplates 的参数 ${name} 必须是正数`);
	}
	return value;
}

function validateNames(names) {
	if (!Array.isArray(names) || names.length === 0) {
		throw new DocxTemplateError("bad-request", "renderDocxTemplates 需要非空的 names 列表");
	}
	const seen = new Set();
	return names.map((name, index) => {
		if (typeof name !== "string" || name.trim() === "") {
			throw new DocxTemplateError("bad-request", `第 ${index + 1} 个输出文件名不能为空`);
		}
		if (name.includes("/") || name.includes("\\") || name.includes("\0") || name === "." || name === "..") {
			throw new DocxTemplateError("bad-request", `输出文件名不合法：${JSON.stringify(name)}`);
		}
		if (seen.has(name)) {
			throw new DocxTemplateError("bad-request", `输出文件名重复：${name}`);
		}
		seen.add(name);
		return name;
	});
}

function validateRows(rows, expectedLength) {
	if (!Array.isArray(rows) || rows.length !== expectedLength) {
		throw new DocxTemplateError("bad-request", "rows 数量必须与 names 一致");
	}
	return rows.map((row, position) => {
		if (typeof row !== "object" || row === null || Array.isArray(row)) {
			throw new DocxTemplateError("bad-request", `第 ${position + 1} 行数据必须是对象`);
		}
		const values = row.values;
		if (typeof values !== "object" || values === null || Array.isArray(values)) {
			throw new DocxTemplateError("bad-request", `第 ${position + 1} 行数据缺少 values 对象`);
		}
		const cleanValues = {};
		for (const [key, value] of Object.entries(values)) {
			if (typeof value !== "string") {
				throw new DocxTemplateError("bad-request", `第 ${position + 1} 行字段「${key}」的值必须是字符串`);
			}
			cleanValues[key] = value;
		}
		return { index: Number.isInteger(row.index) ? row.index : position + 1, values: cleanValues };
	});
}

function normalizeRequest(req) {
	if (typeof req !== "object" || req === null) {
		throw new DocxTemplateError("bad-request", "renderDocxTemplates 的请求必须是对象");
	}
	const python = requireNonEmptyString(req.python, "python");
	const engineDir = requireNonEmptyString(req.engineDir, "engineDir");
	const inputPath = requireNonEmptyString(req.inputPath, "inputPath");
	const stageDir = requireNonEmptyString(req.stageDir, "stageDir");
	const names = validateNames(req.names);
	const rows = validateRows(req.rows, names.length);
	return {
		python,
		engineDir,
		inputPath,
		stageDir,
		names,
		rows,
		scriptPath: join(engineDir, DEFAULT_SCRIPT),
		timeoutMs: optionalPositiveNumber(req.timeoutMs, "timeoutMs", DEFAULT_TIMEOUT_MS),
		maxOutputBytes: optionalPositiveNumber(req.maxOutputBytes, "maxOutputBytes", DEFAULT_MAX_OUTPUT_BYTES),
	};
}

function buildArgs(options, jobPath) {
	return [options.scriptPath, "--in", options.inputPath, "--stage", options.stageDir, "--job", jobPath];
}

function contractError(detail) {
	return new DocxTemplateError("contract-error", `docx 模板引擎契约异常：${detail}`);
}

function parseFailure(stderr, exitCode) {
	let parsed;
	try {
		parsed = JSON.parse(String(stderr).trim());
	} catch {
		parsed = undefined;
	}
	if (typeof parsed === "object" && parsed !== null && "error" in parsed) {
		if (parsed.ok === true) {
			return contractError(`引擎以退出码 ${String(exitCode)} 失败却声称 ok:true：${excerpt(stderr)}`);
		}
		const code = typeof parsed.code === "string" && parsed.code !== "" ? parsed.code : "unknown";
		const detail = typeof parsed.error === "string" && parsed.error !== "" ? parsed.error : "引擎未给出原因";
		const hint = ENGINE_FAILURE_HINTS[code];
		return new DocxTemplateError(
			code,
			hint === undefined ? `docx 模板渲染失败（${code}）：${detail}` : `docx 模板渲染失败（${hint}）：${detail}`,
		);
	}
	return contractError(`引擎以退出码 ${String(exitCode)} 失败且 stderr 不是契约 JSON：${excerpt(stderr)}`);
}

function parseSuccess(stdout, expectedCount) {
	let parsed;
	try {
		parsed = JSON.parse(String(stdout).trim());
	} catch {
		throw contractError(`stdout 不是一行 JSON：${excerpt(stdout)}`);
	}
	if (typeof parsed !== "object" || parsed === null || parsed.ok !== true) {
		throw contractError(`引擎声称成功但输出不符合契约：${excerpt(stdout)}`);
	}
	if (parsed.count !== expectedCount) {
		throw contractError(`引擎报告渲染 ${String(parsed.count)} 份，但请求了 ${expectedCount} 份`);
	}
	return {
		count: parsed.count,
		parts: Array.isArray(parsed.parts) ? parsed.parts.filter((item) => typeof item === "string") : [],
	};
}

/**
 * 调引擎把一份 `.docx` 模板按多行数据渲染到暂存目录。
 *
 * @param {object} req `{ python, engineDir, inputPath, stageDir, names, rows, timeoutMs?, maxOutputBytes? }`
 * @param {Function} [run] 与 `doc-extract.js` 的 `defaultRun` 同形态，测试可注入。
 * @returns {Promise<{count:number, parts:string[]}>}
 */
async function renderDocxTemplates(req, run = defaultRun) {
	const options = normalizeRequest(req);
	if (typeof run !== "function") {
		throw new DocxTemplateError("bad-request", "renderDocxTemplates 的 run 参数必须是函数");
	}
	const jobPath = join(options.stageDir, `.render-job-${process.pid}-${randomBytes(4).toString("hex")}.json`);
	try {
		writeFileSync(jobPath, JSON.stringify({ names: options.names, rows: options.rows }), {
			encoding: "utf8",
			flag: "wx",
		});
	} catch (error) {
		throw new DocxTemplateError("io-error", `写入模板渲染任务文件失败：${errorMessage(error)}`);
	}

	let outcome;
	try {
		outcome = await run({
			command: options.python,
			args: buildArgs(options, jobPath),
			cwd: options.engineDir,
			env: { PYTHONPATH: options.engineDir },
			timeoutMs: options.timeoutMs,
			maxOutputBytes: options.maxOutputBytes,
		}).catch((error) => {
			throw new DocxTemplateError(
				"spawn-failed",
				`Python 调用失败：${errorMessage(error)}（${options.python}）。环境可能在就绪检查之后被破坏，请重试。`,
			);
		});
	} finally {
		try {
			rmSync(jobPath, { force: true });
		} catch {
			/* 任务文件在暂存目录里，暂存目录随后会被整体清理 */
		}
	}

	if (typeof outcome !== "object" || outcome === null) {
		throw contractError("run 没有返回 { code, stdout, stderr } 形态的结果");
	}
	if (outcome.timedOut === true) {
		throw new DocxTemplateError(
			"timeout",
			`docx 模板渲染超时（>${options.timeoutMs}ms）。可减少一次生成的行数后重试。`,
		);
	}
	if (outcome.outputTruncated === true) {
		throw new DocxTemplateError("output-too-large", "模板渲染引擎输出超过上限，按引擎行为异常处理。");
	}
	if (outcome.code === null) {
		throw new DocxTemplateError(
			"spawn-failed",
			`Python 未能启动：${outcome.error ?? "未知原因"}（${options.python}）。请在设置中检查内置运行时。`,
		);
	}
	if (typeof outcome.code !== "number") {
		throw contractError(`run 返回的 code 不是数字（收到 ${String(outcome.code)}）`);
	}
	const stdout = typeof outcome.stdout === "string" ? outcome.stdout : "";
	const stderr = typeof outcome.stderr === "string" ? outcome.stderr : "";
	if (outcome.code === 0) return parseSuccess(stdout, options.rows.length);
	throw parseFailure(stderr, outcome.code);
}

export { DocxTemplateError, renderDocxTemplates };
