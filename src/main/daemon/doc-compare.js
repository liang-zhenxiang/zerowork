/**
 * 文档对照引擎：把两份文档（工作区文件或版本快照）切成段落、对齐、算内联差异。
 *
 * ## 为什么是独立纯函数模块
 *
 * 对照结果要**确定、可复现**：同一对输入必须给出同一份 rows / stats，
 * 界面、AI 解释引用与审阅单导出都依赖这个性质。把取文、对齐、统计放在一个
 * 不 import Electron 的模块里，vitest 才能直接钉住「CRLF、空文档、预算超限、
 * 符号链接」这些边界，而不必真的启动应用。
 *
 * 取文复用两个既有模块：`doc-extract.js`（docx 正文，按 offset 续读）与
 * `version-store.js`（版本快照字节）。这里**不新增任意路径读取**：
 * 文件来源必须先过工作区边界与符号链接检查，版本来源只认存储里存在的 key。
 *
 * ## 失败用返回值表达
 *
 * `compareDocuments` 从不抛未捕获异常：成功 `{ ok:true, result }`，
 * 失败 `{ ok:false, reason, message }`。reason 是闭集（见 FAILURE_REASONS），
 * 界面据此选择状态文案，不能靠解析 message。
 *
 * ## 截断不静默
 *
 * 正文 2 MiB / 4000 段 / DP 4,000,000 单元任一触顶都返回 `truncated:true`
 * 并给出 `truncatedReason`。只对照了前 N 段却声称「完整对照」会让用户
 * 据此做错判断，与仓库「宁可拒绝，也不静默降级」的纪律一致。
 */
