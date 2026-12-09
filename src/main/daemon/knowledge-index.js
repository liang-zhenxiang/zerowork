/**
 * 本地资料问答的**索引与检索**（#640）。
 *
 * 这一层做四件事，全部在本地：
 *
 * 1. 扫描工作区里受支持的资料（docx / xlsx / pptx / pdf / md / txt）；
 * 2. 用 `doc-extract.js` 提取文本，切成约 800 字、10% 重叠的片段；
 * 3. 分词（CJK 二元组 + ASCII 词）并建一个 BM25 可用的倒排无关实现；
 * 4. 把文件元数据与片段原子写进 `<config>/knowledge/<workspaceKey>.json`。
 *
 * ## 为什么不是向量检索
 *
 * 目标不是「语义相似」，而是「用户问的词在资料里出现过」。BM25 可解释、零依赖、
 * 结果能指回片段；embedding 需要模型与索引体积，v1 不值得。检索不到时模型应
 * 明确说没有，而不是让相似度硬凑一个答案。
 *
 * ## 为什么索引不存全文之外的元数据
 *
 * 片段本身就是提取文本的切片；索引里只有文件元数据与片段。没有原始文件的第二份
 * 副本，删掉索引不会影响工作区。
 */
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import { getConfigDir } from "./config-paths.js";
import { extractDocument } from "./doc-extract.js";

/** 支持的扩展名（与成稿来源保持一致）。 */
const KNOWLEDGE_EXTENSIONS = new Set([".docx", ".xlsx", ".pptx", ".pdf", ".md", ".markdown", ".txt"]);
const KNOWLEDGE_PLAIN_EXTENSIONS = new Set([".md", ".markdown", ".txt"]);

/** 扫描/索引上限。 */
const KNOWLEDGE_MAX_FILES = 50;
const KNOWLEDGE_MAX_FILE_BYTES = 20 * 1024 * 1024;
const KNOWLEDGE_MAX_FILE_CHARS = 200_000;
const KNOWLEDGE_MAX_INDEX_BYTES = 20 * 1024 * 1024;

/** 分块参数。 */
const KNOWLEDGE_CHUNK_CHARS = 800;
const KNOWLEDGE_CHUNK_OVERLAP = 80;
const KNOWLEDGE_CHUNK_MIN_BREAK_RATIO = 0.6;

/** 检索参数。 */
const KNOWLEDGE_DEFAULT_LIMIT = 8;
const KNOWLEDGE_MAX_LIMIT = 12;
const BM25_K1 = 1.2;
const BM25_B = 0.75;

/** 索引文件后缀与临时文件后缀。 */
const KNOWLEDGE_INDEX_SUFFIX = ".json";
const KNOWLEDGE_TMP_SUFFIX = ".tmp";

class KnowledgeIndexError extends Error {
	constructor(code, message) {
		super(message);
		this.name = "KnowledgeIndexError";
		this.code = code;
	}
}

function workspaceKey(workspace) {
	return createHash("sha256").update(resolve(workspace)).digest("hex").slice(0, 16);
}

function knowledgeDir(dir) {
	return dir ?? join(getConfigDir(), "knowledge");
}

function knowledgeIndexPath(workspace, dir) {
	return join(knowledgeDir(dir), `${workspaceKey(workspace)}${KNOWLEDGE_INDEX_SUFFIX}`);
}

function normalizeText(text) {
	return text.replace(/\r\n?/gu, "\n").replace(/\u0000/gu, "");
}

/** 递归列出工作区内的候选文件（相对路径，排序、跳过隐藏目录/node_modules/.git/符号链接）。 */
function scanWorkspace(workspace) {
	const root = resolve(workspace);
	const results = [];
	const walk = (dir) => {
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		entries.sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN"));
		for (const entry of entries) {
			if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
			const abs = join(dir, entry.name);
			if (entry.isSymbolicLink()) continue;
			if (entry.isDirectory()) {
				walk(abs);
				continue;
			}
			if (!entry.isFile()) continue;
			const ext = extname(entry.name).toLowerCase();
			if (!KNOWLEDGE_EXTENSIONS.has(ext)) continue;
			results.push(relative(root, abs).split(sep).join("/"));
		}
	};
	walk(root);
	return results;
}

function sha256Bytes(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
}

/**
 * 切块：目标 800 字、10% 重叠；优先在窗口后半段的换行处断开。
 * 返回的 start/end 是提取文本的偏移（end 不含），text 为切片原文。
 */
