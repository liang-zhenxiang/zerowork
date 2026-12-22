/**
 * 批量文档工作台的纯逻辑层（#735）：选择校验、提示词、结果规范化、差异预览、
 * 过期判据、产物命名与汇总报告。
 *
 * ## 为什么单独一个模块
 *
 * 这一层决定「哪些文件能进批量」「模型该收到什么」「模型输出怎么收」以及
 * 「怎样才算过期」。把它写成不 import Electron 的模块，vitest 才能直接钉住
 * 跨平台路径判定、符号链接、截断说明、代码围栏剥离、重名编号等边界，
 * 而不必真的启动应用或调真实模型。
 *
 * ## 失败用返回值表达
 *
 * 统一 `{ ok:false, reason, message }`。reason 是闭集（`BATCH_REASONS`），
 * 界面据此选状态文案，不靠解析 message。中文 message 带上文件名与下一步，
 * 避免只给一句「操作失败」。
 *
 * ## 安全口径与对照台 / 修订模式一致
 *
 * 文件必须落在工作区内、路径上任何一段都不能是符号链接、必须是普通文件、
 * 不超过 2 MiB 且非空。`resolveBatchFiles` 不做任何「跳过坏文件继续」的降级：
 * 任一份不合规就整体失败并指出是哪一份 —— 用户以为选了 10 份却静默只跑了 8 份，
 * 比直接报错更危险。
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DEFAULT_LIMITS, diffTexts } from "./doc-compare.js";

/** 两种运行模式：改写原文档 / 生成审阅报告。 */
const BATCH_MODES = Object.freeze(["rewrite", "report"]);

/** 允许进入批量的扩展名（小写）。 */
const BATCH_EXTENSIONS = Object.freeze([".docx", ".md", ".markdown", ".txt"]);

const BATCH_MIN_FILES = 2;

const BATCH_MAX_FILES = 30;

/** 单文件大小上限：与对照台 `maxTextBytes` 同口径（2 MiB）。 */
const BATCH_MAX_FILE_BYTES = DEFAULT_LIMITS.maxTextBytes;

/** 失败 reason 闭集。界面只认这些值，新增必须同步界面与文档。 */
const BATCH_REASONS = Object.freeze([
	"invalid-mode",
	"invalid-selection",
	"too-few",
	"too-many",
	"duplicate",
	"unsupported-ext",
	"outside-workspace",
	"symlink",
	"missing",
	"too-large",
	"empty-instruction",
	"empty-file",
	"empty-output",
	"invalid-output",
	"stale",
	"read-failed",
]);

const DOCX_EXTENSION = ".docx";

const REPORT_PREFIX = "批量审阅";

const REPORT_EXTENSION = ".md";

/** 状态文案：报告与界面同一套说法，避免一处「完成」一处「done」。 */
const STATUS_LABELS = Object.freeze({
	done: "完成",
	failed: "失败",
	accepted: "已接受",
	rejected: "已拒绝",
	stale: "已过期",
	pending: "等待中",
	queued: "等待中",
	running: "生成中",
	generating: "生成中",
	cancelled: "已取消",
	skipped: "已跳过",
});

const TRUNCATED_TEXTS = Object.freeze({
	"text-limit": "原文过长，仅提供了前部分内容。",
	"paragraph-limit": "原文段落过多，仅提供了前部分内容。",
	"page-limit": "原文页数过多，仅提供了前部分内容。",
});

function fail(reason, message) {
	return { ok: false, reason, message };
}

function errorMessage(error) {
	return error instanceof Error ? error.message : String(error);
}

function pad2(value) {
	return String(value).padStart(2, "0");
}

/** `now` 可以是函数、Date、毫秒时间戳或缺失（取当前时间）。 */
function resolveNow(value) {
	if (typeof value === "function") return resolveNow(value());
	if (value instanceof Date) return value.getTime();
	if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
	return Date.now();
}

/** 本地时间戳（文件名用）：`YYYYMMDD-HHmm`。 */
function formatFileStamp(ms) {
	const date = new Date(ms);
	return (
		`${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}` +
		`-${pad2(date.getHours())}${pad2(date.getMinutes())}`
	);
}

