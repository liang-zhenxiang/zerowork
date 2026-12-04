/**
 * pptx 单页文本替换引擎的 Node 端封装（#559）。
 *
 * 引擎是 `resources/pptx-engine/replace_text.py`（Python 标准库，契约见脚本头注释
 * 与 `docs/adr/ADR-0004-pptx-text-revision.md`）。这里只做三件事：
 *
 * 1. 把请求翻译成 CLI 参数（`--in/--out/--slide/--find/--replace`）；
 * 2. 解析「单行 JSON + 退出码 0/1」契约；
 * 3. 把超时、输出截断、进程未启动、非契约输出与引擎错误码映射成**可诊断**的错误。
 *
 * 不做路径 / 哈希校验与修订模式（那是工具层 #560 的事）。
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultRun } from "./doc-extract.js";

const DEFAULT_PATCH_SCRIPT = "replace_text.py";
const MAX_EDITS = 20;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;

/** 引擎错误码 → 一句人能看懂的归类。原始 `error` 仍然原样附在后面。 */
const ENGINE_FAILURE_HINTS = {
	"bad-input": "请求参数不合法",
	"not-pptx": "目标不是有效的 .pptx 包",
	"missing-slide": "幻灯片不存在",
	"not-found": "在目标幻灯片里找不到要替换的原文",
	"multiple-matches": "原文在目标幻灯片里多处命中，无法确定改哪一处",
	"cross-run": "原文被拆在多个 run 中，且格式不一致或中间有换行，v2 不支持合并",
	"bad-xml": "幻灯片不是合法 XML",
	"io-error": "读写文件失败",
	"self-check-failed": "写后自检失败，原文件未被修改",
};

class PptxPatchError extends Error {
	constructor(code, message) {
		super(message);
		this.name = "PptxPatchError";
		this.code = code;
	}
}