function chunkText(text, options = {}) {
	const source = typeof text === "string" ? text : "";
	const size = options.size ?? KNOWLEDGE_CHUNK_CHARS;
	const overlap = options.overlap ?? KNOWLEDGE_CHUNK_OVERLAP;
	const chunks = [];
	let start = 0;
	while (start < source.length) {
		let end = Math.min(start + size, source.length);
		if (end < source.length) {
			const minBreak = start + Math.floor(size * KNOWLEDGE_CHUNK_MIN_BREAK_RATIO);
			const newline = source.lastIndexOf("\n", end);
			if (newline >= minBreak) end = newline + 1;
		}
		chunks.push({ start, end, text: source.slice(start, end) });
		if (end >= source.length) break;
		start = Math.max(end - overlap, start + 1);
	}
	return chunks;
}

const CJK_RE = /[㐀-䶿一-鿿豈-﫿]/u;
const ASCII_WORD_RE = /[a-z0-9_]/u;

/**
 * 分词：ASCII/数字词（长度 ≥2）小写；CJK 连续串取二元组，单字查询保留单字。
 * 返回保留重复的词项数组（BM25 的 tf 直接数频次）。
 */
function tokenize(text) {
	const tokens = [];
	const source = String(text).toLowerCase();
	let index = 0;
	while (index < source.length) {
		const char = source[index];
		if (ASCII_WORD_RE.test(char)) {
			let end = index + 1;
			while (end < source.length && ASCII_WORD_RE.test(source[end])) end += 1;
			const word = source.slice(index, end);
			if (word.length >= 2) tokens.push(word);
			index = end;
			continue;
		}
		if (CJK_RE.test(char)) {
			let end = index + 1;
			while (end < source.length && CJK_RE.test(source[end])) end += 1;
			const run = source.slice(index, end);
			if (run.length === 1) {
				tokens.push(run);
			} else {
				for (let at = 0; at < run.length - 1; at += 1) {
					tokens.push(run.slice(at, at + 2));
				}
			}
			index = end;
			continue;
		}
		index += 1;
	}
	return tokens;
}

function termFrequencies(tokens) {
	const map = new Map();
	for (const token of tokens) map.set(token, (map.get(token) ?? 0) + 1);
	return map;
}

/** 去掉提取器在截断时附加的续读提示行。 */
function stripContinuation(text) {
	return text
		.replace(/\[已显示第 [\d-]+ 字符。继续读请用 offset=\d+\]\s*$/u, "")
		.replace(/\[共 \d+ 页，已显示第 [\d-]+ 页。继续读请用 offset=\d+\]\s*$/u, "");
}

async function extractCapped(extract, path, cap) {
	let offset = 1;
	let out = "";
	for (let round = 0; round < 20 && out.length < cap; round += 1) {
		const result = await extract(path, offset, cap - out.length);
		out += stripContinuation(result.text);
		if (result.truncated !== true || result.nextOffset === void 0) break;
		if (result.nextOffset === offset) break;
		offset = result.nextOffset;
	}
	return out.slice(0, cap);
}

async function readSourceText(workspace, relPath, extract) {
	const abs = join(resolve(workspace), relPath.split("/").join(sep));
	if (KNOWLEDGE_PLAIN_EXTENSIONS.has(extname(relPath).toLowerCase())) {
		return normalizeText(readFileSync(abs, "utf8")).slice(0, KNOWLEDGE_MAX_FILE_CHARS);
	}
	const text = await extractCapped(extract, abs, KNOWLEDGE_MAX_FILE_CHARS);
	return normalizeText(text);
}

function emptyIndex(workspace) {
	return {
		schemaVersion: 1,
		workspace: resolve(workspace),
		builtAt: 0,
		files: [],
		chunks: [],
		skipped: [],
	};
}

function readRawIndex(workspace, dir) {
	const path = knowledgeIndexPath(workspace, dir);
	if (!existsSync(path)) return { index: undefined, needsRebuild: true, reason: "empty" };
	let raw;
	try {
		raw = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return { index: undefined, needsRebuild: true, reason: "corrupt" };
	}
	if (
		typeof raw !== "object" ||
		raw === null ||
		raw.schemaVersion !== 1 ||
		raw.workspace !== resolve(workspace) ||
		!Array.isArray(raw.files) ||
		!Array.isArray(raw.chunks)
	) {
		return { index: undefined, needsRebuild: true, reason: "corrupt" };
	}
	return { index: raw, needsRebuild: false };
}