/** 本地时间（报告正文用）：`YYYY-MM-DD HH:mm`。 */
function formatReadableTime(ms) {
	const date = new Date(ms);
	return (
		`${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ` +
		`${pad2(date.getHours())}:${pad2(date.getMinutes())}`
	);
}

function caseFold(path) {
	return process.platform === "win32" ? path.toLowerCase() : path;
}

function isInside(root, target) {
	if (target === root) return true;
	const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
	return target.startsWith(prefix);
}

/**
 * 把用户给的相对路径折成平台无关的 `/` 形式。
 *
 * 绝对路径（含 Windows 盘符与 UNC）、NUL、`..` 片段一律拒绝 —— 越界的
 * 判定不依赖后续文件系统解析，纯函数层先把明显不合法的输入挡掉。
 */
function normalizeRelativePath(raw) {
	if (typeof raw !== "string" || raw.trim() === "") {
		return fail("invalid-selection", "文档路径不能为空");
	}
	const value = raw.trim();
	if (value.includes("\0")) {
		return fail("invalid-selection", `文档路径包含非法字符（NUL）：${JSON.stringify(value)}`);
	}
	if (isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\/.test(value)) {
		return fail("outside-workspace", `文档路径必须是工作区内的相对路径：${value}`);
	}
	const segments = value.split(/[\\/]+/).filter((part) => part !== "" && part !== ".");
	if (segments.some((part) => part === "..")) {
		return fail("outside-workspace", `文档路径不能包含 .. 越界片段：${value}`);
	}
	if (segments.length === 0) {
		return fail("invalid-selection", `文档路径不合法：${value}`);
	}
	return { ok: true, path: segments.join("/") };
}

/**
 * 校验并规范化一次批量请求（纯函数，不碰文件系统）。
 *
 * 顺序固定：工作区 → 模式 → 数量 → 逐条路径（越界 / 扩展名 / 重复）→ 指令。
 * 重复路径按规范化后的值判定（`a.md` 与 `./a.md` 视为同一份）。
 */
function normalizeBatchRequest(options = {}) {
	const source = typeof options === "object" && options !== null ? options : {};
	const { workspaceDir, paths, mode, instruction } = source;
	if (typeof workspaceDir !== "string" || workspaceDir.trim() === "") {
		return fail("invalid-selection", "缺少工作区目录，无法校验待处理文档");
	}
	if (typeof mode !== "string" || !BATCH_MODES.includes(mode)) {
		const shown = typeof mode === "string" && mode !== "" ? mode : "（未提供）";
		return fail("invalid-mode", `运行模式不支持：${shown}。可选：${BATCH_MODES.join(" / ")}`);
	}
	if (!Array.isArray(paths)) {
		return fail("invalid-selection", "待处理文档列表格式不正确（应为路径数组）");
	}
	if (paths.length < BATCH_MIN_FILES) {
		return fail("too-few", `至少选择 ${BATCH_MIN_FILES} 份文档（当前 ${paths.length} 份）`);
	}
	if (paths.length > BATCH_MAX_FILES) {
		return fail("too-many", `最多选择 ${BATCH_MAX_FILES} 份文档（当前 ${paths.length} 份）`);
	}
	const normalized = [];
	const seen = new Set();
	for (const raw of paths) {
		const checked = normalizeRelativePath(raw);
		if (!checked.ok) return checked;
		const relPath = checked.path;
		if (seen.has(relPath)) {
			return fail("duplicate", `文档重复：${relPath}（同一份文档只能选一次）`);
		}
		const ext = extname(relPath).toLowerCase();
		if (!BATCH_EXTENSIONS.includes(ext)) {
			const shown = ext === "" ? "无扩展名" : ext;
			return fail(
				"unsupported-ext",
				`文档格式不支持：${relPath}（${shown}）。支持：${BATCH_EXTENSIONS.join(" / ")}`,
			);
		}
		seen.add(relPath);
		normalized.push(relPath);
	}
	if (typeof instruction !== "string" || instruction.trim() === "") {
		return fail("empty-instruction", "请输入要执行的指令，或选择工作区剧本");
	}
	return {
		ok: true,
		request: {
			workspaceDir: workspaceDir.trim(),
			paths: normalized,
			mode,
			instruction: instruction.trim(),
		},
	};
}

