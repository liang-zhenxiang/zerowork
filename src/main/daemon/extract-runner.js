/**
 * 资料抽取台的执行器（#771）：逐份文档调用一次性无工具内存会话 → 规整为带引文
 * 核验的单元格 → 可编辑 / 纳入 → 导出 CSV / XLSX。
 *
 * ## 为什么单独一个模块
 *
 * 状态机（排队 / 抽取中 / 完成 / 失败 / 已取消）与导出写盘顺序是这一层最容易被
 * 写错的地方，而 `session-files.js` 在模块顶层就 `requireParentPort()`，单测 import
 * 不了。把它放在这里，测试能用假宿主 / 假提取 / 假模型目录把「先校验 → 模型门 →
 * 建作业 → 顺序执行 → 导出不覆盖」一路钉住，不启动 Electron、不调真实模型。
 *
 * ## 顺序执行与公开状态脱敏
 *
 * 同一时刻只允许一个 running 作业（确定性、易取消、易测）；已完成的作业保留在
 * 内存（最多 10 个，淘汰最旧），供继续编辑 / 勾选纳入 / 导出。
 * `publicJob` / `publicFile` 不暴露 `workspaceDir` 绝对路径、`absPath` 与原文；
 * 审计只记相对路径、行数与字节数，**不记字段值或文档正文**。
 */
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { clipAuditDetail, writeAuditRecord } from "./audit.js";
import { listComparableFiles } from "./doc-compare-sources.js";
import { MAX_CHARS, extractDocument } from "./doc-extract.js";
import {
	EXTRACT_MAX_FILE_BYTES,
	EXTRACT_MAX_FILES,
	EXTRACT_MAX_PROMPT_TEXT_CHARS,
	EXTRACT_MAX_VALUE_CHARS,
	buildExportFileName,
	buildExtractPrompt,
	parseExtractOutput,
	renderExtractCsv,
	renderExtractXlsx,
} from "./extract-core.js";
import { normalizeExtractSchema } from "./extract-core.js";
import { SessionHost } from "./session-host.js";

/** 允许进入抽取台的扩展名（小写）。 */
const EXTRACT_FILE_EXTENSIONS = Object.freeze([".pdf", ".docx", ".md", ".markdown", ".txt"]);

/** 单份文档的默认运行上限。 */
const EXTRACT_TIMEOUT_MS = 120 * 1000;

/** 保留的已完成作业上限：超出丢最旧的。 */
const EXTRACT_MAX_JOBS = 10;

/** 默认导出目录（工作区内相对路径）。 */
const EXTRACT_DEFAULT_OUTPUT_DIR = "抽取结果";

/** 失败 reason 闭集（含核心模块的校验失败 reason）。 */
const EXTRACT_RUNNER_REASONS = Object.freeze([
	"invalid-schema",
	"invalid-field",
	"duplicate-field",
	"too-few-fields",
	"too-many-fields",
	"invalid-selection",
	"too-many",
	"duplicate",
	"unsupported-ext",
	"outside-workspace",
	"symlink",
	"missing",
	"too-large",
	"empty-file",
	"read-failed",
	"busy",
	"no-model",
	"model-unavailable",
	"catalog-error",
	"not-found",
	"invalid-row",
	"empty-selection",
	"invalid-export",
	"invalid-output-dir",
	"already-exists",
	"io-error",
]);

const DOC_EXTRACT_EXTENSIONS = new Set([".pdf", ".docx"]);

function fail(reason, message) {
	return { ok: false, reason, message };
}

function errorText(error) {
	if (typeof error === "string" && error.trim() !== "") return error.trim();
	if (error instanceof Error && error.message !== "") return error.message;
	return "未知错误";
}

function isPlainObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveNowValue(value) {
	if (typeof value === "function") return resolveNowValue(value());
	if (value instanceof Date) return value.getTime();
	if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
	return Date.now();
}