function writeIndex(workspace, index, dir) {
	const path = knowledgeIndexPath(workspace, dir);
	mkdirSync(knowledgeDir(dir), { recursive: true });
	const bytes = `${JSON.stringify(index)}\n`;
	if (Buffer.byteLength(bytes, "utf8") > KNOWLEDGE_MAX_INDEX_BYTES) {
		throw new KnowledgeIndexError("too-large", "索引超过 20 MiB，请减少索引文件或拆分工作区");
	}
	const tmp = `${path}${KNOWLEDGE_TMP_SUFFIX}`;
	writeFileSync(tmp, bytes, "utf8");
	renameSync(tmp, path);
}

/**
 * 建立/重建索引。
 *
 * @param {object} options
 * @param {string} options.workspace
 * @param {Function} [options.extract] 提取器注入（测试）
 * @param {string} [options.dir] 索引目录（测试）
 * @param {number} [options.now]
 */
async function buildKnowledgeIndex(options = {}) {
	const workspace = options.workspace;
	if (typeof workspace !== "string" || workspace === "") {
		throw new KnowledgeIndexError("bad-request", "缺少工作区目录");
	}
	if (!existsSync(workspace) || !statSync(workspace).isDirectory()) {
		throw new KnowledgeIndexError("bad-request", `工作区目录不存在：${workspace}`);
	}
	const extract = options.extract ?? extractDocument;
	const old = readRawIndex(workspace, options.dir).index;
	const oldFiles = new Map((old?.files ?? []).map((file) => [file.path, file]));
	const oldChunksByPath = new Map();
	for (const chunk of old?.chunks ?? []) {
		const list = oldChunksByPath.get(chunk.path) ?? [];
		list.push(chunk);
		oldChunksByPath.set(chunk.path, list);
	}

	const allFiles = scanWorkspace(workspace);
	const candidates = allFiles.slice(0, KNOWLEDGE_MAX_FILES);
	const skipped = [];
	const files = [];
	const rawChunks = [];
	for (const path of candidates) {
		const abs = join(resolve(workspace), path.split("/").join(sep));
		let stats;
		try {
			stats = statSync(abs);
		} catch (error) {
			skipped.push({ path, reason: `无法读取文件信息：${error instanceof Error ? error.message : String(error)}` });
			continue;
		}
		if (!stats.isFile()) continue;
		if (stats.size > KNOWLEDGE_MAX_FILE_BYTES) {
			skipped.push({ path, reason: "超过 20 MiB" });
			continue;
		}
		let bytes;
		try {
			bytes = readFileSync(abs);
		} catch (error) {
			skipped.push({ path, reason: `读取失败：${error instanceof Error ? error.message : String(error)}` });
			continue;
		}
		const sha256 = sha256Bytes(bytes);
		const previous = oldFiles.get(path);
		if (previous !== undefined && previous.mtimeMs === stats.mtimeMs && previous.sha256 === sha256) {
			for (const chunk of oldChunksByPath.get(path) ?? []) rawChunks.push(chunk);
			files.push({ ...previous, chunkCount: (oldChunksByPath.get(path) ?? []).length });
			continue;
		}
		let text;
		try {
			text = await readSourceText(workspace, path, extract);
		} catch (error) {
			skipped.push({ path, reason: `解析失败：${error instanceof Error ? error.message : String(error)}` });
			continue;
		}
		const pieces = chunkText(text);
		for (const piece of pieces) rawChunks.push({ path, start: piece.start, end: piece.end, text: piece.text });
		files.push({
			path,
			mtimeMs: stats.mtimeMs,
			sha256,
			status: "indexed",
			chunkCount: pieces.length,
			chars: text.length,
			...(text.length >= KNOWLEDGE_MAX_FILE_CHARS ? { truncated: true } : {}),
		});
	}
	if (allFiles.length > KNOWLEDGE_MAX_FILES) {
		skipped.push({ path: "", reason: `超过 ${KNOWLEDGE_MAX_FILES} 个文件上限，其余未索引` });
	}
	const chunks = rawChunks.map((chunk, index) => ({ ...chunk, id: `k${index + 1}` }));
	const index = {
		schemaVersion: 1,
		workspace: resolve(workspace),
		builtAt: typeof options.now === "number" ? options.now : Date.now(),
		files,
		chunks,
		skipped,
	};
	writeIndex(workspace, index, options.dir);
	return index;
}

