/**
 * 脱敏工作台的执行器（#798）：本地顺序扫描工作区文档 → 逐条命中决策 →
 * 导出脱敏副本（不覆盖、不改原文档、失败不留半成品）。
 *
 * ## 为什么不调模型
 *
 * 脱敏是外发前的确定性隐私操作：没有模型也必须可用，且结果要能逐条解释。
 * 检测规则全在 `redaction-core.js`；本模块只负责读取文档、维护作业状态、
 * 记录脱敏 / 保留决策与事务式导出。整个过程不创建会话、不执行命令、不联网。
 *
 * ## .docx 的正文改写
 *
 * 只处理 `word/document.xml` 的正文段落与 `<w:t>` 文本节点：先按段落拼接文本
 * 扫描命中，再按偏移把 `redact` 命中回写到具体 run（跨 run 命中把 token 放在
 * 首个参与 run 并清空其余命中片段）；其余 XML 结构与 zip 条目内容保留。
 * 页眉页脚、批注、文本框与嵌入对象原样保留（v1 边界）。扫描后源文件若变化，
 * 导出前按 sha256 复核并拒绝，避免用户确认的命中位置与真实文件错位。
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
import { clipAuditDetail, writeAuditRecord } from "./audit.js";
import { listComparableFiles } from "./doc-compare-sources.js";
import {
	REDACTION_MAX_FILE_BYTES,
	REDACTION_MAX_FILES,
	REDACTION_MAX_TEXT_CHARS,
	SUPPORTED_REDACTION_EXTENSIONS,
	applyRedaction,
	buildHitContext,
	buildRedactionFileName,
	findRedactionHits,
	normalizeRedactionProfile,
} from "./redaction-core.js";

const REDACTION_FILE_EXTENSIONS = Object.freeze([".docx", ".md", ".markdown", ".txt"]);

const REDACTION_MAX_JOBS = 10;

const REDACTION_DEFAULT_OUTPUT_DIR = "脱敏结果";

const REDACTION_RUNNER_REASONS = Object.freeze([
	"invalid-profile",
	"invalid-category",
	"too-many-categories",
	"invalid-custom-term",
	"too-many-custom-terms",
	"empty-profile",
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
	"parse-failed",
	"read-failed",
	"busy",
	"not-found",
	"invalid-file",
	"invalid-hit",
	"invalid-action",
	"invalid-output-dir",
	"already-exists",
	"io-error",
	"changed",
	"nothing-to-export",
]);

const DOCX_DOCUMENT_PART = "word/document.xml";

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

function caseFold(path) {
	return process.platform === "win32" ? path.toLowerCase() : path;
}

function isInside(root, target) {
	if (target === root) return true;
	const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
	return target.startsWith(prefix);
}

/** 列出工作区内可脱敏的文档（.docx/.md/.markdown/.txt）。 */
function listRedactionFiles(workspaceDir, options = {}) {
	const source = isPlainObject(options) ? options : {};
	return listComparableFiles(workspaceDir, {
		...source,
		extensions: REDACTION_FILE_EXTENSIONS,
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

/** 解析待脱敏文件：1–20 份、≤20 MiB、非空、拒绝符号链接与越界。 */
function resolveRedactionFiles(options = {}) {
	const source = isPlainObject(options) ? options : {};
	const { workspaceDir, paths } = source;
	if (typeof workspaceDir !== "string" || workspaceDir.trim() === "") {
		return fail("invalid-selection", "缺少工作区目录，无法判断文件边界");
	}
	if (!Array.isArray(paths) || paths.length === 0) {
		return fail("invalid-selection", "待脱敏文档列表不能为空");
	}
	if (paths.length > REDACTION_MAX_FILES) {
		return fail("too-many", `最多选择 ${REDACTION_MAX_FILES} 份文档（当前 ${paths.length} 份）`);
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
		if (!REDACTION_FILE_EXTENSIONS.includes(ext)) {
			const shown = ext === "" ? "无扩展名" : ext;
			return fail(
				"unsupported-ext",
				`文件「${relPath}」格式不支持（${shown}）。支持：${REDACTION_FILE_EXTENSIONS.join(" / ")}`,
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
		if (info.size > REDACTION_MAX_FILE_BYTES) {
			return fail(
				"too-large",
				`文件超过 ${REDACTION_MAX_FILE_BYTES} 字节上限：${relPath}（${info.size} 字节）`,
			);
		}
		if (info.size === 0) return fail("empty-file", `文件为空，无法脱敏：${relPath}`);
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

/* ── XML / DOCX 正文处理 ─────────────────────────────────────────── */

function decodeXml(text) {
	return String(text ?? "").replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos));/g, (all, hex, dec, name) => {
		if (hex) {
			const code = Number.parseInt(hex, 16);
			return Number.isFinite(code) ? String.fromCodePoint(code) : all;
		}
		if (dec) {
			const code = Number.parseInt(dec, 10);
			return Number.isFinite(code) ? String.fromCodePoint(code) : all;
		}
		if (name === "amp") return "&";
		if (name === "lt") return "<";
		if (name === "gt") return ">";
		if (name === "quot") return '"';
		if (name === "apos") return "'";
		return all;
	});
}

function encodeXml(text) {
	return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const DOCX_PARAGRAPH_RE = /<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g;
const DOCX_TEXT_NODE_RE = /<w:t(?:\s[^>]*)?(?:\/>|>([\s\S]*?)<\/w:t>)/g;

/**
 * 解析 word/document.xml 的正文段落与 w:t 文本节点。
 * 返回 `{ paragraphs: [{ xml, nodes: [{ xmlStart, xmlEnd, openTag, start, end, text }], text, startInDoc }], text }`。
 */
function parseDocxBody(xml) {
	const source = typeof xml === "string" ? xml : "";
	const paragraphs = [];
	let cursorInDoc = 0;
	DOCX_PARAGRAPH_RE.lastIndex = 0;
	let pMatch;
	while ((pMatch = DOCX_PARAGRAPH_RE.exec(source)) !== null) {
		const paragraphXml = pMatch[0];
		const nodes = [];
		let text = "";
		DOCX_TEXT_NODE_RE.lastIndex = 0;
		let tMatch;
		while ((tMatch = DOCX_TEXT_NODE_RE.exec(paragraphXml)) !== null) {
			if (tMatch[1] === undefined) continue;
			const raw = tMatch[0];
			if (/\/>$/.test(raw)) continue;
			const gt = raw.indexOf(">");
			const openTag = raw.slice(0, gt + 1);
			const decoded = decodeXml(tMatch[1]);
			const start = text.length;
			text += decoded;
			nodes.push({
				xmlStart: tMatch.index,
				xmlEnd: tMatch.index + raw.length,
				openTag,
				start,
				end: text.length,
				text: decoded,
			});
		}
		paragraphs.push({ xml: paragraphXml, nodes, text, startInDoc: cursorInDoc });
		cursorInDoc += text.length + 1;
	}
	const text = paragraphs.map((paragraph) => paragraph.text).join("\n");
	return { paragraphs, text };
}

function rewriteParagraphXml(paragraph, redactEdits) {
	const xml = paragraph.xml;
	const nodes = paragraph.nodes;
	if (nodes.length === 0 || redactEdits.length === 0) return xml;
	const edits = redactEdits
		.map((edit) => ({ ...edit, inserted: false }))
		.sort((a, b) => a.start - b.start || a.end - b.end);
	const newTexts = nodes.map((node) => {
		const overlapping = edits.filter((edit) => edit.start < node.end && edit.end > node.start);
		if (overlapping.length === 0) return node.text;
		const parts = [];
		let cursor = node.start;
		for (const edit of overlapping) {
			const s = Math.max(node.start, edit.start);
			const e = Math.min(node.end, edit.end);
			if (s > cursor) parts.push(node.text.slice(cursor - node.start, s - node.start));
			if (!edit.inserted && edit.start >= node.start && edit.start < node.end) {
				parts.push(edit.token);
				edit.inserted = true;
			}
			cursor = Math.max(cursor, e);
		}
		if (cursor < node.end) parts.push(node.text.slice(cursor - node.start));
		let next = parts.join("");
		if (/^\s|\s$/.test(next) && !/xml:space=/.test(node.openTag)) {
			const openTag = `${node.openTag.slice(0, -1)} xml:space="preserve">`;
			node._nextOpenTag = openTag;
		}
		return next;
	});
	let output = "";
	let cursor = 0;
	for (let index = 0; index < nodes.length; index += 1) {
		const node = nodes[index];
		output += xml.slice(cursor, node.xmlStart);
		const openTag = node._nextOpenTag ?? node.openTag;
		output += `${openTag}${encodeXml(newTexts[index])}</w:t>`;
		cursor = node.xmlEnd;
	}
	output += xml.slice(cursor);
	return output;
}

function mapGlobalHitToParagraph(paragraphs, hit) {
	for (let index = 0; index < paragraphs.length; index += 1) {
		const paragraph = paragraphs[index];
		const start = paragraph.startInDoc;
		const end = start + paragraph.text.length;
		if (hit.start >= start && hit.end <= end) {
			return { paragraphIndex: index, localStart: hit.start - start, localEnd: hit.end - start };
		}
	}
	return null;
}

function rewriteDocxXml(xml, parsed, hits) {
	const editsByParagraph = new Map();
	hits.forEach((hit, hitIndex) => {
		if (hit.action === "keep") return;
		const mapped = mapGlobalHitToParagraph(parsed.paragraphs, hit);
		if (mapped === null) {
			throw new Error(`命中 #${hitIndex} 无法映射回 docx 段落（可能跨段落）`);
		}
		const list = editsByParagraph.get(mapped.paragraphIndex) ?? [];
		list.push({ start: mapped.localStart, end: mapped.localEnd, token: hit.token });
		editsByParagraph.set(mapped.paragraphIndex, list);
	});
	let output = "";
	let cursor = 0;
	const paragraphRe = /<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g;
	let match;
	let pIndex = 0;
	while ((match = paragraphRe.exec(xml)) !== null) {
		const edits = editsByParagraph.get(pIndex) ?? [];
		const paragraph = parsed.paragraphs[pIndex];
		const nextXml = paragraph && edits.length > 0 ? rewriteParagraphXml(paragraph, edits) : match[0];
		output += xml.slice(cursor, match.index) + nextXml;
		cursor = match.index + match[0].length;
		pIndex += 1;
	}
	output += xml.slice(cursor);
	return output;
}

/* ── 源文件读取 ───────────────────────────────────────────────────── */

function sha256(buffer) {
	return createHash("sha256").update(buffer).digest("hex");
}

async function defaultExtractSource(file, maxChars) {
	let buffer;
	try {
		buffer = readFileSync(file.absPath);
	} catch (error) {
		return fail("read-failed", `读取文档失败：${file.relPath}（${errorText(error)}）`);
	}
	const digest = sha256(buffer);
	if (file.ext === ".docx") {
		let zip;
		try {
			zip = await JSZip.loadAsync(buffer);
		} catch (error) {
			return fail("parse-failed", `「${file.relPath}」不是有效的 .docx 文件：${errorText(error)}`);
		}
		const entry = zip.file(DOCX_DOCUMENT_PART);
		if (entry === null) {
			return fail("parse-failed", `「${file.relPath}」缺少正文部件 ${DOCX_DOCUMENT_PART}`);
		}
		let xml;
		try {
			xml = await entry.async("string");
		} catch (error) {
			return fail("parse-failed", `读取「${file.relPath}」正文失败：${errorText(error)}`);
		}
		const parsed = parseDocxBody(xml);
		if (parsed.text.trim() === "") {
			return fail("empty-file", `「${file.relPath}」没有可供扫描的正文内容`);
		}
		if (parsed.text.length > maxChars) {
			return fail(
				"too-long",
				`「${file.relPath}」正文超过 ${maxChars} 字符上限，请拆分后再脱敏`,
			);
		}
		return { ok: true, kind: "docx", text: parsed.text, xml, parsed, sha256: digest, buffer };
	}
	let text;
	try {
		text = buffer.toString("utf8").replace(/^﻿/, "");
	} catch (error) {
		return fail("read-failed", `读取文档失败：${file.relPath}（${errorText(error)}）`);
	}
	if (text.trim() === "") return fail("empty-file", `「${file.relPath}」没有可供扫描的文本内容`);
	if (text.length > maxChars) {
		return fail("too-long", `「${file.relPath}」正文超过 ${maxChars} 字符上限，请拆分后再脱敏`);
	}
	return { ok: true, kind: "text", text, sha256: digest, buffer };
}

/* ── 公开视图 ─────────────────────────────────────────────────────── */

function cloneHit(hit) {
	return {
		index: hit.index,
		category: hit.category,
		label: hit.label,
		token: hit.token,
		start: hit.start,
		end: hit.end,
		text: hit.text,
		before: hit.before ?? "",
		after: hit.after ?? "",
		action: hit.action === "keep" ? "keep" : "redact",
	};
}

function countHits(files) {
	const counts = { total: 0, redacted: 0, kept: 0, byCategory: {} };
	for (const file of Array.isArray(files) ? files : []) {
		for (const hit of Array.isArray(file?.hits) ? file.hits : []) {
			counts.total += 1;
			if (hit.action === "keep") counts.kept += 1;
			else counts.redacted += 1;
			counts.byCategory[hit.category] = (counts.byCategory[hit.category] ?? 0) + 1;
		}
	}
	return counts;
}

function formatCounts(files) {
	const counts = {
		total: files.length,
		queued: 0,
		running: 0,
		done: 0,
		failed: 0,
		cancelled: 0,
		hits: countHits(files),
	};
	for (const file of files) {
		if (file.status in counts) counts[file.status] += 1;
	}
	return counts;
}

function publicFile(file) {
	const out = {
		index: file.index,
		relPath: file.relPath,
		name: file.name,
		ext: file.ext,
		size: file.size,
		status: file.status,
		hits: (Array.isArray(file.hits) ? file.hits : []).map(cloneHit),
	};
	if (typeof file.error === "string" && file.error !== "") out.error = file.error;
	if (file.truncated === true) out.truncated = true;
	return out;
}

function publicJob(job) {
	return {
		id: job.id,
		profile: {
			name: job.profile.name,
			description: job.profile.description,
			categories: [...job.profile.categories],
			customTermsCount: job.profile.customTerms.length,
		},
		createdAt: job.createdAt,
		status: job.status,
		counts: formatCounts(job.files),
		files: job.files.map(publicFile),
	};
}

function jobSummary(job) {
	return {
		id: job.id,
		status: job.status,
		createdAt: job.createdAt,
		profileName: job.profile.name,
		total: job.files.length,
	};
}

/* ── 输出目录（与审阅 / 抽取台同一路径边界） ───────────────────────── */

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
			: REDACTION_DEFAULT_OUTPUT_DIR;
	if (raw.includes("\0")) return fail("invalid-output-dir", "输出目录不能包含 NUL 字符");
	if (isAbsolute(raw)) {
		return fail("outside-workspace", `输出目录必须是工作区内的相对路径（默认 ${REDACTION_DEFAULT_OUTPUT_DIR}）`);
	}
	const segments = raw
		.replace(/\\/g, "/")
		.split("/")
		.filter((segment) => segment !== "" && segment !== ".");
	if (segments.length === 0 || segments.some((segment) => segment === "..")) {
		return fail(
			"outside-workspace",
			`输出目录不能指向工作区之外，也不能是工作区根目录本身；请填写一个子目录（默认 ${REDACTION_DEFAULT_OUTPUT_DIR}）`,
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

/* ── 执行器 ───────────────────────────────────────────────────────── */

function createRedactionRunner(deps = {}) {
	const jobs = new Map();
	let sequence = 0;

	function nowMs() {
		return resolveNowValue(deps.now);
	}

	function emit(event) {
		try {
			deps.pushEvent?.(event);
		} catch (error) {
			deps.reportError?.(`脱敏事件推送失败（${event.type}）：${errorText(error)}`);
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
			deps.reportError?.(`脱敏审计写入失败：${errorText(error)}`);
		}
	}

	function activeJob() {
		for (const job of jobs.values()) {
			if (job.status === "running") return job;
		}
		return undefined;
	}

	function evictOldJobs() {
		if (jobs.size <= REDACTION_MAX_JOBS) return;
		for (const [id, job] of jobs) {
			if (jobs.size <= REDACTION_MAX_JOBS) break;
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

	function scanFileHits(text, profile) {
		const found = findRedactionHits(text, profile);
		const hits = found.hits.map((hit) => {
			const context = buildHitContext(text, hit);
			return {
				...hit,
				before: context.before,
				after: context.after,
				action: "redact",
			};
		});
		return { hits, truncated: found.truncated === true };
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
				await Promise.resolve();
				if (job.cancelled) {
					file.status = "cancelled";
					emitFile(job, file);
					emitJob(job);
					continue;
				}
				let source;
				try {
					const extract = deps.extractSource ?? defaultExtractSource;
					source = await extract(file, REDACTION_MAX_TEXT_CHARS);
				} catch (error) {
					source = fail("read-failed", `读取文档失败：${file.relPath}（${errorText(error)}）`);
				}
				if (job.cancelled) {
					file.status = "cancelled";
					emitFile(job, file);
					emitJob(job);
					continue;
				}
				if (!source.ok) {
					file.status = "failed";
					file.error = source.message;
					emitFile(job, file);
					emitJob(job);
					continue;
				}
				const scanned = scanFileHits(source.text, job.profile);
				file.hits = scanned.hits;
				file.sha256 = source.sha256;
				if (scanned.truncated) file.truncated = true;
				file.status = "done";
				file.error = undefined;
				emitFile(job, file);
				emitJob(job);
			}
		} catch (error) {
			const message = errorText(error);
			deps.reportError?.(`脱敏作业 ${job.id} 意外中止：${message}`);
			for (const file of job.files) {
				if (file.status !== "queued" && file.status !== "running") continue;
				file.status = job.cancelled ? "cancelled" : "failed";
				if (!job.cancelled) file.error = `脱敏扫描意外中止：${message}`;
				emitFile(job, file);
			}
		} finally {
			if (job.cancelled) cancelRemaining(job, 0);
			job.status = job.cancelled ? "cancelled" : "done";
			emitJob(job);
		}
	}

	function start(input = {}) {
		if (!isPlainObject(input)) return fail("invalid-selection", "开始脱敏需要传入对象");
		const normalized = normalizeRedactionProfile(input.profile);
		if (!normalized.ok) return normalized;
		if (activeJob() !== undefined) {
			return fail("busy", "已有一个脱敏任务正在运行，请等待完成或先取消后再开始新的任务。");
		}
		const resolved = resolveRedactionFiles({ workspaceDir: input.workspaceDir, paths: input.paths });
		if (!resolved.ok) return resolved;
		const id = `redact-${++sequence}`;
		const job = {
			id,
			workspaceDir: input.workspaceDir,
			profile: normalized.profile,
			createdAt: nowMs(),
			status: "running",
			cancelled: false,
			files: resolved.files.map((file, index) => ({
				index,
				relPath: file.relPath,
				absPath: file.absPath,
				name: file.name,
				ext: file.ext,
				size: file.size,
				status: "queued",
				hits: [],
			})),
		};
		jobs.set(id, job);
		evictOldJobs();
		emitJob(job);
		void Promise.resolve()
			.then(() => runJob(job))
			.catch((error) => {
				deps.reportError?.(`脱敏作业 ${id} 调度失败：${errorText(error)}`);
			});
		return { ok: true, jobId: id, job: publicJob(job) };
	}

	function cancel(jobId) {
		if (typeof jobId !== "string" || jobId.trim() === "") {
			return fail("not-found", "缺少要取消的脱敏任务编号。");
		}
		const job = jobs.get(jobId);
		if (job === undefined) return fail("not-found", `找不到脱敏任务：${jobId}（可能已被清理或从未开始）。`);
		if (job.status !== "running") return { ok: true };
		job.cancelled = true;
		return { ok: true };
	}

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
		if (typeof jobId !== "string" || jobId.trim() === "") return fail("not-found", "缺少脱敏任务编号。");
		const job = jobs.get(jobId);
		if (job === undefined) {
			return fail("not-found", `找不到脱敏任务：${jobId}（可能已被清理或从未开始）。`);
		}
		return { ok: true, job };
	}

	function setHitAction(input = {}) {
		if (!isPlainObject(input)) return fail("invalid-hit", "设置命中决策需要传入对象");
		const found = findJob(input.jobId);
		if (!found.ok) return found;
		const job = found.job;
		if (job.status === "running") {
			return fail("busy", "脱敏任务仍在运行，请等待完成或取消后再修改命中决策。");
		}
		if (!Number.isInteger(input.fileIndex) || input.fileIndex < 0 || input.fileIndex >= job.files.length) {
			return fail(
				"invalid-file",
				`文件索引不合法：${JSON.stringify(input.fileIndex)}（有效范围 0–${job.files.length - 1}）`,
			);
		}
		const file = job.files[input.fileIndex];
		const hits = Array.isArray(file.hits) ? file.hits : [];
		if (!Number.isInteger(input.hitIndex) || input.hitIndex < 0 || input.hitIndex >= hits.length) {
			return fail(
				"invalid-hit",
				`命中索引不合法：${JSON.stringify(input.hitIndex)}（有效范围 0–${Math.max(0, hits.length - 1)}）`,
			);
		}
		if (input.action !== "redact" && input.action !== "keep") {
			return fail("invalid-action", `命中决策只能是 redact 或 keep（收到 ${JSON.stringify(input.action ?? "")}）`);
		}
		hits[input.hitIndex].action = input.action;
		emitFile(job, file);
		emitJob(job);
		return { ok: true, job: publicJob(job) };
	}

	function setAllHits(input = {}) {
		if (!isPlainObject(input)) return fail("invalid-hit", "批量设置命中决策需要传入对象");
		const found = findJob(input.jobId);
		if (!found.ok) return found;
		const job = found.job;
		if (job.status === "running") {
			return fail("busy", "脱敏任务仍在运行，请等待完成或取消后再修改命中决策。");
		}
		if (input.action !== "redact" && input.action !== "keep") {
			return fail("invalid-action", `命中决策只能是 redact 或 keep（收到 ${JSON.stringify(input.action ?? "")}）`);
		}
		let targets;
		if (input.fileIndex === undefined || input.fileIndex === null) {
			targets = job.files;
		} else {
			if (!Number.isInteger(input.fileIndex) || input.fileIndex < 0 || input.fileIndex >= job.files.length) {
				return fail(
					"invalid-file",
					`文件索引不合法：${JSON.stringify(input.fileIndex)}（有效范围 0–${job.files.length - 1}）`,
				);
			}
			targets = [job.files[input.fileIndex]];
		}
		for (const file of targets) {
			for (const hit of Array.isArray(file.hits) ? file.hits : []) hit.action = input.action;
			emitFile(job, file);
		}
		emitJob(job);
		return { ok: true, job: publicJob(job) };
	}

	async function readSourceForExport(file, maxChars) {
		const extract = deps.extractSource ?? defaultExtractSource;
		let source;
		try {
			source = await extract(file, maxChars);
		} catch (error) {
			return fail("read-failed", `重新读取文档失败：${file.relPath}（${errorText(error)}）`);
		}
		if (!source.ok) return source;
		return { ok: true, source };
	}

	async function exportReport(input = {}) {
		if (!isPlainObject(input)) return fail("invalid-selection", "导出需要传入对象");
		const found = findJob(input.jobId);
		if (!found.ok) return found;
		const job = found.job;
		if (job.status === "running") {
			return fail("busy", "脱敏任务仍在运行，请等待完成或取消后再导出脱敏副本。");
		}
		const doneFiles = job.files.filter((file) => file.status === "done");
		if (doneFiles.length === 0) {
			return fail("nothing-to-export", "没有成功扫描的文档可供导出。");
		}
		let rootReal;
		try {
			rootReal = realpathSync(resolve(job.workspaceDir));
		} catch (error) {
			return fail("io-error", `无法解析工作区目录：${errorText(error)}`);
		}
		const output = resolveOutputDir(rootReal, input.outputDir);
		if (!output.ok) return output;

		// 先全部读取、复核哈希并准备输出字节；任何一份失败都不写盘。
		const prepared = [];
		for (const file of doneFiles) {
			const read = await readSourceForExport(file, REDACTION_MAX_TEXT_CHARS);
			if (!read.ok) return read;
			const { source } = read;
			if (source.sha256 !== file.sha256) {
				return fail("changed", `文件「${file.relPath}」在扫描后发生变化，请重新扫描后再导出。`);
			}
			const scanned = scanFileHits(source.text, job.profile);
			const storedHits = Array.isArray(file.hits) ? file.hits : [];
			if (scanned.hits.length !== storedHits.length) {
				return fail("changed", `文件「${file.relPath}」的命中与扫描时不一致，请重新扫描后再导出。`);
			}
			const hitsForApply = storedHits.map((hit, index) => ({
				...scanned.hits[index],
				action: hit.action === "keep" ? "keep" : "redact",
			}));
			let outputBuffer;
			if (source.kind === "docx") {
				let newXml;
				try {
					newXml = rewriteDocxXml(source.xml, source.parsed, hitsForApply);
				} catch (error) {
					return fail("parse-failed", `改写「${file.relPath}」正文失败：${errorText(error)}`);
				}
				try {
					const zip = await JSZip.loadAsync(source.buffer);
					zip.file(DOCX_DOCUMENT_PART, newXml);
					outputBuffer = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
				} catch (error) {
					return fail("io-error", `生成「${file.relPath}」脱敏副本失败：${errorText(error)}`);
				}
			} else {
				const applied = applyRedaction(source.text, hitsForApply);
				outputBuffer = Buffer.from(applied.text, "utf8");
			}
			prepared.push({
				file,
				buffer: outputBuffer,
				redactedCount: hitsForApply.filter((hit) => hit.action !== "keep").length,
				keptCount: hitsForApply.filter((hit) => hit.action === "keep").length,
			});
		}

		const ensured = ensureOutputDir(output);
		if (!ensured.ok) return ensured;
		const now = nowMs();
		const taken = new Set(existingFileNames(output.absPath).map((name) => String(name).toLowerCase()));
		const exports = [];
		for (const item of prepared) {
			const fileName = buildRedactionFileName({
				originalName: item.file.name,
				now,
				taken: (candidate) => taken.has(String(candidate).toLowerCase()),
			});
			taken.add(fileName.toLowerCase());
			exports.push({ ...item, fileName, relPath: `${output.relPath}/${fileName}` });
		}
		const written = [];
		let totalBytes = 0;
		let redacted = 0;
		let kept = 0;
		try {
			for (const item of exports) {
				const finalPath = join(output.absPath, item.fileName);
				if (!isInside(caseFold(output.rootReal), caseFold(finalPath))) {
					throw Object.assign(new Error(`报告文件不在工作区内：${item.fileName}`), { code: "OUTSIDE" });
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
				redacted += item.redactedCount;
				kept += item.keptCount;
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
			return fail("io-error", `写入脱敏副本失败：${errorText(error)}；未保留半成品。`);
		}
		const files = exports.map((item) => ({
			fileName: item.fileName,
			relPath: item.relPath,
			bytes: item.buffer.length,
		}));
		const detail = `脱敏导出：${output.relPath}，${files.length} 份文档，${redacted} 处已脱敏，${totalBytes} 字节`;
		audit("allowed", detail);
		return {
			ok: true,
			files,
			documents: files.length,
			redacted,
			kept,
			bytes: totalBytes,
		};
	}

	return {
		start,
		cancel,
		getState,
		setHitAction,
		setAllHits,
		exportReport,
		export: exportReport,
	};
}

export {
	REDACTION_DEFAULT_OUTPUT_DIR,
	REDACTION_FILE_EXTENSIONS,
	REDACTION_MAX_JOBS,
	REDACTION_RUNNER_REASONS,
	countHits,
	createRedactionRunner,
	defaultExtractSource,
	formatCounts,
	listRedactionFiles,
	parseDocxBody,
	publicFile,
	publicJob,
	resolveOutputDir,
	resolveRedactionFiles,
	rewriteDocxXml,
};