function mapFsFailure(error, relPath) {
	const code = typeof error === "object" && error !== null ? error.code : undefined;
	if (code === "ENOENT") return fail("missing", `文档不存在：${relPath}`);
	return fail("read-failed", `文档无法读取：${relPath}（${errorMessage(error)}）`);
}

/**
 * 把请求路径解析成工作区内的真实文件，并读取校验所需的元数据。
 *
 * 每份依次检查：路径形态 → 扩展名 → 工作区包含 → 逐层拒绝符号链接 →
 * 普通文件 → 大小上限 → 非空 → realpath 复核 → SHA-256。任一份失败即整体失败，
 * message 写明是哪一份、什么原因。
 *
 * 同步实现：单文件上限 2 MiB，读入内存算哈希的成本可接受，也让调用方既能
 * 直接取值也能 `await`。
 *
 * @param {{ workspaceDir?: string, paths?: string[] }} options
 * @returns {{ ok:true, files: Array<{relPath:string,absPath:string,name:string,ext:string,size:number,mtimeMs:number,sha256:string}> }
 *   | { ok:false, reason:string, message:string }}
 */
function resolveBatchFiles(options = {}) {
	const source = typeof options === "object" && options !== null ? options : {};
	const { workspaceDir, paths } = source;
	if (typeof workspaceDir !== "string" || workspaceDir.trim() === "") {
		return fail("invalid-selection", "缺少工作区目录，无法判断文件边界");
	}
	if (!Array.isArray(paths) || paths.length === 0) {
		return fail("invalid-selection", "待处理文档列表不能为空");
	}
	const root = resolve(workspaceDir);
	let realRoot;
	try {
		realRoot = realpathSync(root);
	} catch (error) {
		return fail("missing", `工作区目录不存在或无法访问：${workspaceDir}（${errorMessage(error)}）`);
	}

	const files = [];
	const seen = new Set();
	for (const raw of paths) {
		const checked = normalizeRelativePath(raw);
		if (!checked.ok) {
			return {
				ok: false,
				reason: checked.reason,
				message: `文件「${typeof raw === "string" ? raw : String(raw)}」：${checked.message}`,
			};
		}
		const relPath = checked.path;
		const ext = extname(relPath).toLowerCase();
		if (!BATCH_EXTENSIONS.includes(ext)) {
			const shown = ext === "" ? "无扩展名" : ext;
			return fail(
				"unsupported-ext",
				`文件「${relPath}」格式不支持（${shown}）。支持：${BATCH_EXTENSIONS.join(" / ")}`,
			);
		}
		if (seen.has(relPath)) {
			return fail("duplicate", `文件「${relPath}」重复选择`);
		}
		seen.add(relPath);

		const target = resolve(root, relPath);
		const relNative = relative(root, target);
		if (
			relNative === "" ||
			relNative === ".." ||
			relNative.startsWith(`..${sep}`) ||
			isAbsolute(relNative)
		) {
			return fail("outside-workspace", `文件不在工作区内：${relPath}`);
		}

		// 逐层 lstat：任何一段是符号链接都拒绝，不跟随（与对照台同一安全口径）。
		const parts = relNative.split(sep).filter((part) => part !== "");
		let current = root;
		for (const part of parts) {
			current = join(current, part);
			let entry;
			try {
				entry = lstatSync(current);
			} catch (error) {
				return mapFsFailure(error, relPath);
			}
			if (entry.isSymbolicLink()) {
				return fail("symlink", `路径包含符号链接，已拒绝：${relPath}`);
			}
		}

		let info;
		try {
			info = statSync(target);
		} catch (error) {
			return mapFsFailure(error, relPath);
		}
		if (!info.isFile()) {
			return fail("invalid-selection", `路径不是普通文件：${relPath}`);
		}
		if (info.size > BATCH_MAX_FILE_BYTES) {
			return fail(
				"too-large",
				`文件超过 ${BATCH_MAX_FILE_BYTES} 字节上限：${relPath}（${info.size} 字节）`,
			);
		}
		if (info.size === 0) {
			return fail("empty-file", `文件为空，无法处理：${relPath}`);
		}

		let realTarget;
		try {
			realTarget = realpathSync(target);
		} catch (error) {
			return mapFsFailure(error, relPath);
		}
		if (!isInside(caseFold(realRoot), caseFold(realTarget))) {
			return fail("outside-workspace", `文件不在工作区内：${relPath}`);
		}

		let bytes;
		try {
			bytes = readFileSync(target);
		} catch (error) {
			return mapFsFailure(error, relPath);
		}
		if (bytes.length > BATCH_MAX_FILE_BYTES) {
			return fail("too-large", `文件超过 ${BATCH_MAX_FILE_BYTES} 字节上限：${relPath}`);
		}
		if (bytes.length === 0) {
			return fail("empty-file", `文件为空，无法处理：${relPath}`);
		}
		if (ext !== DOCX_EXTENSION) {
			// 纯空白文本同样没有可处理内容：早一点指出，别让模型对着空白输出。
			const text = bytes.toString("utf8").replace(/^\uFEFF/, "");
			if (text.trim() === "") {
				return fail("empty-file", `文件没有可处理的文本内容：${relPath}`);
			}
		}

		const sha256 = createHash("sha256").update(bytes).digest("hex");
		files.push({
			relPath,
			absPath: target,
			name: basename(target),
			ext,
			size: bytes.length,
			mtimeMs: info.mtimeMs,
			sha256,
		});
	}
	return { ok: true, files };
}