/** 读索引状态（不回片段全文）。 */
function readKnowledgeIndex(workspace, options = {}) {
	const { index, needsRebuild, reason } = readRawIndex(workspace, options.dir);
	if (index === undefined) {
		return { index: emptyIndex(workspace), needsRebuild: true, reason };
	}
	return { index, needsRebuild, reason: "" };
}

/** 状态摘要（IPC 用）。 */
function knowledgeStatus(workspace, options = {}) {
	const { index, needsRebuild, reason } = readKnowledgeIndex(workspace, options);
	return {
		builtAt: index.builtAt,
		fileCount: index.files.length,
		chunkCount: index.chunks.length,
		skipped: index.skipped ?? [],
		needsRebuild,
		...(reason === "" ? {} : { reason }),
	};
}

/**
 * BM25 检索。返回命中片段（含分数与文件名），不返回整份索引。
 *
 * @returns {{ chunks: Array<{id,path,name,start,end,text,score}>, reason: string }}
 */
function searchKnowledge(workspace, query, options = {}) {
	const text = typeof query === "string" ? query.trim() : "";
	if (text === "") return { chunks: [], reason: "empty-query" };
	const { index, needsRebuild } = readKnowledgeIndex(workspace, options);
	if (needsRebuild || index.chunks.length === 0) return { chunks: [], reason: "empty-index" };
	const queryTerms = [...new Set(tokenize(text))];
	if (queryTerms.length === 0) return { chunks: [], reason: "empty-query" };
	const limit = Math.min(Math.max(Number.isInteger(options.limit) ? options.limit : KNOWLEDGE_DEFAULT_LIMIT, 1), KNOWLEDGE_MAX_LIMIT);
	const prepared = index.chunks.map((chunk) => {
		const tokens = tokenize(chunk.text);
		return { chunk, tokens, tf: termFrequencies(tokens), length: tokens.length };
	});
	const total = prepared.length;
	const averageLength = prepared.reduce((sum, item) => sum + item.length, 0) / Math.max(total, 1);
	const documentFrequency = new Map();
	for (const term of queryTerms) {
		let count = 0;
		for (const item of prepared) if (item.tf.has(term)) count += 1;
		documentFrequency.set(term, count);
	}
	const scored = prepared.map((item) => {
		let score = 0;
		for (const term of queryTerms) {
			const tf = item.tf.get(term) ?? 0;
			if (tf === 0) continue;
			const df = documentFrequency.get(term) ?? 0;
			const idf = Math.log(1 + (total - df + 0.5) / (df + 0.5));
			const denominator = tf + BM25_K1 * (1 - BM25_B + (BM25_B * item.length) / Math.max(averageLength, 1));
			score += idf * ((tf * (BM25_K1 + 1)) / denominator);
		}
		return { ...item, score };
	});
	const hits = scored
		.filter((item) => item.score > 0)
		.sort((a, b) => b.score - a.score)
		.slice(0, limit)
		.map((item) => ({
			id: item.chunk.id,
			path: item.chunk.path,
			name: basename(item.chunk.path),
			start: item.chunk.start,
			end: item.chunk.end,
			text: item.chunk.text,
			score: Math.round(item.score * 1000) / 1000,
		}));
	return { chunks: hits, reason: hits.length === 0 ? "no-match" : "" };
}

/** 删除索引（重建/清理）。 */
function clearKnowledgeIndex(workspace, options = {}) {
	rmSync(knowledgeIndexPath(workspace, options.dir), { force: true });
	return { cleared: true };
}

export {
	BM25_B,
	BM25_K1,
	KNOWLEDGE_CHUNK_CHARS,
	KNOWLEDGE_CHUNK_OVERLAP,
	KNOWLEDGE_DEFAULT_LIMIT,
	KNOWLEDGE_EXTENSIONS,
	KNOWLEDGE_MAX_FILES,
	KNOWLEDGE_MAX_FILE_BYTES,
	KNOWLEDGE_MAX_FILE_CHARS,
	KNOWLEDGE_MAX_INDEX_BYTES,
	KNOWLEDGE_MAX_LIMIT,
	KnowledgeIndexError,
	buildKnowledgeIndex,
	chunkText,
	clearKnowledgeIndex,
	knowledgeIndexPath,
	knowledgeStatus,
	readKnowledgeIndex,
	scanWorkspace,
	searchKnowledge,
	tokenize,
	workspaceKey,
};