import { createHash } from "node:crypto";
import {
	closeSync,
	lstatSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { extractDocument } from "./doc-extract.js";
import { VERSION_MAX_BINARY_BYTES, readVersionBytes, readVersionFile } from "./version-store.js";

/** 默认上限（design.md「上限默认值」）。测试可经 limits 覆盖，生产不读用户输入。 */
const DEFAULT_LIMITS = Object.freeze({
	maxTextBytes: 2 * 1024 * 1024,
	maxParagraphs: 4000,
	maxDpCells: 4_000_000,
	inlineMaxChars: 2000,
});

/**
 * 单行内联 diff 的 DP 预算。
 *
 * 段级预算（maxDpCells）管的是「段 × 段」；内联是「字符 × 字符」，按 2000 字符
 * 的段算一次就是 4,000,000 单元。逐行都跑满会把大文档拖到不可接受，所以内联
 * 另设一个更小的预算，超了就退化成整段 del/ins —— 结果仍然正确，只是不够细。
 */
const INLINE_DP_CELLS = 250_000;

/** 与 doc-extract.js 的 MAX_CHARS 对齐；显式传入是为了让续读行为可预期。 */
const EXTRACT_CHUNK_CHARS = 24e3;

/** 文本来源支持的扩展名（docx 走提取器，不在此列）。 */
const TEXT_EXTENSIONS = new Set([".md", ".markdown", ".txt"]);

const DOCX_EXTENSION = ".docx";

/** 支持的格式清单（错误文案与文档同一句，避免两处各写一份）。 */
const SUPPORTED_SOURCE_LIST = ".md / .txt / .docx";

/** 失败 reason 闭集。界面只认这些值，新增必须同步界面与文档。 */
const FAILURE_REASONS = Object.freeze([
	"invalid-source",
	"outside-workspace",
	"symlink",
	"missing",
	"unsupported",
	"too-large",
	"encrypted",
	"corrupt",
	"extract-failed",
	"version-missing",
]);

/** doc-extract 在续读时追加的提示行：`[已显示第 A-B 字符。继续读请用 offset=C]`。 */
const CONTINUATION_HINT = /\n?\[已显示第 \d+-\d+ 字符。继续读请用 offset=\d+\]\s*$/;

/** 文本文件的二进制嗅探窗口，与 version-store 的口径一致。 */
const BINARY_SNIFF_BYTES = 8 * 1024;

const VERSION_KEY_RE = /^[0-9a-f]{16}$/;

class CompareFailure extends Error {
	constructor(reason, message) {
		super(message);
		this.name = "CompareFailure";
		this.reason = reason;
	}
}

function fail(reason, message) {
	return { ok: false, reason, message };
}

function errorMessage(error) {
	return error instanceof Error ? error.message : String(error);
}

function normalizeLimits(overrides) {
	const limits = { ...DEFAULT_LIMITS };
	if (typeof overrides !== "object" || overrides === null) return limits;
	for (const key of Object.keys(limits)) {
		const value = overrides[key];
		if (typeof value === "number" && Number.isFinite(value) && value > 0) {
			limits[key] = Math.floor(value);
		}
	}
	return limits;
}

function sha256Of(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
}

/**
 * 字节前缀解码。
 *
 * 截断点可能落在一个多字节字符中间，TextDecoder 会补一个 U+FFFD。那是切片
 * 造成的假字符，不是文件内容 —— 截断时丢掉末尾这一个，避免对照结果里出现
 * 原文没有的替换符（本项目对 U+FFFD 有明确纪律）。
 */
function decodeUtf8(bytes, truncated) {
	let text = Buffer.from(bytes).toString("utf8");
	if (truncated && text.endsWith("\uFFFD")) text = text.slice(0, -1);
	if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
	return text;
}

function hasNulByte(bytes) {
	const end = Math.min(bytes.length, BINARY_SNIFF_BYTES);
	for (let i = 0; i < end; i += 1) {
		if (bytes[i] === 0) return true;
	}
	return false;
}

function isInside(root, target) {
	if (target === root) return true;
	return target.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

function mapFsError(error, path, label) {
	if (typeof error === "object" && error !== null && error.code === "ENOENT") {
		return new CompareFailure("missing", `${label}侧文件不存在：${path}`);
	}
	return new CompareFailure("extract-failed", `${label}侧文件无法读取：${path}（${errorMessage(error)}）`);
}

function mapExtractError(error) {
	const code = typeof error === "object" && error !== null ? error.code : undefined;
	const detail = errorMessage(error);
	switch (code) {
		case "encrypted":
			return new CompareFailure("encrypted", `文档已加密，无法对照：${detail}`);
		case "corrupt":
			return new CompareFailure("corrupt", `文档解析失败（文件可能已损坏）：${detail}`);
		case "unsupported":
		case "legacy":
			return new CompareFailure("unsupported", detail);
		case "not-found":
			return new CompareFailure("missing", detail);
		default:
			return new CompareFailure("extract-failed", `文档提取失败：${detail}`);
	}
}

/**
 * 从工作区根逐层 lstat 到目标文件，任一层是符号链接即拒绝。
 *
 * 为什么不直接 realpath 后比较：realpath 会**跟着链接走**，一条指到工作区内的
 * 链接会顺利通过包含判定，但它把「工作区边界」换成了链接目标所在的位置。
 * 这里是安全边界，按设计一律不跟随。
 */
function assertNoSymlink(root, target, rel, label) {
	const parts = rel.split(sep).filter((part) => part !== "");
	let current = root;
	for (const part of parts) {
		current = join(current, part);
		let info;
		try {
			info = lstatSync(current);
		} catch (error) {
			throw mapFsError(error, current, label);
		}
		if (info.isSymbolicLink()) {
			throw new CompareFailure("symlink", `${label}侧路径包含符号链接，已拒绝：${target}`);
		}
	}
}

/** 读取至多 limit 字节（不把 20 MiB 的文件整个读进内存再截断）。 */
function readCappedBytes(path, limit) {
	const fd = openSync(path, "r");
	try {
		const buffer = Buffer.alloc(limit);
		let total = 0;
		while (total < limit) {
			const read = readSync(fd, buffer, total, limit - total, total);
			if (read <= 0) break;
			total += read;
		}
		return buffer.subarray(0, total);
	} finally {
		closeSync(fd);
	}
}

function stripContinuationHint(text) {
	return text.replace(CONTINUATION_HINT, "");
}

/** 按字节上限切一段文本（用于「提取出来的正文超过上限」的情形）。 */
function cutToBytes(text, maxBytes) {
	const bytes = Buffer.from(text, "utf8");
	if (bytes.length <= maxBytes) return text;
	return decodeUtf8(bytes.subarray(0, maxBytes), true);
}

/**
 * 用 offset 循环把 docx 全文取出来。
 *
 * `extractDocument` 单次最多给 24000 字符，并在末尾追加续读提示。这里必须
 * **剥掉提示行再拼接**，否则提示会变成正文的一部分，直接污染对照结果。
 * 循环带三重防呆：nextOffset 必须前进、不能重复、累计正文不超过上限。
 */
async function extractDocxText(path, extract, maxBytes, label) {
	const parts = [];
	let offset = 1;
	let usedBytes = 0;
	let truncated = false;
	let truncatedReason = null;
	const seenOffsets = new Set();
	for (;;) {
		let page;
		try {
			page = await extract(path, offset, EXTRACT_CHUNK_CHARS);
		} catch (error) {
			throw mapExtractError(error);
		}
		if (typeof page !== "object" || page === null || typeof page.text !== "string") {
			throw new CompareFailure("extract-failed", `${label}侧文档提取结果不符合契约（缺少 text）`);
		}
		const body = stripContinuationHint(page.text);
		if (body !== "") {
			const added = Buffer.byteLength(body, "utf8");
			if (usedBytes + added > maxBytes) {
				parts.push(cutToBytes(body, maxBytes - usedBytes));
				truncated = true;
				truncatedReason = "text-limit";
				break;
			}
			parts.push(body);
			usedBytes += added;
		}
		if (page.truncated !== true) break;
		const next = page.nextOffset;
		if (typeof next !== "number" || !Number.isFinite(next) || next <= offset || seenOffsets.has(next)) {
			// 提取器说还有内容却不给可用位置：宁可报错，也不把「只读了一半」当完整结果。
			throw new CompareFailure("extract-failed", `${label}侧文档提取被截断但没有给出有效的续读位置（offset ${offset}）`);
		}
		seenOffsets.add(next);
		offset = next;
	}
	return { text: parts.join(""), truncated, truncatedReason };
}

/**
 * 解析文件来源。
 *
 * 顺序刻意固定：先做工作区包含判定 → 逐层拒绝符号链接 → stat → realpath 复核。
 * 任何一步失败都给出可诊断 reason，不落到「操作失败」。
 */
async function loadFileSource(source, label, options, limits) {
	if (typeof source.path !== "string" || source.path.trim() === "") {
		throw new CompareFailure("invalid-source", `${label}侧缺少文件路径`);
	}
	const { workspaceDir } = options;
	if (typeof workspaceDir !== "string" || workspaceDir.trim() === "") {
		throw new CompareFailure("invalid-source", `${label}侧缺少工作区目录，无法判断文件边界`);
	}
	const root = resolve(workspaceDir);
	const target = resolve(root, source.path);
	const rel = relative(root, target);
	if (rel === "") {
		throw new CompareFailure("unsupported", `${label}侧路径不是文件：${target}`);
	}
	if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
		throw new CompareFailure("outside-workspace", `${label}侧文件不在工作区内：${source.path}`);
	}
	assertNoSymlink(root, target, rel, label);

	let info;
	try {
		info = statSync(target);
	} catch (error) {
		throw mapFsError(error, target, label);
	}
	if (!info.isFile()) {
		throw new CompareFailure("unsupported", `${label}侧路径不是文件：${target}`);
	}

	let realRoot;
	let realTarget;
	try {
		realRoot = realpathSync(root);
		realTarget = realpathSync(target);
	} catch (error) {
		throw mapFsError(error, target, label);
	}
	if (!isInside(realRoot, realTarget)) {
		throw new CompareFailure("outside-workspace", `${label}侧文件不在工作区内：${source.path}`);
	}

	const ext = extname(target).toLowerCase();
	const name = basename(target);
	if (ext === DOCX_EXTENSION) {
		if (info.size > VERSION_MAX_BINARY_BYTES) {
			throw new CompareFailure("too-large", `${label}侧 docx 超过 ${VERSION_MAX_BINARY_BYTES} 字节上限：${name}`);
		}
		let bytes;
		try {
			bytes = readFileSync(target);
		} catch (error) {
			throw mapFsError(error, target, label);
		}
		const extracted = await extractDocxText(target, options.extract ?? extractDocument, limits.maxTextBytes, label);
		return {
			name,
			sha256: sha256Of(bytes),
			size: info.size,
			text: extracted.text,
			truncated: extracted.truncated,
			truncatedReason: extracted.truncatedReason,
		};
	}
	if (!TEXT_EXTENSIONS.has(ext)) {
		throw new CompareFailure(
			"unsupported",
			`${label}侧格式不支持（${ext === "" ? "无扩展名" : ext}）。支持：${SUPPORTED_SOURCE_LIST}`,
		);
	}

	const truncated = info.size > limits.maxTextBytes;
	const bytes = readCappedBytes(target, limits.maxTextBytes);
	if (hasNulByte(bytes)) {
		throw new CompareFailure("unsupported", `${label}侧文件内容看起来是二进制（含 NUL 字节），不是可对照的文本：${name}`);
	}
	return {
		name,
		// 超上限时只读了前缀，sha256 覆盖实际读取的字节；配合 truncated:true，
		// 语义是「这是一份前缀的摘要」。读全文件再哈希会违背 2 MiB 上限的初衷。
		sha256: sha256Of(bytes),
		size: info.size,
		text: decodeUtf8(bytes, truncated),
		truncated,
		truncatedReason: truncated ? "text-limit" : null,
	};
}

/**
 * 解析版本来源。
 *
 * 版本 key 只做形态校验，是否真的存在由 version-store 判定；读不到一律
 * `version-missing`（未知 key / 不存在的版本 / 内容文件被清理，对用户是同一件事）。
 *
 * docx 版本需要先落一个临时文件才能交给提取器：目录用 mkdtemp 保证隔离，
 * 命名固定，`finally` 无论成功失败都删掉。
 */
async function loadVersionSource(source, label, options, limits) {
	if (typeof source.key !== "string" || !VERSION_KEY_RE.test(source.key)) {
		throw new CompareFailure("invalid-source", `${label}侧版本来源的 key 不合法`);
	}
	if (typeof source.versionId !== "string" || source.versionId === "") {
		throw new CompareFailure("invalid-source", `${label}侧版本来源缺少 versionId`);
	}
	const readMeta = options.readVersionMeta ?? readVersionFile;
	let meta;
	try {
		meta = readMeta(source.key);
	} catch (error) {
		throw new CompareFailure("version-missing", `${label}侧版本记录无法读取：${errorMessage(error)}`);
	}
	if (typeof meta !== "object" || meta === null || typeof meta.path !== "string" || meta.path === "") {
		throw new CompareFailure("version-missing", `${label}侧版本记录不存在（key ${source.key}）`);
	}
	const ext = extname(meta.path).toLowerCase();
	if (ext !== DOCX_EXTENSION && !TEXT_EXTENSIONS.has(ext)) {
		throw new CompareFailure(
			"unsupported",
			`${label}侧版本快照格式不支持（${ext === "" ? "无扩展名" : ext}）。支持：${SUPPORTED_SOURCE_LIST}`,
		);
	}

	const readVersion = options.readVersion ?? readVersionBytes;
	let version;
	try {
		version = readVersion(source.key, source.versionId);
	} catch (error) {
		throw new CompareFailure("version-missing", `${label}侧版本快照无法读取：${errorMessage(error)}`);
	}
	if (typeof version !== "object" || version === null || version.ok !== true || !Buffer.isBuffer(version.bytes)) {
		const reason = typeof version === "object" && version !== null ? version.reason : undefined;
		throw new CompareFailure(
			"version-missing",
			`${label}侧版本快照不存在或已被清理（key ${source.key}，version ${source.versionId}${reason === undefined ? "" : `，${reason}`}）`,
		);
	}
	const bytes = version.bytes;
	if (bytes.length > VERSION_MAX_BINARY_BYTES) {
		throw new CompareFailure("too-large", `${label}侧版本快照超过 ${VERSION_MAX_BINARY_BYTES} 字节上限`);
	}
	const name = basename(meta.path);

	if (ext === DOCX_EXTENSION) {
		const dir = mkdtempSync(join(tmpdir(), "zerowork-doc-compare-"));
		const tempPath = join(dir, `snapshot${DOCX_EXTENSION}`);
		try {
			writeFileSync(tempPath, bytes);
			const extracted = await extractDocxText(tempPath, options.extract ?? extractDocument, limits.maxTextBytes, label);
			return {
				name,
				sha256: sha256Of(bytes),
				size: bytes.length,
				text: extracted.text,
				truncated: extracted.truncated,
				truncatedReason: extracted.truncatedReason,
			};
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	const truncated = bytes.length > limits.maxTextBytes;
	const prefix = truncated ? bytes.subarray(0, limits.maxTextBytes) : bytes;
	if (hasNulByte(prefix)) {
		throw new CompareFailure("unsupported", `${label}侧版本快照内容看起来是二进制（含 NUL 字节）：${name}`);
	}
	return {
		name,
		// 版本字节已经在内存里（version-store 一次读出），即使只对照前缀，
		// sha256 也覆盖整版内容 —— 它标识的是「哪一版」，不是「看了多少」。
		sha256: sha256Of(bytes),
		size: bytes.length,
		text: decodeUtf8(prefix, truncated),
		truncated,
		truncatedReason: truncated ? "text-limit" : null,
	};
}

async function loadSource(source, label, options, limits) {
	if (typeof source !== "object" || source === null) {
		throw new CompareFailure("invalid-source", `${label}侧来源缺失`);
	}
	if (source.kind === "file") return loadFileSource(source, label, options, limits);
	if (source.kind === "version") return loadVersionSource(source, label, options, limits);
	throw new CompareFailure("invalid-source", `${label}侧来源类型不支持：${String(source.kind)}`);
}

/** 换行归一：`\r\n` 与单独的 `\r` 都算一次换行（Windows 文档很常见）。 */
function normalizeNewlines(text) {
	return text.replace(/\r\n?/g, "\n");
}

/** 按行切段，去掉空段并 trim —— 空行是排版噪声，不是内容差异。 */
function splitParagraphs(text) {
	const paragraphs = [];
	for (const line of normalizeNewlines(text).split("\n")) {
		const trimmed = line.trim();
		if (trimmed !== "") paragraphs.push(trimmed);
	}
	return paragraphs;
}

function sameParagraphs(a, b) {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i += 1) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

/**
 * 段落 LCS。返回 op 序列，或 undefined 表示超预算。
 *
 * op 的 index 是**该侧切段后的序号**（后面行号直接用 index+1），不是原始行号；
 * 对照台的行号只用于导航，设计上不作为稳定 id。
 */
function lcsOps(oldParagraphs, newParagraphs, maxCells) {
	const m = oldParagraphs.length;
	const n = newParagraphs.length;
	if (m * n > maxCells) return undefined;
	const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
	for (let i = m - 1; i >= 0; i -= 1) {
		const row = dp[i];
		const nextRow = dp[i + 1];
		for (let j = n - 1; j >= 0; j -= 1) {
			row[j] = oldParagraphs[i] === newParagraphs[j] ? nextRow[j + 1] + 1 : Math.max(nextRow[j], row[j + 1]);
		}
	}
	const ops = [];
	let i = 0;
	let j = 0;
	while (i < m && j < n) {
		if (oldParagraphs[i] === newParagraphs[j]) {
			ops.push({ type: "equal", leftIndex: i, rightIndex: j });
			i += 1;
			j += 1;
		} else if (dp[i + 1][j] >= dp[i][j + 1]) {
			ops.push({ type: "delete", leftIndex: i, rightIndex: null });
			i += 1;
		} else {
			ops.push({ type: "insert", leftIndex: null, rightIndex: j });
			j += 1;
		}
	}
	while (i < m) {
		ops.push({ type: "delete", leftIndex: i, rightIndex: null });
		i += 1;
	}
	while (j < n) {
		ops.push({ type: "insert", leftIndex: null, rightIndex: j });
		j += 1;
	}
	return ops;
}

/**
 * 超预算时的退化对齐：按索引配对。
 *
 * 这里仍然区分「同位置且同文」与「不同」；设计只要求「按索引配对成 change」，
 * 但把恰好相同的段也标成 change 会让统计虚高。真正的代价是插入/删除会被
 * 压成 change，所以必须同时置 truncated:"diff-budget"。
 */
function indexOps(oldParagraphs, newParagraphs) {
	const ops = [];
	const total = Math.max(oldParagraphs.length, newParagraphs.length);
	for (let i = 0; i < total; i += 1) {
		const hasLeft = i < oldParagraphs.length;
		const hasRight = i < newParagraphs.length;
		if (hasLeft && hasRight && oldParagraphs[i] === newParagraphs[i]) {
			ops.push({ type: "equal", leftIndex: i, rightIndex: i });
		} else {
			if (hasLeft) ops.push({ type: "delete", leftIndex: i, rightIndex: null });
			if (hasRight) ops.push({ type: "insert", leftIndex: null, rightIndex: i });
		}
	}
	return ops;
}

function pushSegment(segments, kind, text) {
	if (text === "") return;
	const last = segments[segments.length - 1];
	if (last !== undefined && last.kind === kind) {
		last.text += text;
		return;
	}
	segments.push({ text, kind });
}

/**
 * 变更块内的字符级 LCS。
 *
 * 单段超过 `inlineMaxChars`、或字符积超过 `INLINE_DP_CELLS`、或两侧完全相同
 * 之外的退化情形，都返回整段 del/ins —— 结果依然正确，只是粒度粗。
 */
function inlineDiff(leftText, rightText, limits) {
	if (leftText === rightText) {
		const segment = [{ text: leftText, kind: "same" }];
		return { left: segment, right: [{ text: rightText, kind: "same" }] };
	}
	const leftChars = Array.from(leftText);
	const rightChars = Array.from(rightText);
	if (
		leftChars.length > limits.inlineMaxChars ||
		rightChars.length > limits.inlineMaxChars ||
		leftChars.length * rightChars.length > INLINE_DP_CELLS
	) {
		return {
			left: [{ text: leftText, kind: "del" }],
			right: [{ text: rightText, kind: "ins" }],
		};
	}
	const m = leftChars.length;
	const n = rightChars.length;
	const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
	for (let i = m - 1; i >= 0; i -= 1) {
		const row = dp[i];
		const nextRow = dp[i + 1];
		for (let j = n - 1; j >= 0; j -= 1) {
			row[j] = leftChars[i] === rightChars[j] ? nextRow[j + 1] + 1 : Math.max(nextRow[j], row[j + 1]);
		}
	}
	const left = [];
	const right = [];
	let i = 0;
	let j = 0;
	while (i < m && j < n) {
		if (leftChars[i] === rightChars[j]) {
			pushSegment(left, "same", leftChars[i]);
			pushSegment(right, "same", rightChars[j]);
			i += 1;
			j += 1;
		} else if (dp[i + 1][j] >= dp[i][j + 1]) {
			pushSegment(left, "del", leftChars[i]);
			i += 1;
		} else {
			pushSegment(right, "ins", rightChars[j]);
			j += 1;
		}
	}
	while (i < m) {
		pushSegment(left, "del", leftChars[i]);
		i += 1;
	}
	while (j < n) {
		pushSegment(right, "ins", rightChars[j]);
		j += 1;
	}
	return { left, right };
}

/**
 * 把 op 序列聚成行。
 *
 * 连续的删除 + 插入配成一条 `change` 行（这正是用户想看的「这句被改写成了
 * 那句」）；配对后剩下的各自成 `delete` / `insert`。配对顺序按出现顺序，
 * 不做相似度挑选 —— 追求确定性，让同一输入永远得到同一份 rows。
 */
function rowsFromOps(ops, oldParagraphs, newParagraphs, limits) {
	const rows = [];
	const pushDelete = (op) => {
		rows.push({
			kind: "delete",
			leftNo: op.leftIndex + 1,
			rightNo: null,
			left: [{ text: oldParagraphs[op.leftIndex], kind: "del" }],
			right: [],
		});
	};
	const pushInsert = (op) => {
		rows.push({
			kind: "insert",
			leftNo: null,
			rightNo: op.rightIndex + 1,
			left: [],
			right: [{ text: newParagraphs[op.rightIndex], kind: "ins" }],
		});
	};
	const pushPairs = (deletions, insertions) => {
		const pairs = Math.min(deletions.length, insertions.length);
		for (let k = 0; k < pairs; k += 1) {
			const deletion = deletions[k];
			const insertion = insertions[k];
			const inline = inlineDiff(
				oldParagraphs[deletion.leftIndex],
				newParagraphs[insertion.rightIndex],
				limits,
			);
			rows.push({
				kind: "change",
				leftNo: deletion.leftIndex + 1,
				rightNo: insertion.rightIndex + 1,
				left: inline.left,
				right: inline.right,
			});
		}
		for (let k = pairs; k < deletions.length; k += 1) pushDelete(deletions[k]);
		for (let k = pairs; k < insertions.length; k += 1) pushInsert(insertions[k]);
	};

	let i = 0;
	while (i < ops.length) {
		const op = ops[i];
		if (op.type === "equal") {
			const text = oldParagraphs[op.leftIndex];
			rows.push({
				kind: "equal",
				leftNo: op.leftIndex + 1,
				rightNo: op.rightIndex + 1,
				left: [{ text, kind: "same" }],
				right: [{ text, kind: "same" }],
			});
			i += 1;
			continue;
		}

		/*
		 * 一个非 equal 块里按**出现顺序**分组配对。当前 LCS 的平局规则通常把
		 * 删除排在插入之前，但这是实现细节，不是契约；万一将来出现
		 * 「插入 Y、删除 X」交替，把整块删除与插入分别收集再按下标配对，
		 * 会把 X→Y 错配，而真正的 X 还留在后面的插入里。
		 */
		while (i < ops.length && ops[i].type !== "equal") {
			if (ops[i].type === "delete") {
				const deletions = [];
				while (i < ops.length && ops[i].type === "delete") {
					deletions.push(ops[i]);
					i += 1;
				}
				const insertions = [];
				while (i < ops.length && ops[i].type === "insert") {
					insertions.push(ops[i]);
					i += 1;
				}
				pushPairs(deletions, insertions);
			} else {
				const insertions = [];
				while (i < ops.length && ops[i].type === "insert") {
					insertions.push(ops[i]);
					i += 1;
				}
				const deletions = [];
				while (i < ops.length && ops[i].type === "delete") {
					deletions.push(ops[i]);
					i += 1;
				}
				pushPairs(deletions, insertions);
			}
		}
	}
	return rows;
}

function countStats(rows) {
	const stats = { added: 0, removed: 0, changed: 0 };
	for (const row of rows) {
		if (row.kind === "insert") stats.added += 1;
		else if (row.kind === "delete") stats.removed += 1;
		else if (row.kind === "change") stats.changed += 1;
	}
	return stats;
}

function sideMeta(source, paragraphCount) {
	return {
		name: source.name,
		sha256: source.sha256,
		size: source.size,
		// parent design 用 unitCount，子任务设计用 paragraphs；两个字段同值，
		// 后续 store / 导出不论读哪个都不必再切换口径。
		paragraphs: paragraphCount,
		unitCount: paragraphCount,
	};
}

/** 对外回显的上限：只暴露 design.md 列出的三项，内部预算不混进契约。 */
function publicLimits(limits) {
	return {
		maxTextBytes: limits.maxTextBytes,
		maxParagraphs: limits.maxParagraphs,
		maxDpCells: limits.maxDpCells,
	};
}

/**
 * 核心编排：解析两侧来源 → 切段 → 对齐 → 内联差异 → 统计。
 *
 * 相同内容短路成 `rows: []`（契约固定，不返回「全 equal 行」）：界面据此显示
 * 空态，AI 解释与导出的语义也更直接。
 */
function buildResult(leftSource, rightSource, limits) {
	const leftParagraphs = splitParagraphs(leftSource.text);
	const rightParagraphs = splitParagraphs(rightSource.text);

	let truncated = leftSource.truncated || rightSource.truncated;
	let truncatedReason = leftSource.truncatedReason ?? rightSource.truncatedReason ?? null;
	if (leftParagraphs.length > limits.maxParagraphs || rightParagraphs.length > limits.maxParagraphs) {
		truncated = true;
		truncatedReason = truncatedReason ?? "paragraph-limit";
	}
	const leftKept = leftParagraphs.slice(0, limits.maxParagraphs);
	const rightKept = rightParagraphs.slice(0, limits.maxParagraphs);

	// 只在没有截断时短路：截断意味着我们只看到了前缀，声称「完全相同」会误导。
	if (!truncated && sameParagraphs(leftKept, rightKept)) {
		return {
			identical: true,
			truncated: false,
			truncatedReason: null,
			left: sideMeta(leftSource, leftParagraphs.length),
			right: sideMeta(rightSource, rightParagraphs.length),
			stats: { added: 0, removed: 0, changed: 0 },
			rows: [],
			limits: publicLimits(limits),
		};
	}

	let ops = lcsOps(leftKept, rightKept, limits.maxDpCells);
	if (ops === undefined) {
		ops = indexOps(leftKept, rightKept);
		truncated = true;
		truncatedReason = truncatedReason ?? "diff-budget";
	}
	const rows = rowsFromOps(ops, leftKept, rightKept, limits);

	return {
		identical: false,
		truncated,
		truncatedReason,
		left: sideMeta(leftSource, leftParagraphs.length),
		right: sideMeta(rightSource, rightParagraphs.length),
		stats: countStats(rows),
		rows,
		limits: publicLimits(limits),
	};
}

/**
 * 把纯文本包装成 `buildResult` 能接受的来源对象。
 *
 * `diffTexts` 不碰文件系统，但结果契约要与对照台完全一致（含 left/right 元信息），
 * 所以这里补齐 name / size / sha256 / truncated 四个字段，而不是另起一套结果形状。
 */
function textSourceOf(text, name) {
	const value = typeof text === "string" ? text : "";
	const bytes = Buffer.from(value, "utf8");
	return {
		name,
		sha256: sha256Of(bytes),
		size: bytes.length,
		text: value,
		truncated: false,
		truncatedReason: null,
	};
}

/**
 * 直接对照两段纯文本（批量文档工作台的逐份差异预览用）。
 *
 * 与 `compareDocuments` 共用同一套分段、对齐、内联差异与统计，只是省掉「取文」：
 * 调用方已经把原文与模型输出拿在内存里了。`compareDocuments` 的行为不受影响。
 *
 * @param {{ leftText?: string, rightText?: string, leftName?: string, rightName?: string, limits?: object }} [options]
 * @returns {object} 与 `compareDocuments` 成功时的 `result` 同形
 */
function diffTexts(options = {}) {
	const source = typeof options === "object" && options !== null ? options : {};
	const limits = normalizeLimits(source.limits);
	const leftName =
		typeof source.leftName === "string" && source.leftName !== "" ? source.leftName : "左侧";
	const rightName =
		typeof source.rightName === "string" && source.rightName !== "" ? source.rightName : "右侧";
	return buildResult(
		textSourceOf(source.leftText, leftName),
		textSourceOf(source.rightText, rightName),
		limits,
	);
}

/**
 * 对照两份文档。
 *
 * @param {{
 *   left: {kind:"file", path:string} | {kind:"version", key:string, versionId:string},
 *   right: {kind:"file", path:string} | {kind:"version", key:string, versionId:string},
 *   workspaceDir?: string,
 *   extract?: (path:string, offset?:number, limit?:number) => Promise<{text:string, truncated?:boolean, nextOffset?:number}>,
 *   readVersion?: (key:string, id:string) => {ok:boolean, bytes?:Buffer, reason?:string},
 *   readVersionMeta?: (key:string) => {path?:string} | undefined,
 *   limits?: Partial<typeof DEFAULT_LIMITS>,
 * }} options
 * @returns {Promise<{ok:true, result:object} | {ok:false, reason:string, message:string}>}
 */
export async function compareDocuments(options = {}) {
	const limits = normalizeLimits(options.limits);
	try {
		const leftSource = await loadSource(options.left, "左", options, limits);
		const rightSource = await loadSource(options.right, "右", options, limits);
		return { ok: true, result: buildResult(leftSource, rightSource, limits) };
	} catch (error) {
		if (error instanceof CompareFailure) return fail(error.reason, error.message);
		return fail("extract-failed", `对照失败：${errorMessage(error)}`);
	}
}

export {
	DEFAULT_LIMITS,
	EXTRACT_CHUNK_CHARS,
	FAILURE_REASONS,
	INLINE_DP_CELLS,
	SUPPORTED_SOURCE_LIST,
	TEXT_EXTENSIONS,
	diffTexts,
};
