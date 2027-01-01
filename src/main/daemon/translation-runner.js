/**
 * 双语对照翻译台的执行器（#817）：选工作区文档 → 逐段一次性无工具翻译 →
 * 逐段编辑 / 重译 → 导出双语对照文档（不覆盖、不改原文档、失败不留半成品）。
 *
 * ## 为什么逐段双语对照
 *
 * 翻译结果如果只有整篇译文，用户无法核对原文，也看不出模型漏了哪一段。
 * 这里按段落编号发送、按 id 回收，模型漏掉或返回空文本的段落标 `missing`，
 * 绝不伪造；界面并排展示原文与译文，逐段可编辑或重译。
 *
 * ## .docx 双语导出
 *
 * 只在 `word/document.xml` 中为每个翻译段落的原段落之后**插入**一个克隆段落：
 * 克隆保留段落 / 运行属性，把首个 `<w:t>` 的文本设为译文、其余文本节点清空
 * （缺失写「（未翻译）」）；其余 XML 结构、段落顺序与 zip 条目内容保留。
 * 页眉页脚、批注、文本框与嵌入对象按 v1 边界原样保留。导出前按 sha256 复核
 * 源文件未变，避免译文与真实文件错位。
 */
import { createHash } from "node:crypto";
import {
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import JSZip from "jszip";
import { SessionHost } from "./session-host.js";
import { clipAuditDetail, writeAuditRecord } from "./audit.js";
import { listComparableFiles } from "./doc-compare-sources.js";
import {
	TRANSLATION_MAX_FILE_BYTES,
	TRANSLATION_MAX_FILES,
	TRANSLATION_MAX_INSTRUCTION,
	TRANSLATION_MAX_PARAGRAPHS,
	TRANSLATION_MAX_TEXT_CHARS,
	buildTranslationFileName,
	buildTranslationPrompt,
	normalizeTranslationGlossary,
	normalizeTranslationLanguage,
	parseTranslationOutput,
	renderBilingualMarkdown,
	splitTextParagraphs,
} from "./translation-core.js";
import { parseDocxBody } from "./redaction-runner.js";

const TRANSLATION_FILE_EXTENSIONS = Object.freeze([".docx", ".md", ".markdown", ".txt"]);

const TRANSLATION_MAX_JOBS = 10;

const TRANSLATION_DEFAULT_OUTPUT_DIR = "双语结果";

const TRANSLATION_TIMEOUT_MS = 120_000;

const TRANSLATION_MAX_PARAGRAPH_TEXT = 5000;

const DOCX_DOCUMENT_PART = "word/document.xml";

const TRANSLATION_RUNNER_REASONS = Object.freeze([
	"invalid-request",
	"invalid-language",
	"invalid-glossary",
	"invalid-term",
	"duplicate-term",
	"too-few-terms",
	"too-many-terms",
	"invalid-selection",
	"too-many",
	"duplicate",
	"unsupported-ext",
	"outside-workspace",
	"symlink",
	"missing",
	"too-large",
	"empty-file",
	"too-long",
	"too-many-paragraphs",
	"parse-failed",
	"read-failed",
	"busy",
	"not-found",
	"invalid-file",
	"invalid-paragraph",
	"invalid-text",
	"invalid-output-dir",
	"already-exists",
	"io-error",
	"changed",
	"nothing-to-export",
	"no-model",
	"model-unavailable",
	"catalog-error",
	"invalid-output",
	"translate-failed",
	"cancelled",
]);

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

function sha256(buffer) {
	return createHash("sha256").update(buffer).digest("hex");
}

/** 列出工作区内可翻译的文档（.docx/.md/.markdown/.txt）。 */
function listTranslationFiles(workspaceDir, options = {}) {
	const source = isPlainObject(options) ? options : {};
	return listComparableFiles(workspaceDir, {
		...source,
		extensions: TRANSLATION_FILE_EXTENSIONS,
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

/** 解析待翻译文件：1–10 份、≤20 MiB、非空、拒绝符号链接与越界。 */
function resolveTranslationFiles(options = {}) {
	const source = isPlainObject(options) ? options : {};
	const { workspaceDir, paths } = source;
	if (typeof workspaceDir !== "string" || workspaceDir.trim() === "") {
		return fail("invalid-selection", "缺少工作区目录，无法判断文件边界");
	}
	if (!Array.isArray(paths) || paths.length === 0) {
		return fail("invalid-selection", "待翻译文档列表不能为空");
	}
	if (paths.length > TRANSLATION_MAX_FILES) {
		return fail("too-many", `最多选择 ${TRANSLATION_MAX_FILES} 份文档（当前 ${paths.length} 份）`);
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
			return fail(checked.reason, `文件「${typeof raw === "string" ? raw : String(raw)}」：${checked.message}`);
		}
		const relPath = checked.path;
		const ext = extname(relPath).toLowerCase();
		if (!TRANSLATION_FILE_EXTENSIONS.includes(ext)) {
			const shown = ext === "" ? "无扩展名" : ext;
			return fail(
				"unsupported-ext",
				`文件「${relPath}」格式不支持（${shown}）。支持：${TRANSLATION_FILE_EXTENSIONS.join(" / ")}`,
			);
		}
		if (seen.has(relPath)) return fail("duplicate", `文件「${relPath}」重复选择`);
		seen.add(relPath);

		const target = resolve(root, relPath);
		const relNative = relative(root, target);
		if (relNative === "" || relNative === ".." || relNative.startsWith(`..${sep}`) || isAbsolute(relNative)) {
			return fail("outside-workspace", `文件不在工作区内：${relPath}`);
		}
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
			if (entry.isSymbolicLink()) return fail("symlink", `路径包含符号链接，已拒绝：${relPath}`);
		}
		let info;
		try {
			info = statSync(target);
		} catch (error) {
			return mapFsFailure(error, relPath);
		}
		if (!info.isFile()) return fail("invalid-selection", `路径不是普通文件：${relPath}`);
		if (info.size > TRANSLATION_MAX_FILE_BYTES) {
			return fail(
				"too-large",
				`文件超过 ${TRANSLATION_MAX_FILE_BYTES} 字节上限：${relPath}（${info.size} 字节）`,
			);
		}
		if (info.size === 0) return fail("empty-file", `文件为空，无法翻译：${relPath}`);
		let realTarget;
		try {
			realTarget = realpathSync(target);
		} catch (error) {
			return mapFsFailure(error, relPath);
		}
		if (!isInside(caseFold(realRoot), caseFold(realTarget))) {
			return fail("outside-workspace", `文件不在工作区内：${relPath}`);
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

/* ── 源文件读取与段落提取 ────────────────────────────────────────── */

function checkParagraphLimits(relPath, paragraphs) {
	if (paragraphs.length === 0) {
		return fail("empty-file", `文件「${relPath}」没有可供翻译的文本内容。`);
	}
	if (paragraphs.length > TRANSLATION_MAX_PARAGRAPHS) {
		return fail(
			"too-many-paragraphs",
			`文件「${relPath}」共 ${paragraphs.length} 段，超过单份 ${TRANSLATION_MAX_PARAGRAPHS} 段上限；请拆分文档后再翻译。`,
		);
	}
	let chars = 0;
	for (const paragraph of paragraphs) chars += paragraph.length;
	if (chars > TRANSLATION_MAX_TEXT_CHARS) {
		return fail(
			"too-long",
			`文件「${relPath}」正文共 ${chars} 字符，超过单份 ${TRANSLATION_MAX_TEXT_CHARS} 字符上限；请拆分文档后再翻译。`,
		);
	}
	return { ok: true };
}

/**
 * 读取源文件并拆出翻译段落。`kind:"text"` 返回文本段落；`kind:"docx"` 返回
 * 正文非空段落及其在原段落序列中的下标（导出时按它插入译段落）。不截断：
 * 超过字符 / 段数上限直接失败，避免静默漏译。
 */
async function loadSource(file) {
	let buffer;
	try {
		buffer = readFileSync(file.absPath);
	} catch (error) {
		const mapped = mapFsFailure(error, file.relPath);
		return mapped;
	}
	const digest = sha256(buffer);
	if (file.ext === ".docx") {
		let zip;
		try {
			zip = await JSZip.loadAsync(buffer);
		} catch (error) {
			return fail("parse-failed", `文件「${file.relPath}」不是有效的 .docx（无法打开压缩包）：${errorText(error)}`);
		}
		const part = zip.file(DOCX_DOCUMENT_PART);
		if (part === null) {
			return fail("parse-failed", `文件「${file.relPath}」缺少 word/document.xml，无法读取正文。`);
		}
		let xml;
		try {
			xml = await part.async("string");
		} catch (error) {
			return fail("parse-failed", `读取「${file.relPath}」正文失败：${errorText(error)}`);
		}
		const parsed = parseDocxBody(xml);
		const paragraphs = [];
		const docIndexes = [];
		for (let index = 0; index < parsed.paragraphs.length; index += 1) {
			const text = parsed.paragraphs[index].text.trim();
			if (text === "") continue;
			paragraphs.push(text);
			docIndexes.push(index);
		}
		const limits = checkParagraphLimits(file.relPath, paragraphs);
		if (!limits.ok) return limits;
		return { ok: true, kind: "docx", buffer, xml, parsed, sha256: digest, paragraphs, docIndexes };
	}
	const text = buffer.toString("utf8").replace(/^\uFEFF/, "");
	const paragraphs = splitTextParagraphs(text, file.ext);
	const limits = checkParagraphLimits(file.relPath, paragraphs);
	if (!limits.ok) return limits;
	return { ok: true, kind: "text", buffer, text, sha256: digest, paragraphs, docIndexes: [] };
}

/* ── .docx 双语导出 ──────────────────────────────────────────────── */

const DOCX_PARAGRAPH_RE = /<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g;
const DOCX_TEXT_NODE_RE = /<w:t(?:\s[^>]*)?(?:\/>|>([\s\S]*?)<\/w:t>)/g;

function encodeXml(text) {
	return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * 克隆一个段落 XML 作为译文段落：保留段落 / 运行属性，把首个 `<w:t>` 的文本设为
 * 译文、其余文本节点清空；没有文本节点时在 `</w:p>` 前补一个运行。
 */
function buildTranslationParagraphXml(paragraphXml, translation) {
	const value =
		typeof translation === "string" && translation.trim() !== "" ? translation.trim() : "（未翻译）";
	let replaced = false;
	const rewritten = paragraphXml.replace(DOCX_TEXT_NODE_RE, (raw, inner) => {
		if (inner === undefined) return raw;
		if (/\/>$/.test(raw)) return raw;
		const gt = raw.indexOf(">");
		let openTag = raw.slice(0, gt + 1);
		if (!replaced) {
			if (/\s/.test(value[0] ?? "") || /\s$/.test(value) || /\s/.test(value[value.length - 1] ?? "")) {
				if (!/xml:space=/.test(openTag)) openTag = openTag.replace(/>$/, ' xml:space="preserve">');
			}
			replaced = true;
			return `${openTag}${encodeXml(value)}</w:t>`;
		}
		return `${openTag}</w:t>`;
	});
	if (replaced) return rewritten;
	const run = `<w:r><w:t xml:space="preserve">${encodeXml(value)}</w:t></w:r>`;
	return rewritten.replace(/<\/w:p>\s*$/, `${run}</w:p>`);
}

/**
 * 把译段落插入原段落之后。`docIndexes` 为每条翻译段落在原文 XML 段落序列中的下标；
 * 长度与 `paragraphs` 不一致时拒绝导出（源文件结构与翻译时可能已不同）。
 */
function buildBilingualDocxXml(xml, paragraphs, docIndexes) {
	const spans = [];
	DOCX_PARAGRAPH_RE.lastIndex = 0;
	let match;
	while ((match = DOCX_PARAGRAPH_RE.exec(xml)) !== null) {
		spans.push({ start: match.index, end: match.index + match[0].length, xml: match[0] });
	}
	if (!Array.isArray(paragraphs) || !Array.isArray(docIndexes) || paragraphs.length !== docIndexes.length) {
		throw new Error("译文段落与原文段落映射不一致");
	}
	const inserts = new Map();
	for (let index = 0; index < paragraphs.length; index += 1) {
		const docIndex = docIndexes[index];
		if (!Number.isInteger(docIndex) || docIndex < 0 || docIndex >= spans.length) {
			throw new Error("译文段落无法对应到原文段落");
		}
		const span = spans[docIndex];
		const insertXml = buildTranslationParagraphXml(span.xml, paragraphs[index].translation);
		inserts.set(span.end, `${inserts.get(span.end) ?? ""}${insertXml}`);
	}
	let output = "";
	let cursor = 0;
	for (const span of spans) {
		output += xml.slice(cursor, span.end);
		const inserted = inserts.get(span.end);
		if (inserted !== undefined) output += inserted;
		cursor = span.end;
	}
	output += xml.slice(cursor);
	return output;
}

/* ── 导出目录与事务辅助 ──────────────────────────────────────────── */

function tryLstat(path) {
	try {
		return { ok: true, stat: lstatSync(path) };
	} catch (error) {
		if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return { ok: true, stat: undefined };
		return { ok: false, error };
	}
}

function resolveOutputDir(rootReal, rawOutputDir) {
	const raw =
		typeof rawOutputDir === "string" && rawOutputDir.trim() !== ""
			? rawOutputDir.trim()
			: TRANSLATION_DEFAULT_OUTPUT_DIR;
	if (raw.includes("\0")) return fail("invalid-output-dir", "输出目录不能包含 NUL 字符");
	if (isAbsolute(raw)) {
		return fail(
			"outside-workspace",
			`输出目录必须是工作区内的相对路径（默认 ${TRANSLATION_DEFAULT_OUTPUT_DIR}）`,
		);
	}
	const segments = raw
		.replace(/\\/g, "/")
		.split("/")
		.filter((segment) => segment !== "" && segment !== ".");
	if (segments.length === 0 || segments.some((segment) => segment === "..")) {
		return fail(
			"outside-workspace",
			`输出目录不能指向工作区之外，也不能是工作区根目录本身；请填写一个子目录（默认 ${TRANSLATION_DEFAULT_OUTPUT_DIR}）`,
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
		if (!probe.ok) return fail("io-error", `无法检查输出目录 ${raw}：${errorText(probe.error)}`);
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
	return { ok: true, rootReal, absPath: absolute, relPath: segments.join("/"), segments, exists };
}

function ensureOutputDir(output) {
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
		if (!probe.ok) return fail("io-error", `无法检查输出目录：${errorText(probe.error)}`);
		if (probe.stat === undefined) return fail("io-error", `输出目录创建后仍不存在：${output.relPath}`);
		if (probe.stat.isSymbolicLink()) {
			return fail("symlink", `输出目录路径中的「${segment}」是符号链接，已拒绝：${output.relPath}`);
		}
		if (!probe.stat.isDirectory()) return fail("invalid-output-dir", `输出目录不是目录：${output.relPath}`);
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

function existingFileNames(dirPath) {
	try {
		return readdirSync(dirPath);
	} catch {
		return [];
	}
}

/* ── 状态投影 ───────────────────────────────────────────────────── */

function paragraphCounts(paragraphs) {
	const list = Array.isArray(paragraphs) ? paragraphs : [];
	let translated = 0;
	let missing = 0;
	for (const paragraph of list) {
		if (paragraph?.status === "done" && typeof paragraph.translation === "string" && paragraph.translation.trim() !== "") {
			translated += 1;
		} else {
			missing += 1;
		}
	}
	return { total: list.length, translated, missing };
}

function formatCounts(files) {
	const counts = {
		total: files.length,
		done: 0,
		failed: 0,
		cancelled: 0,
		running: 0,
		queued: 0,
		paragraphs: { total: 0, translated: 0, missing: 0 },
	};
	for (const file of files) {
		if (file.status === "done") counts.done += 1;
		else if (file.status === "failed") counts.failed += 1;
		else if (file.status === "cancelled") counts.cancelled += 1;
		else if (file.status === "running") counts.running += 1;
		else counts.queued += 1;
		const paragraph = paragraphCounts(file.paragraphs);
		counts.paragraphs.total += paragraph.total;
		counts.paragraphs.translated += paragraph.translated;
		counts.paragraphs.missing += paragraph.missing;
	}
	return counts;
}

function publicFile(file) {
	const paragraphs = Array.isArray(file.paragraphs)
		? file.paragraphs.map((paragraph) => ({
				id: paragraph.id,
				source: paragraph.source,
				translation: paragraph.translation,
				status: paragraph.status,
			}))
		: [];
	const result = {
		index: file.index,
		relPath: file.relPath,
		name: file.name,
		ext: file.ext,
		size: file.size,
		status: file.status,
		paragraphs,
		counts: paragraphCounts(paragraphs),
	};
	if (typeof file.error === "string" && file.error !== "") result.error = file.error;
	return result;
}

function publicGlossary(glossary) {
	if (glossary === null || glossary === undefined) return null;
	return {
		name: glossary.name,
		entryCount: Array.isArray(glossary.entries) ? glossary.entries.length : 0,
	};
}

function publicJob(job) {
	return {
		id: job.id,
		targetLanguage: job.targetLanguage,
		sourceLanguage: job.sourceLanguage,
		glossary: publicGlossary(job.glossary),
		instruction: job.instruction,
		createdAt: job.createdAt,
		status: job.status,
		counts: formatCounts(job.files),
		files: job.files.map(publicFile),
	};
}

function jobSummary(job) {
	return {
		id: job.id,
		targetLanguage: job.targetLanguage,
		glossary: publicGlossary(job.glossary),
		createdAt: job.createdAt,
		status: job.status,
		counts: formatCounts(job.files),
	};
}

/* ── 执行器 ───────────────────────────────────────────────────────── */

function createTranslationRunner(deps = {}) {
	const jobs = new Map();
	let sequence = 0;

	function nowMs() {
		return resolveNowValue(deps.now);
	}

	function resolveTimeoutMs() {
		const raw = typeof deps.timeoutMs === "function" ? deps.timeoutMs() : deps.timeoutMs;
		return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : TRANSLATION_TIMEOUT_MS;
	}

	function emit(event) {
		try {
			deps.pushEvent?.(event);
		} catch (error) {
			deps.reportError?.(`翻译事件推送失败（${event.type}）：${errorText(error)}`);
		}
	}

	function emitFile(job, file) {
		emit({ type: "file", jobId: job.id, index: file.index, file: publicFile(file) });
	}

	function emitJob(job) {
		emit({ type: "job", jobId: job.id, status: job.status, counts: formatCounts(job.files) });
	}

	function audit(outcome, detail) {
		const record = { category: "file", outcome, detail: clipAuditDetail(detail) };
		try {
			if (typeof deps.audit === "function") deps.audit(record);
			else writeAuditRecord(record);
		} catch (error) {
			deps.reportError?.(`翻译审计写入失败：${errorText(error)}`);
		}
	}

	function activeJob() {
		for (const job of jobs.values()) {
			if (job.status === "running") return job;
		}
		return undefined;
	}

	function evictOldJobs() {
		if (jobs.size <= TRANSLATION_MAX_JOBS) return;
		for (const [id, job] of jobs) {
			if (jobs.size <= TRANSLATION_MAX_JOBS) break;
			if (job.status === "running") continue;
			jobs.delete(id);
		}
	}

	function cancelRemaining(job, fromIndex = 0) {
		for (let index = fromIndex; index < job.files.length; index += 1) {
			const file = job.files[index];
			if (file.status !== "queued" && file.status !== "running") continue;
			file.status = "cancelled";
			emitFile(job, file);
		}
	}

	async function resolveModel() {
		let modelKey;
		try {
			modelKey = deps.getModelKey?.();
		} catch (error) {
			modelKey = undefined;
			deps.reportError?.(`读取当前模型失败：${errorText(error)}`);
		}
		if (typeof modelKey !== "string" || modelKey.trim() === "") {
			return fail("no-model", "还没有选择模型，无法开始文档翻译。请先到设置里选择一个可用模型后再试。");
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
		return { ok: true, modelKey, catalog };
	}

	/**
	 * 在一次性无工具内存宿主里执行一次翻译请求。
	 *
	 * `ctx` 需要 `workspaceDir`、`catalog`、`modelKey`、`cancelled`、`abort` 字段；
	 * 返回 `{ status:"done", rawText }` / `{ status:"failed", error }` / `{ status:"cancelled" }`。
	 */
	async function executePrompt(ctx, prompt) {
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
					deps.reportError?.(`翻译取消失败：${errorText(error)}`);
				});
		};
		ctx.abort = abortHost;

		try {
			if (ctx.cancelled) return { status: "cancelled" };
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
				catalog: ctx.catalog,
				modelKey: ctx.modelKey,
				cwd: ctx.workspaceDir,
				isTempTask: deps.isTempCwd?.(ctx.workspaceDir) === true,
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
			host.markCompareRun?.(ctx.modelKey);

			if (ctx.cancelled) return { status: "cancelled" };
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

			if (ctx.cancelled) return { status: "cancelled" };
			if (timedOut) {
				return {
					status: "failed",
					error: `翻译超时（${formatDuration(timeoutMs)}上限），已中断。可以缩短文档内容或分批后重试。`,
				};
			}
			if (aborted) return { status: "cancelled" };
			if (hostError !== undefined) return { status: "failed", error: errorText(hostError) };
			if (lastDone === undefined) {
				return { status: "failed", error: "模型没有返回任何内容（没有助手消息），无法生成译文。" };
			}
			const rawText =
				typeof lastDone.text === "string" && lastDone.text !== "" ? lastDone.text : streamedText;
			return { status: "done", rawText };
		} catch (error) {
			return { status: "failed", error: errorText(error) };
		} finally {
			ctx.abort = undefined;
			if (host !== undefined) {
				try {
					host.dispose();
				} catch (error) {
					deps.reportError?.(`翻译宿主释放失败：${errorText(error)}`);
				}
			}
		}
	}

	async function runJob(job) {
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

				const loaded = await loadSource(file);
				if (job.cancelled) {
					file.status = "cancelled";
					emitFile(job, file);
					emitJob(job);
					continue;
				}
				if (!loaded.ok) {
					file.status = "failed";
					file.error = loaded.message;
					emitFile(job, file);
					emitJob(job);
					continue;
				}
				file.sha256 = loaded.sha256;
				file.docIndexes = loaded.docIndexes;
				const promptResult = buildTranslationPrompt({
					docName: file.name,
					ext: file.ext,
					paragraphs: loaded.paragraphs,
					targetLanguage: job.targetLanguage,
					sourceLanguage: job.sourceLanguage,
					glossary: job.glossary ?? undefined,
					instruction: job.instruction,
					maxChars: TRANSLATION_MAX_TEXT_CHARS,
				});
				if (!promptResult.ok) {
					file.status = "failed";
					file.error = promptResult.message;
					emitFile(job, file);
					emitJob(job);
					continue;
				}
				const outcome = await executePrompt(job, promptResult.prompt);
				if (outcome.status === "cancelled") {
					file.status = "cancelled";
				} else if (outcome.status === "failed") {
					file.status = "failed";
					file.error = outcome.error;
				} else {
					const parsed = parseTranslationOutput(outcome.rawText, { paragraphs: loaded.paragraphs });
					if (!parsed.ok) {
						file.status = "failed";
						file.error = parsed.message;
					} else {
						file.paragraphs = parsed.paragraphs.map((paragraph) => ({
							id: paragraph.id,
							source: paragraph.source,
							translation: paragraph.translation,
							status: paragraph.status,
						}));
						file.status = "done";
						file.error = undefined;
					}
				}
				emitFile(job, file);
				emitJob(job);
			}
		} catch (error) {
			const message = errorText(error);
			deps.reportError?.(`翻译作业 ${job.id} 意外中止：${message}`);
			for (const file of job.files) {
				if (file.status !== "queued" && file.status !== "running") continue;
				file.status = job.cancelled ? "cancelled" : "failed";
				if (!job.cancelled) file.error = `翻译意外中止：${message}`;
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
	 * 受理一次翻译作业（async：模型可用性经 `getCatalog()` 现读）。
	 *
	 * 校验顺序：参数 → 语言 → 术语表 → 补充要求 → 单 running 检查 → 文件解析 → 模型门 → 建作业。
	 */
	async function start(input = {}) {
		if (!isPlainObject(input)) return fail("invalid-request", "开始翻译需要传入对象");
		const target = normalizeTranslationLanguage(input.targetLanguage);
		if (!target.ok) return target;
		const sourceCode =
			input.sourceLanguage === undefined || input.sourceLanguage === "" ? "auto" : input.sourceLanguage;
		const sourceLang = normalizeTranslationLanguage(sourceCode, { allowAuto: true });
		if (!sourceLang.ok) return sourceLang;
		let glossary = null;
		if (input.glossary !== undefined && input.glossary !== null) {
			if (!isPlainObject(input.glossary)) return fail("invalid-glossary", "术语表必须是对象");
			const normalized = normalizeTranslationGlossary(input.glossary);
			if (!normalized.ok) return normalized;
			glossary = normalized.glossary;
		}
		if (input.instruction !== undefined && typeof input.instruction !== "string") {
			return fail("invalid-request", "补充要求必须是字符串");
		}
		const instruction = typeof input.instruction === "string" ? input.instruction.trim() : "";
		if (instruction.length > TRANSLATION_MAX_INSTRUCTION) {
			return fail("invalid-request", `补充要求超过 ${TRANSLATION_MAX_INSTRUCTION} 字符`);
		}
		if (activeJob() !== undefined) {
			return fail("busy", "已有一个翻译任务正在运行，请等待完成或先取消后再开始新的任务。");
		}
		const resolved = resolveTranslationFiles({ workspaceDir: input.workspaceDir, paths: input.paths });
		if (!resolved.ok) return resolved;

		const model = await resolveModel();
		if (!model.ok) return model;
		// 等待 getCatalog 期间可能有另一个 start 抢先建了作业：再确认一次。
		if (activeJob() !== undefined) {
			return fail("busy", "已有一个翻译任务正在运行，请等待完成或先取消后再开始新的任务。");
		}

		const id = `translate-${++sequence}`;
		const job = {
			id,
			workspaceDir: input.workspaceDir,
			targetLanguage: target.code,
			sourceLanguage: sourceLang.code,
			glossary,
			instruction,
			createdAt: nowMs(),
			status: "running",
			cancelled: false,
			abort: undefined,
			catalog: model.catalog,
			modelKey: model.modelKey,
			retranslating: false,
			files: resolved.files.map((file, index) => ({
				index,
				relPath: file.relPath,
				absPath: file.absPath,
				name: file.name,
				ext: file.ext,
				size: file.size,
				mtimeMs: file.mtimeMs,
				status: "queued",
				paragraphs: [],
				sha256: undefined,
				docIndexes: [],
			})),
		};
		jobs.set(id, job);
		evictOldJobs();
		emitJob(job);
		void Promise.resolve()
			.then(() => runJob(job))
			.catch((error) => {
				deps.reportError?.(`翻译作业 ${id} 调度失败：${errorText(error)}`);
			});
		return { ok: true, jobId: id, job: publicJob(job) };
	}

	/** 取消一次翻译作业：置取消标记并 abort 当前宿主；已完成文档仍可编辑 / 重译与导出。 */
	function cancel(jobId) {
		if (typeof jobId !== "string" || jobId.trim() === "") {
			return fail("not-found", "缺少要取消的翻译任务编号。");
		}
		const job = jobs.get(jobId);
		if (job === undefined) return fail("not-found", `找不到翻译任务：${jobId}（可能已被清理或从未开始）。`);
		if (job.status !== "running") return { ok: true };
		if (job.cancelled) return { ok: true };
		job.cancelled = true;
		job.abort?.();
		return { ok: true };
	}

	/**
	 * 公开状态：`{ ok:true, job, jobs, activeJobId? }`。
	 * 指定 jobId 且不存在（或不属于当前工作区）时 `job: null`（不抛）；
	 * 缺省取 running 作业，其次最新的作业。传入 `{ workspaceDir }` 时按工作区隔离。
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
		if (typeof jobId !== "string" || jobId.trim() === "") return fail("not-found", "缺少翻译任务编号。");
		const job = jobs.get(jobId);
		if (job === undefined) {
			return fail("not-found", `找不到翻译任务：${jobId}（可能已被清理或从未开始）。`);
		}
		return { ok: true, job };
	}

	function findParagraph(job, fileIndex, paragraphId) {
		const file = job.files[fileIndex];
		const paragraph = file.paragraphs.find((item) => item.id === paragraphId);
		return { file, paragraph };
	}

	function resolveEditableParagraph(input, actionLabel) {
		if (!isPlainObject(input)) return fail("invalid-request", `${actionLabel}需要传入对象`);
		const found = findJob(input.jobId);
		if (!found.ok) return found;
		const job = found.job;
		if (job.status === "running") {
			return fail("busy", "翻译任务仍在运行，请等待完成或取消后再修改译文。");
		}
		if (job.retranslating) return fail("busy", "正在重译一个段落，请稍候再试。");
		const fileIndex = input.fileIndex;
		if (!Number.isInteger(fileIndex) || fileIndex < 0 || fileIndex >= job.files.length) {
			return fail("invalid-file", `文档序号不合法：${JSON.stringify(fileIndex)}`);
		}
		const file = job.files[fileIndex];
		if (file.status !== "done" || file.paragraphs.length === 0) {
			return fail("invalid-file", `文档「${file.relPath}」没有可编辑的译文段落。`);
		}
		const paragraphId = input.paragraphId;
		if (!Number.isInteger(paragraphId) || paragraphId < 1 || paragraphId > file.paragraphs.length) {
			return fail("invalid-paragraph", `段落编号不合法：${JSON.stringify(paragraphId)}`);
		}
		const paragraph = file.paragraphs[paragraphId - 1];
		return { ok: true, job, file, paragraph };
	}

	/** 保存用户手动编辑的译文：空文本置回 missing；不调模型。 */
	function updateParagraphTranslation(input = {}) {
		const resolved = resolveEditableParagraph(input, "保存译文");
		if (!resolved.ok) return resolved;
		if (typeof input.text !== "string") return fail("invalid-text", "译文必须是字符串");
		const text = input.text.trim();
		if (Array.from(text).length > TRANSLATION_MAX_PARAGRAPH_TEXT) {
			return fail("invalid-text", `译文不能超过 ${TRANSLATION_MAX_PARAGRAPH_TEXT} 字符`);
		}
		const { job, file, paragraph } = resolved;
		if (text === "") {
			paragraph.translation = "";
			paragraph.status = "missing";
		} else {
			paragraph.translation = text;
			paragraph.status = "done";
		}
		emitFile(job, file);
		emitJob(job);
		return { ok: true, job: publicJob(job) };
	}

	/** 只重译一个段落：重新校验模型，成功才覆盖该段，失败保留原值。 */
	async function retranslateParagraph(input = {}) {
		const resolved = resolveEditableParagraph(input, "重译本段");
		if (!resolved.ok) return resolved;
		const { job, file, paragraph } = resolved;
		const model = await resolveModel();
		if (!model.ok) return model;
		job.retranslating = true;
		try {
			const promptResult = buildTranslationPrompt({
				docName: file.name,
				ext: file.ext,
				paragraphs: [paragraph.source],
				targetLanguage: job.targetLanguage,
				sourceLanguage: job.sourceLanguage,
				glossary: job.glossary ?? undefined,
				instruction: job.instruction,
				maxChars: TRANSLATION_MAX_TEXT_CHARS,
			});
			if (!promptResult.ok) return promptResult;
			const ctx = {
				workspaceDir: job.workspaceDir,
				catalog: model.catalog,
				modelKey: model.modelKey,
				cancelled: false,
				abort: undefined,
			};
			const outcome = await executePrompt(ctx, promptResult.prompt);
			if (outcome.status === "cancelled") return fail("cancelled", "重译已取消，原译文保持不变。");
			if (outcome.status === "failed") return fail("translate-failed", outcome.error);
			const parsed = parseTranslationOutput(outcome.rawText, { paragraphs: [paragraph.source] });
			if (!parsed.ok) return fail(parsed.reason, parsed.message);
			if (parsed.paragraphs[0].status !== "done") {
				return fail("invalid-output", "模型没有返回该段落的译文，原译文保持不变。");
			}
			paragraph.translation = parsed.paragraphs[0].translation;
			paragraph.status = "done";
			emitFile(job, file);
			emitJob(job);
			return { ok: true, job: publicJob(job) };
		} finally {
			job.retranslating = false;
		}
	}

	/**
	 * 导出双语文档到工作区（默认 `双语结果/`）。
	 *
	 * 先完成全部源文件哈希复核与输出字节准备（任何一份失败都不写盘），再 `wx`
	 * 排他写；重名追加编号、不覆盖；写入中途失败清理本次已写文件不留半成品。
	 */
	async function exportReport(input = {}) {
		if (!isPlainObject(input)) return fail("invalid-request", "导出需要传入对象");
		const found = findJob(input.jobId);
		if (!found.ok) return found;
		const job = found.job;
		if (job.status === "running") {
			return fail("busy", "翻译任务仍在运行，请等待完成或取消后再导出双语文档。");
		}
		const doneFiles = job.files.filter((file) => file.status === "done");
		if (doneFiles.length === 0) {
			return fail("nothing-to-export", "没有成功翻译的文档可供导出。");
		}
		let rootReal;
		try {
			rootReal = realpathSync(resolve(job.workspaceDir));
		} catch (error) {
			return fail("io-error", `无法解析工作区目录：${errorText(error)}`);
		}
		const output = resolveOutputDir(rootReal, input.outputDir);
		if (!output.ok) return output;
		const now = nowMs();

		const prepared = [];
		for (const file of doneFiles) {
			const loaded = await loadSource(file);
			if (!loaded.ok) return loaded;
			if (loaded.sha256 !== file.sha256) {
				return fail("changed", `文件「${file.relPath}」在翻译后发生变化，请重新翻译后再导出。`);
			}
			let outputBuffer;
			if (loaded.kind === "docx") {
				let newXml;
				try {
					newXml = buildBilingualDocxXml(loaded.xml, file.paragraphs, file.docIndexes);
				} catch (error) {
					return fail("parse-failed", `生成「${file.relPath}」双语正文失败：${errorText(error)}`);
				}
				try {
					const zip = await JSZip.loadAsync(loaded.buffer);
					zip.file(DOCX_DOCUMENT_PART, newXml);
					outputBuffer = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
				} catch (error) {
					return fail("io-error", `生成「${file.relPath}」双语文档失败：${errorText(error)}`);
				}
			} else {
				const markdown = renderBilingualMarkdown({
					documentName: file.name,
					targetLanguage: job.targetLanguage,
					paragraphs: file.paragraphs,
					now,
				});
				outputBuffer = Buffer.from(markdown, "utf8");
			}
			prepared.push({
				file,
				buffer: outputBuffer,
				counts: paragraphCounts(file.paragraphs),
			});
		}

		const ensured = ensureOutputDir(output);
		if (!ensured.ok) return ensured;
		const taken = new Set(existingFileNames(output.absPath).map((name) => String(name).toLowerCase()));
		const exports = [];
		for (const item of prepared) {
			const fileName = buildTranslationFileName({
				originalName: item.file.name,
				now,
				taken: (candidate) => taken.has(String(candidate).toLowerCase()),
			});
			taken.add(fileName.toLowerCase());
			exports.push({ ...item, fileName, relPath: `${output.relPath}/${fileName}` });
		}
		const written = [];
		let totalBytes = 0;
		let totalParagraphs = 0;
		let translated = 0;
		let missing = 0;
		try {
			for (const item of exports) {
				const finalPath = join(output.absPath, item.fileName);
				if (!isInside(caseFold(output.rootReal), caseFold(finalPath))) {
					throw Object.assign(new Error(`导出文件不在工作区内：${item.fileName}`), { code: "OUTSIDE" });
				}
				try {
					writeFileSync(finalPath, item.buffer, { flag: "wx" });
				} catch (error) {
					if (error?.code === "EEXIST") {
						const existsError = new Error(`目标文件「${item.fileName}」已存在，未覆盖；请重试。`);
						existsError.code = "EEXIST";
						throw existsError;
					}
					throw error;
				}
				written.push(finalPath);
				totalBytes += item.buffer.length;
				totalParagraphs += item.counts.total;
				translated += item.counts.translated;
				missing += item.counts.missing;
			}
		} catch (error) {
			for (const path of written) {
				try {
					unlinkSync(path);
				} catch {
					/* 清理失败不影响主错误 */
				}
			}
			if (error?.code === "EEXIST") return fail("already-exists", errorText(error));
			if (error?.code === "OUTSIDE") return fail("outside-workspace", errorText(error));
			return fail("io-error", `写入双语文档失败：${errorText(error)}；未保留半成品。`);
		}
		const files = exports.map((item) => ({
			fileName: item.fileName,
			relPath: item.relPath,
			bytes: item.buffer.length,
		}));
		const detail = `双语导出：${output.relPath}，${files.length} 份文档，${translated} 段已翻译，${totalBytes} 字节`;
		audit("allowed", detail);
		return {
			ok: true,
			files,
			documents: files.length,
			paragraphs: totalParagraphs,
			translated,
			missing,
			bytes: totalBytes,
		};
	}

	return {
		start,
		cancel,
		getState,
		updateParagraphTranslation,
		retranslateParagraph,
		exportReport,
		export: exportReport,
	};
}

export {
	TRANSLATION_DEFAULT_OUTPUT_DIR,
	TRANSLATION_FILE_EXTENSIONS,
	TRANSLATION_MAX_JOBS,
	TRANSLATION_RUNNER_REASONS,
	TRANSLATION_TIMEOUT_MS,
	buildBilingualDocxXml,
	createTranslationRunner,
	formatCounts,
	listTranslationFiles,
	publicFile,
	publicJob,
	resolveOutputDir,
	resolveTranslationFiles,
};