function formatDuration(timeoutMs) {
	if (timeoutMs >= 60000) return `${Math.round(timeoutMs / 60000)} 分钟`;
	if (timeoutMs >= 1000) return `${Math.round(timeoutMs / 1000)} 秒`;
	return `${Math.max(1, Math.round(timeoutMs))} 毫秒`;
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
 * 列出工作区内可抽取的文档（`.pdf/.docx/.md/.markdown/.txt`）。
 * 复用对照台的目录遍历口径（跳过噪声目录、不跟随符号链接、最多 200 条）。
 */
function listExtractionFiles(workspaceDir, options = {}) {
	const source = isPlainObject(options) ? options : {};
	return listComparableFiles(workspaceDir, {
		...source,
		extensions: EXTRACT_FILE_EXTENSIONS,
	});
}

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

function mapFsFailure(error, relPath) {
	const code = typeof error === "object" && error !== null ? error.code : undefined;
	if (code === "ENOENT") return fail("missing", `文档不存在：${relPath}`);
	return fail("read-failed", `文档无法读取：${relPath}（${errorText(error)}）`);
}

/**
 * 把请求路径解析成工作区内的真实文件，并读取校验所需的元数据。
 *
 * 每份依次检查：路径形态 → 扩展名 → 工作区包含 → 逐层拒绝符号链接 →
 * 普通文件 → 大小上限（20 MiB）→ 非空 → realpath 复核；文本文件额外检查
 * 不是纯空白。任一份失败即整体失败，message 写明是哪一份、什么原因。
 *
 * @param {{ workspaceDir?: string, paths?: string[] }} options
 * @returns {{ ok:true, files: Array<{relPath:string,absPath:string,name:string,ext:string,size:number,mtimeMs:number}> }
 *   | { ok:false, reason:string, message:string }}
 */
function resolveExtractionFiles(options = {}) {
	const source = isPlainObject(options) ? options : {};
	const { workspaceDir, paths } = source;
	if (typeof workspaceDir !== "string" || workspaceDir.trim() === "") {
		return fail("invalid-selection", "缺少工作区目录，无法判断文件边界");
	}
	if (!Array.isArray(paths) || paths.length === 0) {
		return fail("invalid-selection", "待抽取文档列表不能为空");
	}
	if (paths.length > EXTRACT_MAX_FILES) {
		return fail("too-many", `最多选择 ${EXTRACT_MAX_FILES} 份文档（当前 ${paths.length} 份）`);
	}
	const root = resolve(workspaceDir);
	let realRoot;
	try {
		realRoot = realpathSync(root);
	} catch (error) {
		return fail("missing", `工作区目录不存在或无法访问：${workspaceDir}（${errorText(error)}）`);
	}

	const files = [];
	const seen = new Set();
	for (const raw of paths) {
		const checked = normalizeRelativePath(raw);
		if (!checked.ok) {
			return fail(
				checked.reason,
				`文件「${typeof raw === "string" ? raw : String(raw)}」：${checked.message}`,
			);
		}
		const relPath = checked.path;
		const ext = extname(relPath).toLowerCase();
		if (!EXTRACT_FILE_EXTENSIONS.includes(ext)) {
			const shown = ext === "" ? "无扩展名" : ext;
			return fail(
				"unsupported-ext",
				`文件「${relPath}」格式不支持（${shown}）。支持：${EXTRACT_FILE_EXTENSIONS.join(" / ")}`,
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

		// 逐层 lstat：任何一段是符号链接都拒绝，不跟随（与对照台 / 批量文档同一口径）。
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
		if (info.size > EXTRACT_MAX_FILE_BYTES) {
			return fail(
				"too-large",
				`文件超过 ${EXTRACT_MAX_FILE_BYTES} 字节上限：${relPath}（${info.size} 字节）`,
			);
		}
		if (info.size === 0) {
			return fail("empty-file", `文件为空，无法抽取：${relPath}`);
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

		if (!DOC_EXTRACT_EXTENSIONS.has(ext)) {
			let text;
			try {
				text = readFileSync(target, "utf8").replace(/^\uFEFF/, "");
			} catch (error) {
				return mapFsFailure(error, relPath);
			}
			if (text.trim() === "") {
				return fail("empty-file", `文件没有可抽取的文本内容：${relPath}`);
			}
		}

		files.push({
			relPath,
			absPath: target,
			name: basename(target),
			ext,
			size: info.size,
			mtimeMs: info.mtimeMs,
		});
	}
	return { ok: true, files };
}

function emptyCells(schema) {
	const cells = {};
	for (const field of schema?.fields ?? []) {
		if (!isPlainObject(field) || typeof field.key !== "string") continue;
		cells[field.key] = { value: "", status: "missing", evidence: "" };
	}
	return cells;
}

function cloneCell(cell) {
	const out = {
		value: typeof cell?.value === "string" ? cell.value : "",
		status: typeof cell?.status === "string" ? cell.status : "missing",
		evidence: typeof cell?.evidence === "string" ? cell.evidence : "",
	};
	if (typeof cell?.message === "string" && cell.message !== "") out.message = cell.message;
	return out;
}

function cloneCells(cells) {
	const out = {};
	if (!isPlainObject(cells)) return out;
	for (const [key, cell] of Object.entries(cells)) out[key] = cloneCell(cell);
	return out;
}

function countCells(cells) {
	const counts = { ok: 0, unverified: 0, invalid: 0, edited: 0, missing: 0 };
	if (!isPlainObject(cells)) return counts;
	for (const cell of Object.values(cells)) {
		const status = typeof cell?.status === "string" ? cell.status : "missing";
		if (status in counts) counts[status] += 1;
		else counts.missing += 1;
	}
	return counts;
}

function formatExtractCounts(files) {
	const counts = {
		total: files.length,
		queued: 0,
		running: 0,
		done: 0,
		failed: 0,
		cancelled: 0,
		included: 0,
		cells: { ok: 0, unverified: 0, invalid: 0, edited: 0, missing: 0 },
	};
	for (const file of files) {
		if (file.status in counts) counts[file.status] += 1;
		if (file.included !== false) counts.included += 1;
		if (file.analyzed === true) {
			const cellCounts = countCells(file.cells);
			counts.cells.ok += cellCounts.ok;
			counts.cells.unverified += cellCounts.unverified;
			counts.cells.invalid += cellCounts.invalid;
			counts.cells.edited += cellCounts.edited;
			counts.cells.missing += cellCounts.missing;
		} else if (file.cells !== undefined) {
			// 失败行没有解析结果，但其中若有被用户手动改过的格子，也计入 edited。
			const cellCounts = countCells(file.cells);
			counts.cells.edited += cellCounts.edited;
		}
	}
	return counts;
}

/** 公开的单份文件视图：不含 absPath / originalText。 */
function publicFile(file) {
	const out = {
		index: file.index,
		relPath: file.relPath,
		name: file.name,
		ext: file.ext,
		size: file.size,
		status: file.status,
		included: file.included !== false,
		cells: cloneCells(file.cells),
	};
	if (typeof file.error === "string" && file.error !== "") out.error = file.error;
	if (file.truncated === true) out.truncated = true;
	if (file.analyzed === true) out.counts = countCells(file.cells);
	return out;
}

/** 公开的作业视图：不含 workspaceDir 绝对路径。 */
function publicJob(job) {
	return {
		id: job.id,
		schema: {
			name: job.schema.name,
			description: job.schema.description,
			instruction: job.schema.instruction,
			fields: job.schema.fields.map((field) => ({ ...field })),
		},
		createdAt: job.createdAt,
		status: job.status,
		counts: formatExtractCounts(job.files),
		files: job.files.map(publicFile),
	};
}

function jobSummary(job) {
	return {
		id: job.id,
		status: job.status,
		createdAt: job.createdAt,
		schemaName: job.schema.name,
		total: job.files.length,
	};
}

/* ── 导出目录：与模板工坊同一口径，默认 抽取结果 ─────────────────── */

function tryLstat(path) {
	try {
		return { ok: true, stat: lstatSync(path) };
	} catch (error) {
		if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return { ok: true, stat: undefined };
		return { ok: false, error };
	}
}

function resolveExportDir(rootReal, rawOutputDir) {
	const raw =
		typeof rawOutputDir === "string" && rawOutputDir.trim() !== ""
			? rawOutputDir.trim()
			: EXTRACT_DEFAULT_OUTPUT_DIR;
	if (raw.includes("\0")) {
		return fail("invalid-output-dir", "输出目录不能包含 NUL 字符");
	}
	if (isAbsolute(raw)) {
		return fail("outside-workspace", `输出目录必须是工作区内的相对路径（默认 ${EXTRACT_DEFAULT_OUTPUT_DIR}）`);
	}
	const segments = raw
		.replace(/\\/g, "/")
		.split("/")
		.filter((segment) => segment !== "" && segment !== ".");
	if (segments.length === 0 || segments.some((segment) => segment === "..")) {
		return fail(
			"outside-workspace",
			`输出目录不能指向工作区之外，也不能是工作区根目录本身；请填写一个子目录（默认 ${EXTRACT_DEFAULT_OUTPUT_DIR}）`,
		);
	}
	const absolute = resolve(rootReal, ...segments);
	const rel = relative(rootReal, absolute);
	if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
		return fail("outside-workspace", `输出目录不在工作区内：${raw}`);
	}
	let current = rootReal;
	let exists = true;
	for (const segment of segments) {
		current = join(current, segment);
		const probe = tryLstat(current);
		if (!probe.ok) {
			return fail("io-error", `无法检查输出目录 ${raw}：${errorText(probe.error)}`);
		}
		if (probe.stat === undefined) {
			exists = false;
			break;
		}
		if (probe.stat.isSymbolicLink()) {
			return fail("symlink", `输出目录路径中的「${segment}」是符号链接，已拒绝（不跟随）：${raw}`);
		}
		if (!probe.stat.isDirectory()) {
			return fail("invalid-output-dir", `输出目录路径中的「${segment}」不是目录：${raw}`);
		}
		let real;
		try {
			real = realpathSync(current);
		} catch (error) {
			return fail("io-error", `无法解析输出目录 ${raw}：${errorText(error)}`);
		}
		if (!isInside(caseFold(rootReal), caseFold(real))) {
			return fail("outside-workspace", `输出目录不在工作区内：${raw}`);
		}
	}
	return {
		ok: true,
		rootReal,
		absPath: absolute,
		relPath: segments.join("/"),
		segments,
		exists,
	};
}

function ensureExportDir(output) {
	if (!output.exists) {
		try {
			mkdirSync(output.absPath, { recursive: true });
		} catch (error) {
			return fail("io-error", `创建输出目录失败：${output.relPath}（${errorText(error)}）`);
		}
	}
	let current = output.rootReal;
	for (const segment of output.segments) {
		current = join(current, segment);
		const probe = tryLstat(current);
		if (!probe.ok) {
			return fail("io-error", `无法检查输出目录：${errorText(probe.error)}`);
		}
		if (probe.stat === undefined) {
			return fail("io-error", `输出目录创建后仍不存在：${output.relPath}`);
		}
		if (probe.stat.isSymbolicLink()) {
			return fail("symlink", `输出目录路径中的「${segment}」是符号链接，已拒绝：${output.relPath}`);
		}
		if (!probe.stat.isDirectory()) {
			return fail("invalid-output-dir", `输出目录不是目录：${output.relPath}`);
		}
		let real;
		try {
			real = realpathSync(current);
		} catch (error) {
			return fail("io-error", `无法解析输出目录：${errorText(error)}`);
		}
		if (!isInside(caseFold(output.rootReal), caseFold(real))) {
			return fail("outside-workspace", `输出目录不在工作区内：${output.relPath}`);
		}
	}
	return { ok: true };
}

function errorMessage(error) {
	return errorText(error);
}

function existingFileNames(dirPath) {
	try {
		return readdirSync(dirPath);
	} catch {
		return [];
	}
}

/**
 * 资料抽取执行器。
 *
 * `deps` 的所有副作用入口都可注入（宿主 / 提取 / 审计 / 事件 / 时钟），测试因此
 * 不需要启动 Electron、也不调真实模型。
 *
 * @param {object} deps
 * @param {() => (string | undefined)} deps.getModelKey 当前模型 key
 * @param {() => Promise<{ isUsable: (key: string) => boolean }>} deps.getCatalog 现读模型目录
 * @param {() => (string | undefined)} [deps.getThinkingLevel] 全局默认推理档
 * @param {object} [deps.resources] `SessionHost.create` 要的场景 / 模式描述
 * @param {(cwd: string) => boolean} [deps.isTempCwd] 任务区判定
 * @param {Function} [deps.createHost] 宿主工厂；缺省 `SessionHost.create`
 * @param {Function} [deps.extractDocument] pdf/docx 提取；缺省 `doc-extract.extractDocument`
 * @param {Function} [deps.audit] 审计出口；缺省 `writeAuditRecord`
 * @param {(event: object) => void} [deps.pushEvent] 事件出口（PUSH.extractEvent）
 * @param {(message: string) => void} [deps.reportError] 观测上报
 * @param {number | (() => number)} [deps.timeoutMs] 单份超时（缺省 120s）
 * @param {number | Date | (() => number | Date)} [deps.now] 可注入时钟
 * @param {number} [deps.maxChars] 文本原文上限（缺省 `MAX_CHARS`）
 */
function createExtractRunner(deps = {}) {
	/** jobId → 作业记录（按创建顺序）；最多保留 EXTRACT_MAX_JOBS 个已完成作业。 */
	const jobs = new Map();
	let sequence = 0;

	function nowMs() {
		return resolveNowValue(deps.now);
	}

	function resolveTimeoutMs() {
		const raw = typeof deps.timeoutMs === "function" ? deps.timeoutMs() : deps.timeoutMs;
		const value = typeof raw === "function" ? raw() : raw;
		return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : EXTRACT_TIMEOUT_MS;
	}

	function resolveMaxChars() {
		if (Number.isInteger(deps.maxChars) && deps.maxChars > 0) return deps.maxChars;
		return Math.min(MAX_CHARS, EXTRACT_MAX_PROMPT_TEXT_CHARS);
	}

	function emit(event) {
		try {
			deps.pushEvent?.(event);
		} catch (error) {
			deps.reportError?.(`资料抽取事件推送失败（${event.type}）：${errorText(error)}`);
		}
	}

	function emitFile(job, file) {
		emit({ type: "file", jobId: job.id, index: file.index, file: publicFile(file) });
	}

	function emitJob(job) {
		emit({ type: "job", jobId: job.id, status: job.status, counts: formatExtractCounts(job.files) });
	}

	function audit(outcome, detail) {
		const record = { category: "file", outcome, detail: clipAuditDetail(detail) };
		try {
			if (typeof deps.audit === "function") deps.audit(record);
			else writeAuditRecord(record);
		} catch (error) {
			deps.reportError?.(`资料抽取审计写入失败：${errorText(error)}`);
		}
	}

	function activeJob() {
		for (const job of jobs.values()) {
			if (job.status === "running") return job;
		}
		return undefined;
	}

	function evictOldJobs() {
		if (jobs.size <= EXTRACT_MAX_JOBS) return;
		for (const [id, job] of jobs) {
			if (jobs.size <= EXTRACT_MAX_JOBS) break;
			if (job.status === "running") continue;
			jobs.delete(id);
		}
	}

	/** 把 fromIndex 之后仍未开始的文档标成已取消。 */
	function cancelRemaining(job, fromIndex = 0) {
		for (let index = fromIndex; index < job.files.length; index += 1) {
			const file = job.files[index];
			if (file.status !== "queued" && file.status !== "running") continue;
			file.status = "cancelled";
			emitFile(job, file);
		}
	}

	async function loadSource(file) {
		try {
			if (DOC_EXTRACT_EXTENSIONS.has(file.ext)) {
				const extract = deps.extractDocument ?? extractDocument;
				const extracted = await extract(file.absPath);
				const text = typeof extracted?.text === "string" ? extracted.text : "";
				if (text.trim() === "") {
					return {
						ok: false,
						error:
							file.ext === ".pdf"
								? `「${file.relPath}」没有可提取的文本内容（如果是扫描版 PDF，请先转换为带文本层的文件或 .docx 后再试）。`
								: `「${file.relPath}」没有可提取的文本内容，无法抽取。`,
					};
				}
				const truncated = extracted?.truncated === true;
				const totalPages =
					typeof extracted?.totalPages === "number" &&
					Number.isFinite(extracted.totalPages) &&
					extracted.totalPages > 0
						? Math.trunc(extracted.totalPages)
						: undefined;
				return { ok: true, text, truncated, totalPages };
			}
			const raw = readFileSync(file.absPath, "utf8").replace(/^\uFEFF/, "");
			const maxChars = resolveMaxChars();
			const truncated = raw.length > maxChars;
			const text = truncated ? raw.slice(0, maxChars) : raw;
			if (text.trim() === "") {
				return { ok: false, error: `「${file.relPath}」没有可抽取的文本内容。` };
			}
			return { ok: true, text, truncated };
		} catch (error) {
			return { ok: false, error: `读取文档失败：${file.relPath}（${errorText(error)}）` };
		}
	}

	/**
	 * 在一次性无工具内存宿主里处理一份文档。
	 *
	 * 终态判断顺序：① 用户取消 ② 超时（必须在 aborted 之前判，因为超时也是我们
	 * 主动 abort）③ 宿主报 cancelled ④ 上游错误 ⑤ 没有产出 ⑥ 解析与规整。
	 */
	async function executeFile(job, file, catalog, modelKey) {
		let host;
		let hostError;
		let lastDone;
		let aborted = false;
		let timedOut = false;
		let streamedText = "";

		const abortHost = () => {
			const target = host;
			if (target === undefined) return;
			void Promise.resolve()
				.then(() => target.abort())
				.catch((error) => {
					deps.reportError?.(`资料抽取取消失败：${errorText(error)}`);
				});
		};
		job.abort = abortHost;

		try {
			if (job.cancelled) return { status: "cancelled" };
			const promptResult = buildExtractPrompt({
				schema: job.schema,
				docName: file.name,
				ext: file.ext,
				text: file.originalText,
				truncated: file.truncated === true,
				totalPages: file.totalPages,
			});
			if (!promptResult.ok) return { status: "failed", error: promptResult.message };
			const prompt = promptResult.prompt;
			const emitHost = (event) => {
				if (event.type === "run_error" && hostError === undefined) hostError = event.message;
				if (event.type === "run_finished" && event.outcome === "cancelled") aborted = true;
				if (event.type === "assistant_done") {
					lastDone = event.message;
					return;
				}
				if (event.type === "assistant_text_delta") {
					if (typeof event.delta === "string") streamedText += event.delta;
				}
			};
			const createHost = deps.createHost ?? SessionHost.create;
			host = await createHost({
				catalog,
				modelKey,
				cwd: job.workspaceDir,
				isTempTask: deps.isTempCwd?.(job.workspaceDir) === true,
				// 两轴只是占位：本装配不装扩展，模型拿到的是 pi 的缺省系统提示词。
				sceneId: "work",
				interactionId: "craft",
				emit: emitHost,
				resources: deps.resources,
				thinkingLevel: deps.getThinkingLevel?.(),
				// 不跑工具：装配层一个工具都不给。
				toolsOverride: [],
				extensions: [],
				// 一次性调用不写会话文件（不进侧栏 / 历史 / 统计）。
				inMemorySession: true,
			});
			// 仍打标记：即使将来某条路径落盘了，也确保它被列表与统计过滤。
			host.markCompareRun?.(modelKey);

			// 建宿主窗口里就被取消了：连 prompt 都不要再发。
			if (job.cancelled) return { status: "cancelled" };

			const timeoutMs = resolveTimeoutMs();
			const timeout = setTimeout(() => {
				timedOut = true;
				abortHost();
			}, timeoutMs);
			timeout.unref?.();
			try {
				await host.prompt(prompt);
			} finally {
				clearTimeout(timeout);
			}

			if (job.cancelled) return { status: "cancelled" };
			if (timedOut) {
				return {
					status: "failed",
					error: `单份文档抽取超时（${formatDuration(timeoutMs)}上限），已中断。可以缩短文档内容或分批后重试。`,
				};
			}
			if (aborted) return { status: "cancelled" };
			if (hostError !== undefined) return { status: "failed", error: errorText(hostError) };
			if (lastDone === undefined) {
				return { status: "failed", error: "模型没有返回任何内容（没有助手消息），无法生成抽取结果。" };
			}
			const rawText =
				typeof lastDone.text === "string" && lastDone.text !== "" ? lastDone.text : streamedText;
			const parsed = parseExtractOutput(rawText, {
				schema: job.schema,
				sourceText: file.originalText,
			});
			if (!parsed.ok) return { status: "failed", error: parsed.message };
			return { status: "done", cells: parsed.cells, counts: parsed.counts };
		} catch (error) {
			return { status: "failed", error: errorText(error) };
		} finally {
			job.abort = undefined;
			if (host !== undefined) {
				try {
					host.dispose();
				} catch (error) {
					deps.reportError?.(`资料抽取宿主释放失败：${errorText(error)}`);
				}
			}
		}
	}

	/** 后台顺序跑完一个作业（失败不拖垮其它文件；取消后不再发起新请求）。 */
	async function runJob(job, catalog, modelKey) {
		try {
			for (let index = 0; index < job.files.length; index += 1) {
				if (job.cancelled) {
					cancelRemaining(job, index);
					break;
				}
				const file = job.files[index];
				file.status = "running";
				emitFile(job, file);
				emitJob(job);

				const source = await loadSource(file);
				if (!source.ok) {
					file.status = "failed";
					file.error = source.error;
					emitFile(job, file);
					emitJob(job);
					continue;
				}
				file.originalText = source.text;
				if (source.truncated === true) file.truncated = true;
				if (source.totalPages !== undefined) file.totalPages = source.totalPages;

				if (job.cancelled) {
					file.status = "cancelled";
					emitFile(job, file);
					emitJob(job);
					continue;
				}

				const outcome = await executeFile(job, file, catalog, modelKey);
				if (outcome.status === "done") {
					file.cells = outcome.cells;
					file.counts = outcome.counts;
					file.analyzed = true;
					file.status = "done";
					file.error = undefined;
				} else if (outcome.status === "failed") {
					file.status = "failed";
					file.error = outcome.error;
				} else {
					file.status = "cancelled";
				}
				emitFile(job, file);
				emitJob(job);
			}
		} catch (error) {
			const message = errorText(error);
			deps.reportError?.(`资料抽取作业 ${job.id} 意外中止：${message}`);
			for (const file of job.files) {
				if (file.status !== "queued" && file.status !== "running") continue;
				file.status = job.cancelled ? "cancelled" : "failed";
				if (!job.cancelled) file.error = `资料抽取意外中止：${message}`;
				emitFile(job, file);
			}
		} finally {
			if (job.cancelled) cancelRemaining(job, 0);
			job.status = job.cancelled ? "cancelled" : "done";
			job.abort = undefined;
			emitJob(job);
		}
	}

	/**
	 * 受理一次抽取作业（async：模型可用性经 `getCatalog()` 现读）。
	 *
	 * 校验顺序：方案规范化 → 是否有 running 作业 → 文件解析（工作区边界 /
	 * 符号链接 / 大小 / 非空）→ 模型门 → 建作业并后台执行。
	 */
	async function start(input = {}) {
		if (!isPlainObject(input)) {
			return fail("invalid-selection", "开始抽取需要传入对象");
		}
		const baseSchema = normalizeExtractSchema(input.schema);
		if (!baseSchema.ok) {
			if (input.schema === undefined || input.schema === null) {
				return fail("invalid-schema", "请先选择或编辑一个抽取方案");
			}
			return fail(baseSchema.reason, baseSchema.message);
		}
		let schema = baseSchema.schema;
		const extra = typeof input.instruction === "string" ? input.instruction.trim() : "";
		if (extra !== "") {
			const merged = normalizeExtractSchema({
				...schema,
				instruction: [schema.instruction, extra].filter((part) => part !== "").join("\n"),
			});
			if (!merged.ok) return fail(merged.reason, merged.message);
			schema = merged.schema;
		}
		if (activeJob() !== undefined) {
			return fail("busy", "已有一个资料抽取任务正在运行，请等待完成或先取消后再开始新的任务。");
		}
		const resolved = resolveExtractionFiles({ workspaceDir: input.workspaceDir, paths: input.paths });
		if (!resolved.ok) return resolved;

		let modelKey;
		try {
			modelKey = deps.getModelKey?.();
		} catch (error) {
			modelKey = undefined;
			deps.reportError?.(`读取当前模型失败：${errorText(error)}`);
		}
		if (typeof modelKey !== "string" || modelKey.trim() === "") {
			return fail("no-model", "还没有选择模型，无法开始资料抽取。请先到设置里选择一个可用模型后再试。");
		}
		let catalog;
		try {
			catalog = await deps.getCatalog();
		} catch (error) {
			return fail(
				"catalog-error",
				`读取模型目录失败：${errorText(error)}。请到设置里检查模型配置后重试。`,
			);
		}
		if (typeof catalog?.isUsable !== "function" || !catalog.isUsable(modelKey)) {
			return fail(
				"model-unavailable",
				`模型「${modelKey}」当前不可用（不存在，或服务商还没配 API Key）。请到设置里检查后重选模型。`,
			);
		}
		// 等待 getCatalog 期间可能有另一个 start 抢先建了作业：再确认一次。
		if (activeJob() !== undefined) {
			return fail("busy", "已有一个资料抽取任务正在运行，请等待完成或先取消后再开始新的任务。");
		}

		const id = `extract-${++sequence}`;
		const job = {
			id,
			workspaceDir: input.workspaceDir,
			schema,
			createdAt: nowMs(),
			status: "running",
			cancelled: false,
			abort: undefined,
			files: resolved.files.map((file, index) => ({
				index,
				relPath: file.relPath,
				absPath: file.absPath,
				name: file.name,
				ext: file.ext,
				size: file.size,
				mtimeMs: file.mtimeMs,
				status: "queued",
				included: true,
				cells: emptyCells(schema),
				analyzed: false,
			})),
		};
		jobs.set(id, job);
		evictOldJobs();
		emitJob(job);
		void Promise.resolve()
			.then(() => runJob(job, catalog, modelKey))
			.catch((error) => {
				deps.reportError?.(`资料抽取作业 ${id} 调度失败：${errorText(error)}`);
			});
		return { ok: true, jobId: id, job: publicJob(job) };
	}

	/**
	 * 取消一次抽取任务：置取消标记并 abort 当前宿主；已完成的行仍可编辑 / 导出。
	 */
	function cancel(jobId) {
		if (typeof jobId !== "string" || jobId.trim() === "") {
			return fail("not-found", "缺少要取消的抽取任务编号。");
		}
		const job = jobs.get(jobId);
		if (job === undefined) {
			return fail("not-found", `找不到抽取任务：${jobId}（可能已被清理或从未开始）。`);
		}
		if (job.status !== "running") return { ok: true };
		if (job.cancelled) return { ok: true };
		job.cancelled = true;
		job.abort?.();
		return { ok: true };
	}

	/**
	 * 公开状态：`{ ok:true, job, jobs, activeJobId? }`。
	 * 指定 jobId 且不存在时 `job: null`（不抛）；缺省取 running 作业，其次最新的作业。
	 * 传入 `{ workspaceDir }` 时按工作区隔离，别的工作区的作业不返回。
	 */
	function getState(jobId, options = {}) {
		const active = activeJob();
		const scoped =
			typeof options === "object" &&
			options !== null &&
			typeof options.workspaceDir === "string" &&
			options.workspaceDir !== ""
				? resolve(options.workspaceDir)
				: undefined;
		const inScope = (job) => scoped === undefined || resolve(job.workspaceDir) === scoped;
		let target;
		if (typeof jobId === "string" && jobId !== "") {
			const found = jobs.get(jobId);
			target = found !== undefined && inScope(found) ? found : undefined;
		} else if (active !== undefined && inScope(active)) {
			target = active;
		} else {
			const all = [...jobs.values()].filter(inScope);
			target = all.length > 0 ? all[all.length - 1] : undefined;
		}
		const summaries = [...jobs.values()].filter(inScope).reverse().map(jobSummary);
		const result = {
			ok: true,
			job: target === undefined ? null : publicJob(target),
			jobs: summaries,
		};
		if (active !== undefined && inScope(active)) result.activeJobId = active.id;
		return result;
	}

	function findJob(jobId) {
		if (typeof jobId !== "string" || jobId.trim() === "") {
			return fail("not-found", "缺少抽取任务编号。");
		}
		const job = jobs.get(jobId);
		if (job === undefined) {
			return fail("not-found", `找不到抽取任务：${jobId}（可能已被清理或从未开始）。`);
		}
		return { ok: true, job };
	}

	function findRow(job, rowIndex) {
		if (!Number.isInteger(rowIndex) || rowIndex < 0 || rowIndex >= job.files.length) {
			return fail("invalid-row", `行号不合法：${JSON.stringify(rowIndex)}（有效范围 0–${job.files.length - 1}）`);
		}
		return { ok: true, file: job.files[rowIndex] };
	}

	/**
	 * 手动修改一个单元格：仅在作业非 running 时允许；值 trim 并截断到 2000 字，
	 * 状态置 `edited`，保留原文引文。返回最新公开状态。
	 */
	function updateCell(input = {}) {
		if (!isPlainObject(input)) return fail("invalid-row", "修改单元格需要传入对象");
		const found = findJob(input.jobId);
		if (!found.ok) return found;
		const job = found.job;
		if (job.status === "running") {
			return fail("busy", "抽取任务仍在运行，请等待完成或取消后再修改表格。");
		}
		const row = findRow(job, input.rowIndex);
		if (!row.ok) return row;
		const fieldKey = typeof input.fieldKey === "string" ? input.fieldKey : "";
		const field = job.schema.fields.find((entry) => entry.key === fieldKey);
		if (field === undefined) {
			return fail("invalid-field", `字段不存在：${JSON.stringify(input.fieldKey ?? "")}`);
		}
		const rawValue = typeof input.value === "string" ? input.value : String(input.value ?? "");
		const normalized = rawValue.replace(/\r\n?/g, "\n").trim();
		const chars = Array.from(normalized);
		const truncated = chars.length > EXTRACT_MAX_VALUE_CHARS;
		const value = truncated ? chars.slice(0, EXTRACT_MAX_VALUE_CHARS).join("") : normalized;
		const existing = row.file.cells[fieldKey];
		const cell = {
			value,
			status: "edited",
			evidence: typeof existing?.evidence === "string" ? existing.evidence : "",
			message: truncated
				? `已手动修改（超过 ${EXTRACT_MAX_VALUE_CHARS} 字符，已截断为前 ${EXTRACT_MAX_VALUE_CHARS} 字符）`
				: "已手动修改",
		};
		row.file.cells[fieldKey] = cell;
		row.file.analyzed = true;
		emitFile(job, row.file);
		emitJob(job);
		return { ok: true, job: publicJob(job) };
	}

	/** 勾选 / 取消勾选一行是否纳入导出。 */
	function setIncluded(input = {}) {
		if (!isPlainObject(input)) return fail("invalid-row", "设置纳入状态需要传入对象");
		const found = findJob(input.jobId);
		if (!found.ok) return found;
		const job = found.job;
		const row = findRow(job, input.rowIndex);
		if (!row.ok) return row;
		row.file.included = input.included !== false;
		emitFile(job, row.file);
		emitJob(job);
		return { ok: true, job: publicJob(job) };
	}

	function cellsToValues(cells, schema) {
		const values = {};
		for (const field of schema.fields) {
			const cell = isPlainObject(cells) ? cells[field.key] : undefined;
			values[field.key] = typeof cell?.value === "string" ? cell.value : "";
		}
		return values;
	}

	/**
	 * 把作业结果导出为 CSV / XLSX 到工作区 `抽取结果/`（可用 `outputDir` 覆盖）。
	 *
	 * 只导出 `included !== false` 的行；先校验目录与文件名，再以 `wx` 排他写，
	 * 失败清理半成品、绝不覆盖已有文件；审计只记相对路径、行数与字节数。
	 */
	async function exportResult(input = {}) {
		if (!isPlainObject(input)) return fail("invalid-export", "导出需要传入对象");
		const found = findJob(input.jobId);
		if (!found.ok) return found;
		const job = found.job;
		if (job.status === "running") {
			return fail("busy", "抽取任务仍在运行，请等待完成或取消后再导出。");
		}
		const rawFormat = input.format === undefined || input.format === null || input.format === "" ? "csv" : input.format;
		if (rawFormat !== "csv" && rawFormat !== "xlsx") {
			return fail("invalid-export", `导出格式不支持：${JSON.stringify(rawFormat)}（可选 csv / xlsx）`);
		}
		const rows = job.files
			.filter((file) => file.included !== false)
			.map((file) => ({
				fileName: file.name,
				values: cellsToValues(file.cells, job.schema),
			}));
		if (rows.length === 0) {
			return fail("empty-selection", "没有可导出的行（请至少勾选一份文档）。");
		}

		let rootReal;
		try {
			rootReal = realpathSync(resolve(job.workspaceDir));
		} catch (error) {
			return fail("io-error", `无法解析工作区目录：${errorText(error)}`);
		}
		const output = resolveExportDir(rootReal, input.outputDir);
		if (!output.ok) return output;
		const ensured = ensureExportDir(output);
		if (!ensured.ok) return ensured;

		let data;
		let ext;
		try {
			if (rawFormat === "xlsx") {
				data = await renderExtractXlsx({ schema: job.schema, rows });
				ext = "xlsx";
			} else {
				data = renderExtractCsv({ schema: job.schema, rows });
				ext = "csv";
			}
		} catch (error) {
			return fail("invalid-export", `渲染导出文件失败：${errorText(error)}`);
		}
		const bytes = typeof data === "string" ? Buffer.byteLength(data, "utf8") : data.length;
		const taken = new Set(existingFileNames(output.absPath));
		let fileName;
		try {
			fileName = buildExportFileName({
				schemaName: job.schema.name,
				ext,
				now: nowMs(),
				taken,
			});
		} catch (error) {
			return fail("invalid-export", errorText(error));
		}
		const finalPath = join(output.absPath, fileName);
		if (!isInside(caseFold(output.rootReal), caseFold(finalPath))) {
			return fail("outside-workspace", `导出文件不在工作区内：${fileName}`);
		}
		try {
			writeFileSync(finalPath, data, { flag: "wx" });
		} catch (error) {
			if (error?.code === "EEXIST") {
				return fail("already-exists", `导出文件「${fileName}」已存在，未覆盖；请重试。`);
			}
			// `wx` 已保证不会碰到已有文件；非 EEXIST 的失败若已建出半成品，清理掉。
			try {
				unlinkSync(finalPath);
			} catch {
				/* 清理失败不影响主错误 */
			}
			return fail("io-error", `写入「${fileName}」失败：${errorText(error)}；未保留半成品。`);
		}
		const relPath = `${output.relPath}/${fileName}`;
		audit("allowed", `抽取导出：${relPath}，${rows.length} 行，${bytes} 字节`);
		return { ok: true, fileName, relPath, bytes, rows: rows.length, format: rawFormat };
	}

	return {
		start,
		cancel,
		getState,
		updateCell,
		setIncluded,
		export: exportResult,
		exportResult,
	};
}

export {
	EXTRACT_DEFAULT_OUTPUT_DIR,
	EXTRACT_FILE_EXTENSIONS,
	EXTRACT_MAX_JOBS,
	EXTRACT_RUNNER_REASONS,
	EXTRACT_TIMEOUT_MS,
	createExtractRunner,
	errorMessage,
	formatExtractCounts,
	listExtractionFiles,
	publicFile,
	publicJob,
	resolveExportDir,
	resolveExtractionFiles,
};