/**
 * 组装单份文档的提示词。
 *
 * 指令文本由调用方预先准备好（自定义指令，或已由 `composePlaybookRun` 组装好的
 * 剧本提示词）。文档原文直接附上；被截断时在原文**前后各标一次**「仅提供前 N 字」，
 * 不让模型把半份原文当成完整文档去「补全」没看到的部分。
 */
function buildBatchFilePrompt(options = {}) {
	const source = typeof options === "object" && options !== null ? options : {};
	const mode = source.mode === "report" ? "report" : "rewrite";
	const ext = typeof source.ext === "string" ? source.ext.toLowerCase() : "";
	const relPath =
		typeof source.relPath === "string" && source.relPath !== "" ? source.relPath : "（未命名文档）";
	const text = typeof source.text === "string" ? source.text : "";
	const instruction = typeof source.instruction === "string" ? source.instruction.trim() : "";
	const truncated = source.truncated === true;
	const totalPages =
		typeof source.totalPages === "number" &&
		Number.isFinite(source.totalPages) &&
		source.totalPages > 0
			? Math.trunc(source.totalPages)
			: null;

	const lines = [
		"你正在批量处理工作区中的文档。请只处理下面这一份，并严格按输出要求回复。",
		"",
		"## 指令",
		instruction,
		"",
		"## 文档信息",
		`- 路径：${relPath}`,
		`- 格式：${ext === "" ? "未知" : ext}`,
	];
	if (totalPages !== null) lines.push(`- 页数：共 ${totalPages} 页`);
	if (truncated) {
		lines.push(`- 注意：原文过长，仅提供前 ${text.length} 字；未提供的部分不得凭猜测补写。`);
	}
	lines.push("", "## 输出要求");
	if (mode === "report") {
		lines.push(
			"用 Markdown 输出这份文档的审阅/提取结果。只输出结果正文，不要解释过程，不要使用代码围栏（```）。",
		);
	} else if (ext === DOCX_EXTENSION) {
		lines.push(
			"这是对 .docx 文档的改写（将生成新的 .docx 文件，不覆盖原版）。只输出一份完整的 HTML 文档：以 <html><body> 开头、以 </body></html> 结尾；不要输出解释，不要使用 Markdown 代码围栏（```）。",
		);
	} else {
		lines.push(
			"只输出改写后的完整文档正文。不要输出解释、前言或结语，不要使用 Markdown 代码围栏（```）；保持与原文一致的格式（Markdown / 纯文本）。",
		);
	}
	lines.push("", "## 文档原文");
	if (truncated) lines.push(`（以下仅为原文的前 ${text.length} 字，原文过长已截断）`);
	lines.push(text);
	if (truncated) lines.push(`（以上仅为原文的前 ${text.length} 字，原文过长已截断）`);
	return lines.join("\n");
}