function excerpt(text, max = 400) {
	const trimmed = text.trim();
	return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`;
}

function requireNonEmptyString(value, name) {
	if (typeof value !== "string" || value === "") {
		throw new PptxPatchError("bad-request", `patchPptx 缺少必填参数 ${name}（必须是非空字符串）`);
	}
	if (value.includes("\0")) {
		throw new PptxPatchError("bad-request", `patchPptx 的参数 ${name} 含 NUL 字符`);
	}
	return value;
}

function optionalPositiveNumber(value, name, fallback) {
	if (value === void 0) return fallback;
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		throw new PptxPatchError("bad-request", `patchPptx 的参数 ${name} 必须是正数（收到 ${String(value)}）`);
	}
	return value;
}

function normalizeRequest(req) {
	if (typeof req !== "object" || req === null) {
		throw new PptxPatchError("bad-request", "patchPptx 的请求必须是对象");
	}
	const python = requireNonEmptyString(req.python, "python");
	const engineDir = requireNonEmptyString(req.engineDir, "engineDir");
	const inputPath = requireNonEmptyString(req.inputPath, "inputPath");
	const outputPath = requireNonEmptyString(req.outputPath, "outputPath");
	const normalizeEdit = (item, where) => {
		if (typeof item !== "object" || item === null || Array.isArray(item)) {
			throw new PptxPatchError("bad-request", `${where}必须是对象 { slide, find, replace }`);
		}
		const find = requireNonEmptyString(item.find, `${where}.find`);
		if (typeof item.replace !== "string") {
			throw new PptxPatchError("bad-request", `${where}缺少 replace（必须是字符串，允许为空）`);
		}
		if (item.replace.includes("\0")) throw new PptxPatchError("bad-request", `${where}的 replace 含 NUL 字符`);
		if (!Number.isInteger(item.slide) || item.slide < 1) {
			throw new PptxPatchError("bad-request", `${where}的 slide 必须是 >= 1 的整数（收到 ${String(item.slide)}）`);
		}
		return { slide: item.slide, find, replace: item.replace };
	};

	const hasEdits = req.edits !== void 0;
	const hasSingle = req.slide !== void 0 || req.find !== void 0 || req.replace !== void 0;
	if (hasEdits && hasSingle) {
		throw new PptxPatchError("bad-request", "patchPptx 的 edits 与单条参数（slide/find/replace）不能同时给出");
	}
	if (hasEdits) {
		if (!Array.isArray(req.edits) || req.edits.length === 0) {
			throw new PptxPatchError("bad-request", "patchPptx 的 edits 必须是非空数组（至少一条 { slide, find, replace }）");
		}
		if (req.edits.length > MAX_EDITS) {
			throw new PptxPatchError("bad-request", `patchPptx 一次最多 ${MAX_EDITS} 条替换（收到 ${req.edits.length} 条）`);
		}
		return {
			python,
			engineDir,
			scriptPath: join(engineDir, DEFAULT_PATCH_SCRIPT),
			inputPath,
			outputPath,
			edits: req.edits.map((item, index) => normalizeEdit(item, `edits[${index}]`)),
			timeoutMs: optionalPositiveNumber(req.timeoutMs, "timeoutMs", DEFAULT_TIMEOUT_MS),
			maxOutputBytes: optionalPositiveNumber(req.maxOutputBytes, "maxOutputBytes", DEFAULT_MAX_OUTPUT_BYTES),
		};
	}
	const find = requireNonEmptyString(req.find, "find");
	if (typeof req.replace !== "string") {
		throw new PptxPatchError("bad-request", "patchPptx 缺少必填参数 replace（必须是字符串，允许为空）");
	}
	if (req.replace.includes("\0")) {
		throw new PptxPatchError("bad-request", "patchPptx 的参数 replace 含 NUL 字符");
	}
	if (!Number.isInteger(req.slide) || req.slide < 1) {
		throw new PptxPatchError("bad-request", `patchPptx 的 slide 必须是 >= 1 的整数（收到 ${String(req.slide)}）`);
	}
	return {
		python,
		engineDir,
		scriptPath: join(engineDir, DEFAULT_PATCH_SCRIPT),
		inputPath,
		outputPath,
		slide: req.slide,
		find,
		replace: req.replace,
		timeoutMs: optionalPositiveNumber(req.timeoutMs, "timeoutMs", DEFAULT_TIMEOUT_MS),
		maxOutputBytes: optionalPositiveNumber(req.maxOutputBytes, "maxOutputBytes", DEFAULT_MAX_OUTPUT_BYTES),
	};
}

/** `--find` / `--replace` 用 `=` 形式：原文以 `-` 开头时不会被 argparse 当成选项。 */
function buildPatchArgs(options, editsFile) {
	const args = [options.scriptPath, `--in=${options.inputPath}`, `--out=${options.outputPath}`];
	if (editsFile !== void 0) {
		args.push(`--edits-file=${editsFile}`);
		return args;
	}
	args.push(`--slide=${options.slide}`, `--find=${options.find}`, `--replace=${options.replace}`);
	return args;
}

function contractError(detail) {
	return new PptxPatchError("engine-output-invalid", `引擎输出不符合契约：${detail}`);
}

function parsePatchSuccess(stdout) {
	let parsed;
	try {
		parsed = JSON.parse(stdout.trim());
	} catch {
		throw contractError(`stdout 不是 JSON：${excerpt(stdout)}`);
	}
	if (typeof parsed !== "object" || parsed === null || parsed.ok !== true) {
		throw contractError(`stdout 缺少 ok:true：${excerpt(stdout)}`);
	}
	const {
		edits,
		slides,
		slide,
		part,
		entries,
		changed,
		bytes_before: bytesBefore,
		bytes_after: bytesAfter,
		other_entries_unchanged: otherEntriesUnchanged,
	} = parsed;
	if (!Number.isInteger(edits) || edits < 1 || edits > MAX_EDITS) {
		throw contractError(`edits 字段不是 1–${MAX_EDITS} 的整数（收到 ${String(edits)}）`);
	}
	if (!Array.isArray(slides) || slides.length === 0 || slides.some((value) => !Number.isInteger(value) || value < 1)) {
		throw contractError("slides 字段不是非空的正整数数组");
	}
	if (!Number.isInteger(entries) || entries < 1) throw contractError("entries 字段不是正整数");
	if (changed !== edits) throw contractError(`changed 字段应为 ${edits}（收到 ${String(changed)}）`);
	if (otherEntriesUnchanged !== true) throw contractError("other_entries_unchanged 字段不为 true");
	const result = { edits, slides, entries, changed, otherEntriesUnchanged };
	if (slide !== void 0) {
		if (!Number.isInteger(slide) || slide < 1) throw contractError(`slide 字段不是正整数（收到 ${String(slide)}）`);
		if (typeof part !== "string" || !part.startsWith("ppt/slides/")) {
			throw contractError(`part 字段不是幻灯片部件（收到 ${String(part)}）`);
		}
		if (!Number.isInteger(bytesBefore) || bytesBefore < 0) throw contractError("bytes_before 字段不是非负整数");
		if (!Number.isInteger(bytesAfter) || bytesAfter < 0) throw contractError("bytes_after 字段不是非负整数");
		result.slide = slide;
		result.part = part;
		result.bytesBefore = bytesBefore;
		result.bytesAfter = bytesAfter;
	}
	return result;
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
		const hint = ENGINE_FAILURE_HINTS[code];
		return new PptxPatchError(
			code,
			hint === void 0 ? `pptx 替换失败（${code}）：${detail}` : `pptx 替换失败（${hint}）：${detail}`,
		);
	}
	return contractError(`引擎以退出码 ${String(exitCode)} 失败且 stderr 不是契约 JSON：${excerpt(stderr)}`);
}

/**
 * 替换某一张幻灯片里唯一命中、且完整落在同一个 run 内的文字。
 *
 * @returns {Promise<{slide:number, part:string, entries:number, changed:number, bytesBefore:number, bytesAfter:number, otherEntriesUnchanged:boolean}>}
 */
async function patchPptx(req, run = defaultRun) {
	const options = normalizeRequest(req);
	if (typeof run !== "function") {
		throw new PptxPatchError("bad-request", "patchPptx 的 run 参数必须是函数");
	}
	let editsFile;
	let editsDir;
	if (options.edits !== void 0) {
		editsDir = mkdtempSync(join(tmpdir(), "zerowork-pptx-edits-"));
		editsFile = join(editsDir, "edits.json");
		writeFileSync(editsFile, JSON.stringify(options.edits), "utf8");
	}
	try {
		const outcome = await run({
			command: options.python,
			args: buildPatchArgs(options, editsFile),
			cwd: options.engineDir,
			env: { PYTHONPATH: options.engineDir },
			timeoutMs: options.timeoutMs,
			maxOutputBytes: options.maxOutputBytes,
		}).catch((error) => {
			const detail = error instanceof Error ? error.message : String(error);
			throw new PptxPatchError("spawn-failed", `Python 调用失败：${detail}（${options.python}）`);
		});
		if (typeof outcome !== "object" || outcome === null) {
			throw contractError("run 没有返回 { code, stdout, stderr } 形态的结果");
		}
		if (outcome.timedOut === true) {
			throw new PptxPatchError("timeout", `pptx 替换超时（>${options.timeoutMs}ms）。可重试一次；反复超时请检查文件是否过大或磁盘异常。`);
		}
		if (outcome.outputTruncated === true) {
			throw new PptxPatchError("output-too-large", `引擎输出超过上限（${options.maxOutputBytes} 字节）`);
		}
		if (outcome.code === null) {
			throw new PptxPatchError("spawn-failed", `Python 未能启动：${outcome.error ?? "未知原因"}（${options.python}）`);
		}
		const stdout = typeof outcome.stdout === "string" ? outcome.stdout : "";
		const stderr = typeof outcome.stderr === "string" ? outcome.stderr : "";
		if (outcome.code === 0) return parsePatchSuccess(stdout);
		throw parseFailure(stderr, outcome.code);
	} finally {
		if (editsDir !== void 0) rmSync(editsDir, { recursive: true, force: true });
	}
}

function normalizeInspectRequest(req) {
	if (typeof req !== "object" || req === null) {
		throw new PptxPatchError("bad-request", "inspectPptx 的请求必须是对象");
	}
	if (!Number.isInteger(req.slide) || req.slide < 1) {
		throw new PptxPatchError("bad-request", `inspectPptx 的 slide 必须是 >= 1 的整数（收到 ${String(req.slide)}）`);
	}
	return {
		python: requireNonEmptyString(req.python, "python"),
		engineDir: requireNonEmptyString(req.engineDir, "engineDir"),
		inputPath: requireNonEmptyString(req.inputPath, "inputPath"),
		slide: req.slide,
		find: requireNonEmptyString(req.find, "find"),
		timeoutMs: optionalPositiveNumber(req.timeoutMs, "timeoutMs", DEFAULT_TIMEOUT_MS),
		maxOutputBytes: optionalPositiveNumber(req.maxOutputBytes, "maxOutputBytes", DEFAULT_MAX_OUTPUT_BYTES),
	};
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
	const { slide, part, context } = parsed;
	if (!Number.isInteger(slide) || slide < 1) throw contractError("slide 字段不是正整数");
	if (typeof part !== "string" || !part.startsWith("ppt/slides/")) throw contractError("part 字段不是幻灯片部件");
	if (typeof context !== "object" || context === null) throw contractError("context 字段缺失");
	const { title, paragraph, text, offset, length } = context;
	if (typeof title !== "string") throw contractError("context.title 不是字符串");
	if (!Number.isInteger(paragraph) || paragraph < 0) throw contractError("context.paragraph 不是非负整数");
	if (typeof text !== "string") throw contractError("context.text 不是字符串");
	if (!Number.isInteger(offset) || offset < 0) throw contractError("context.offset 不是非负整数");
	if (!Number.isInteger(length) || length <= 0) throw contractError("context.length 不是正整数");
	return { slide, part, title, paragraph, text, offset, length };
}

/** 只读定位：页标题与命中段落上下文；不写任何文件。 */
async function inspectPptx(req, run = defaultRun) {
	const options = normalizeInspectRequest(req);
	if (typeof run !== "function") {
		throw new PptxPatchError("bad-request", "inspectPptx 的 run 参数必须是函数");
	}
	const outcome = await run({
		command: options.python,
		args: [
			join(options.engineDir, DEFAULT_PATCH_SCRIPT),
			`--in=${options.inputPath}`,
			`--slide=${options.slide}`,
			`--find=${options.find}`,
			"--inspect",
		],
		cwd: options.engineDir,
		env: { PYTHONPATH: options.engineDir },
		timeoutMs: options.timeoutMs,
		maxOutputBytes: options.maxOutputBytes,
	}).catch((error) => {
		const detail = error instanceof Error ? error.message : String(error);
		throw new PptxPatchError("spawn-failed", `Python 调用失败：${detail}（${options.python}）`);
	});
	if (typeof outcome !== "object" || outcome === null) {
		throw contractError("run 没有返回 { code, stdout, stderr } 形态的结果");
	}
	if (outcome.timedOut === true) {
		throw new PptxPatchError("timeout", `pptx 上下文读取超时（>${options.timeoutMs}ms）`);
	}
	if (outcome.outputTruncated === true) {
		throw new PptxPatchError("output-too-large", `引擎输出超过上限（${options.maxOutputBytes} 字节）`);
	}
	if (outcome.code === null) {
		throw new PptxPatchError("spawn-failed", `Python 未能启动：${outcome.error ?? "未知原因"}（${options.python}）`);
	}
	const stdout = typeof outcome.stdout === "string" ? outcome.stdout : "";
	const stderr = typeof outcome.stderr === "string" ? outcome.stderr : "";
	if (outcome.code === 0) return parseInspectSuccess(stdout);
	throw parseFailure(stderr, outcome.code);
}

export {
	DEFAULT_MAX_OUTPUT_BYTES,
	DEFAULT_PATCH_SCRIPT,
	DEFAULT_TIMEOUT_MS,
	ENGINE_FAILURE_HINTS,
	MAX_EDITS,
	PptxPatchError,
	normalizeInspectRequest,
	normalizeRequest,
	parseInspectSuccess,
	parsePatchSuccess,
	patchPptx,
	inspectPptx,
};