/** 去掉整段外层代码围栏（``` / ```markdown / ```html 等），只认包住全文的那一层。 */
function stripOuterFence(text) {
	const match = /^```[^\n]*\n([\s\S]*?)\n?```$/.exec(text);
	return match === null ? text : match[1];
}

/**
 * 规范化模型输出：统一换行、去掉外层代码围栏、trim、空结果拒绝。
 *
 * `rewrite` + `.docx` 额外检查输出像不像 HTML（同时含 `<` 与 `>`）——
 * 否则后续 html_to_docx 只会给出难以理解的引擎错误，不如在这里就明确拒绝。
 */
function normalizeBatchOutput(raw, options = {}) {
	const source = typeof options === "object" && options !== null ? options : {};
	const mode = source.mode === "report" ? "report" : "rewrite";
	const ext = typeof source.ext === "string" ? source.ext.toLowerCase() : "";
	if (typeof raw !== "string") {
		return fail("empty-output", "模型没有返回任何内容");
	}
	let text = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
	if (text === "") {
		return fail("empty-output", "模型返回了空内容，无法使用");
	}
	text = stripOuterFence(text).trim();
	if (text === "") {
		return fail("empty-output", "模型返回了空内容，无法使用");
	}
	if (mode === "rewrite" && ext === DOCX_EXTENSION) {
		if (!(text.includes("<") && text.includes(">"))) {
			return fail(
				"invalid-output",
				"改写 .docx 需要模型输出 HTML 文档（结果里没有任何 HTML 标签），请重试或调整指令",
			);
		}
	}
	return { ok: true, text };
}

function decodeCodePoint(codePoint) {
	if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return null;
	try {
		return String.fromCodePoint(codePoint);
	} catch {
		return null;
	}
}

function decodeHtmlEntities(text) {
	const named = {
		nbsp: " ",
		amp: "&",
		lt: "<",
		gt: ">",
		quot: '"',
		apos: "'",
	};
	return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body) => {
		const lower = body.toLowerCase();
		if (lower in named) return named[lower];
		if (lower.startsWith("#x")) {
			const decoded = decodeCodePoint(Number.parseInt(lower.slice(2), 16));
			return decoded === null ? whole : decoded;
		}
		if (lower.startsWith("#")) {
			const decoded = decodeCodePoint(Number.parseInt(lower.slice(1), 10));
			return decoded === null ? whole : decoded;
		}
		return whole;
	});
}

/**
 * 把改写后的 HTML 粗转成可读文本（仅用于差异展示，不用于写盘）。
 *
 * 块级标签换成换行、去掉其余标签、解码常见实体、折叠水平空白；不是完整解析器，
 * 但对「模型输出的 HTML ↔ 原文」的段落级对照足够，也比直接拿标签文本 diff 可读。
 */
function htmlToText(html) {
	const value = typeof html === "string" ? html : "";
	let text = value
		.replace(/<!--[\s\S]*?-->/g, " ")
		.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<\/(p|div|li|tr|h[1-6]|section|article|blockquote|pre|table|ul|ol|td|th)>/gi, "\n")
		.replace(/<[^>]+>/g, "");
	text = decodeHtmlEntities(text);
	return text
		.split("\n")
		.map((line) => line.replace(/[ \t\f\v]+/g, " ").trim())
		.filter((line) => line !== "")
		.join("\n");
}

/**
 * 单份结果的差异预览。
 *
 * `report` 与文本改写直接对照原文与输出；`.docx` 改写的结果是 HTML，先粗转为文本
 * 再对照（真实写盘仍用 HTML 交给 docx 引擎）。
 */
function previewDiff(options = {}) {
	const source = typeof options === "object" && options !== null ? options : {};
	const mode = source.mode === "report" ? "report" : "rewrite";
	const ext = typeof source.ext === "string" ? source.ext.toLowerCase() : "";
	const originalText = typeof source.originalText === "string" ? source.originalText : "";
	const outputText = typeof source.outputText === "string" ? source.outputText : "";
	const rightText =
		mode === "rewrite" && ext === DOCX_EXTENSION ? htmlToText(outputText) : outputText;
	return diffTexts({
		leftText: originalText,
		rightText,
		leftName: typeof source.leftName === "string" ? source.leftName : "原文",
		rightName:
			typeof source.rightName === "string"
				? source.rightName
				: mode === "report"
					? "审阅结果"
					: "改写结果",
		limits: source.limits,
	});
}

function normalizeSha256(value) {
	return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/**
 * 过期判据：运行前快照的 SHA-256 与当前文件不一致即过期。
 *
 * 快照为空（没见过原文）一律视为过期 —— 没有基准就不该允许覆盖写回。
 */
function isStale(options = {}) {
	const source = typeof options === "object" && options !== null ? options : {};
	const snapshot = normalizeSha256(source.snapshotSha256);
	if (snapshot === "") return true;
	const current = normalizeSha256(source.currentSha256);
	return current !== snapshot;
}

/**
 * `.docx` 改写产物的路径：同目录 `<原文件名>（改写）.docx`，重名追加 `（2）`、`（3）`…
 *
 * 只产路径、不落盘；`exists` 可注入便于纯逻辑测试。
 */
function uniqueRewriteDocxPath(absDocxPath, options = {}) {
	const source = typeof options === "object" && options !== null ? options : {};
	const exists = typeof source.exists === "function" ? source.exists : existsSync;
	const abs = String(absDocxPath);
	const directory = dirname(abs);
	const name = basename(abs);
	const ext = extname(name);
	const stem = ext.toLowerCase() === DOCX_EXTENSION ? name.slice(0, -ext.length) : name;
	const base = `${stem}（改写）`;
	let candidate = join(directory, `${base}${DOCX_EXTENSION}`);
	let index = 2;
	while (exists(candidate)) {
		candidate = join(directory, `${base}（${index}）${DOCX_EXTENSION}`);
		index += 1;
	}
	return candidate;
}

/**
 * 汇总报告路径：工作区根目录 `批量审阅-YYYYMMDD-HHmm.md`，重名追加 `（2）`…
 *
 * `now` 可传函数 / Date / 毫秒时间戳；`exists` 可注入。
 */
function uniqueReportPath(workspaceDir, now, options = {}) {
	const source = typeof options === "object" && options !== null ? options : {};
	const exists = typeof source.exists === "function" ? source.exists : existsSync;
	const root = resolve(String(workspaceDir));
	const base = `${REPORT_PREFIX}-${formatFileStamp(resolveNow(now))}`;
	let candidate = join(root, `${base}${REPORT_EXTENSION}`);
	let index = 2;
	while (exists(candidate)) {
		candidate = join(root, `${base}（${index}）${REPORT_EXTENSION}`);
		index += 1;
	}
	return candidate;
}

/**
 * 统计各状态份数：供报告汇总与界面展示共用。
 *
 * @param {Array<{status?: string}>} files
 * @returns {{ total:number, done:number, failed:number, accepted:number, rejected:number, stale:number }}
 */
function formatBatchCounts(files) {
	const counts = { total: 0, done: 0, failed: 0, accepted: 0, rejected: 0, stale: 0 };
	if (!Array.isArray(files)) return counts;
	for (const file of files) {
		if (typeof file !== "object" || file === null) continue;
		counts.total += 1;
		const status = typeof file.status === "string" ? file.status : "";
		if (status !== "total" && Object.prototype.hasOwnProperty.call(counts, status)) {
			counts[status] += 1;
		}
	}
	return counts;
}

function displayFileName(file) {
	if (typeof file === "object" && file !== null) {
		for (const key of ["name", "relPath", "path"]) {
			const value = file[key];
			if (typeof value === "string" && value.trim() !== "") return value.trim();
		}
	}
	return "（未命名文档）";
}

function resultBodyOf(file) {
	if (typeof file !== "object" || file === null) return null;
	for (const key of ["resultText", "output", "text", "result"]) {
		const value = file[key];
		if (typeof value === "string" && value.trim() !== "") return value.trim();
	}
	return null;
}

function errorOf(file) {
	if (typeof file !== "object" || file === null) return null;
	if (typeof file.error === "string" && file.error.trim() !== "") return file.error.trim();
	const status = typeof file.status === "string" ? file.status : "";
	if (status === "failed" || status === "stale") {
		if (typeof file.message === "string" && file.message.trim() !== "") return file.message.trim();
	}
	return null;
}

function truncatedNoteOf(file) {
	if (typeof file !== "object" || file === null) return null;
	if (typeof file.truncatedNote === "string" && file.truncatedNote.trim() !== "") {
		return file.truncatedNote.trim();
	}
	const reason = typeof file.truncatedReason === "string" ? file.truncatedReason.trim() : "";
	if (reason !== "") {
		return TRUNCATED_TEXTS[reason] ?? `原文被截断（${reason}），仅提供了前部分内容。`;
	}
	if (file.truncated === true) return "原文被截断，仅提供了前部分内容。";
	return null;
}

function statusLabelOf(status) {
	if (typeof status !== "string" || status === "") return "未知状态";
	return STATUS_LABELS[status] ?? status;
}

/**
 * 生成批量审阅的汇总 Markdown（`report` 模式的导出内容）。
 *
 * 只包含指令与每份结果正文，不包含原文副本；每条文件都如实写出状态、错误原因、
 * 截断说明与结果正文。没有任何结果时也明确写出来，避免一份空报告看起来像成功导出。
 *
 * @param {{ cwd?: string, mode?: string, instruction?: string, files?: Array<object>, now?: number|Date|Function }} options
 * @returns {string}
 */
function renderBatchReportMarkdown(options = {}) {
	const source = typeof options === "object" && options !== null ? options : {};
	const files = Array.isArray(source.files) ? source.files : [];
	const at = resolveNow(source.now);
	const instruction = typeof source.instruction === "string" ? source.instruction.trim() : "";
	const counts = formatBatchCounts(files);

	const lines = ["# 批量审阅报告", "", `生成时间：${formatReadableTime(at)}`];
	if (instruction !== "") {
		lines.push("", "## 指令", "", instruction);
	}
	lines.push(
		"",
		"## 汇总",
		"",
		`- 共 ${counts.total} 份：完成 ${counts.done}、失败 ${counts.failed}、` +
			`已接受 ${counts.accepted}、已拒绝 ${counts.rejected}、已过期 ${counts.stale}`,
	);
	const hasBody = files.some((file) => resultBodyOf(file) !== null);
	if (!hasBody) {
		lines.push("- 本次没有可用的审阅结果。");
	}
	lines.push("", "## 逐文件结果");
	if (files.length === 0) {
		lines.push("", "（没有可汇总的文档。）");
		return `${lines.join("\n")}\n`;
	}
	files.forEach((file, index) => {
		const name = displayFileName(file);
		const status = typeof file === "object" && file !== null && typeof file.status === "string"
			? file.status
			: "";
		lines.push("", `### ${index + 1}. ${name}`, "");
		lines.push(`- 状态：${statusLabelOf(status)}`);
		const error = errorOf(file);
		if (error !== null) lines.push(`- 失败原因：${error}`);
		const note = truncatedNoteOf(file);
		if (note !== null) lines.push(`- 截断说明：${note}`);
		const body = resultBodyOf(file);
		if (body !== null) {
			lines.push("", body);
		} else if (error === null) {
			lines.push("- 结果：（无正文）");
		}
	});
	return `${lines.join("\n")}\n`;
}

export {
	BATCH_EXTENSIONS,
	BATCH_MAX_FILE_BYTES,
	BATCH_MAX_FILES,
	BATCH_MIN_FILES,
	BATCH_MODES,
	BATCH_REASONS,
	buildBatchFilePrompt,
	formatBatchCounts,
	isStale,
	normalizeBatchOutput,
	normalizeBatchRequest,
	previewDiff,
	renderBatchReportMarkdown,
	resolveBatchFiles,
	uniqueReportPath,
	uniqueRewriteDocxPath,
};
