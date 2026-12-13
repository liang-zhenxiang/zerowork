/**
 * 文档对照记录与 AI 变更说明的存储（#668）。
 *
 * 对照台要回答两类问题：「这次对照的差异块是什么」与「模型对每处改动说了什么」。
 * 两者都落盘在 `<config>/doc-compares/<id>.json`，一条对照一个 JSON —— 与
 * `report-drafts.js` / `knowledge-answers.js` 同一套纪律：
 *
 * - 原子写（临时文件 + rename）；
 * - id 只允许 `cmp-<base36 time>-<6 位 hex>` / `exp-…`，拒绝路径穿越；
 * - 读取坏记录返回 `undefined`，不抛错（一条坏文件不该让对照台空白）；
 * - 超过条数上限丢最旧的；
 * - 单条 JSON 上限 512 KiB，**超限不保存**（返回 `{ok:false, reason:"too-large"}`），
 *   而不是写一份截断记录 —— 截断后 hunk 与引用对不上，比没有更危险。
 *
 * ## 为什么引用要「逐字核验」
 *
 * `doc_compare_explain` 的引文不是给界面看的装饰，而是「这句话确实在原文里」
 * 的承诺。核验复用 `report-evidence.js` 的 `normalizeQuote`：CRLF → LF、去零宽、
 * NFKC、空白折叠、去首尾空白后，引文必须是该 hunk 该侧原文的**连续子串**。
 * 任何一条失败都**整体拒绝**（不保存半份解释），错误里指出第几条 —— 模型据此
 * 能自己改，用户也能判断是「引用写错了」还是「模型在编」。
 *
 * ## hunkId 的口径
 *
 * 对照记录的 `rows` 只保留**非 equal** 行，按顺序编号 `h0`、`h1`……。这与
 * `doc_compare_read` 只回非 equal 行是同一口径：引用永远指向一个真实差异块，
 * 不会指到「相同段落」上（那种引用没有解释价值，还会让导航失去落点）。
 */
import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { getConfigDir } from "./config-paths.js";
import {
	EVIDENCE_MAX_CHARS,
	EVIDENCE_MIN_CHARS,
	isEvidenceQuoteLengthValid,
	normalizeQuote,
} from "./report-evidence.js";

/** 对照 id 前缀与格式（与 report-drafts 同构，只换前缀）。 */
const COMPARE_ID_PREFIX = "cmp-";
const COMPARE_ID_RE = /^cmp-[a-z0-9]+-[a-f0-9]{6}$/;

/** 解释 id 前缀与格式。 */
const EXPLANATION_ID_PREFIX = "exp-";
const EXPLANATION_ID_RE = /^exp-[a-z0-9]+-[a-f0-9]{6}$/;

const COMPARE_EXT = ".json";
const COMPARE_TMP_SUFFIX = ".tmp";

/** 同时保留的对照记录条数。 */
const COMPARE_MAX_ENTRIES = 20;

/** 单条对照 JSON 的上限。超过就不保存（见文件头）。 */
const COMPARE_MAX_BYTES = 512 * 1024;

/** 一条解释的摘要上限。 */
const SUMMARY_MAX_CHARS = 2000;

/** 一条对照最多保存的解释条数。 */
const EXPLANATION_MAX_ENTRIES = 20;

/** 一条解释最多的引用条数。 */
const CITATION_MAX_ENTRIES = 20;

/** 合法的引用侧。 */
const SIDES = new Set(["left", "right"]);

/** 只保留非 equal 行 —— 与 doc_compare_read 的口径一致。 */
const HUNK_KINDS = new Set(["insert", "delete", "change"]);

class DocCompareStoreError extends Error {
	constructor(code, message) {
		super(message);
		this.name = "DocCompareStoreError";
		this.code = code;
	}
}

function isPlainObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function comparesDir(dir) {
	return dir ?? join(getConfigDir(), "doc-compares");
}

function comparePath(id, dir) {
	return join(comparesDir(dir), `${id}${COMPARE_EXT}`);
}

function isCompareId(id) {
	return typeof id === "string" && COMPARE_ID_RE.test(id);
}

function isExplanationId(id) {
	return typeof id === "string" && EXPLANATION_ID_RE.test(id);
}

function makeId(prefix, at) {
	return `${prefix}${Math.trunc(at).toString(36)}-${randomBytes(3).toString("hex")}`;
}

/** 把引擎的 segments 收敛成存储形状（丢掉空片段，kind 缺省 same）。 */
function normalizeSegments(segments) {
	if (!Array.isArray(segments)) return [];
	const result = [];
	for (const segment of segments) {
		if (!isPlainObject(segment) || typeof segment.text !== "string" || segment.text === "") continue;
		result.push({ text: segment.text, kind: typeof segment.kind === "string" ? segment.kind : "same" });
	}
	return result;
}

/** 某一侧原文 = 该侧 segments 文本拼接。 */
function segmentsText(segments) {
	const list = Array.isArray(segments) ? segments : [];
	let text = "";
	for (const segment of list) {
		if (isPlainObject(segment) && typeof segment.text === "string") text += segment.text;
	}
	return text;
}

function pickSideMeta(meta) {
	if (!isPlainObject(meta)) return { name: "", sha256: "", size: 0 };
	return {
		name: typeof meta.name === "string" ? meta.name : "",
		sha256: typeof meta.sha256 === "string" ? meta.sha256 : "",
		size: Number.isFinite(meta.size) && meta.size >= 0 ? Math.trunc(meta.size) : 0,
	};
}

function pickCount(value) {
	return Number.isInteger(value) && value >= 0 ? value : 0;
}

/**
 * 由引擎结果生成一条对照记录（纯计算）。
 *
 * `id` / `at` 可注入，便于单测钉住 id 与排序；生产不传。
 */
function buildCompareRecord(result, options = {}) {
	if (!isPlainObject(result)) {
		throw new DocCompareStoreError("bad-request", "对照结果不完整");
	}
	const rows = [];
	for (const row of Array.isArray(result.rows) ? result.rows : []) {
		if (!isPlainObject(row) || !HUNK_KINDS.has(row.kind)) continue;
		rows.push({
			hunkId: `h${rows.length}`,
			kind: row.kind,
			left: normalizeSegments(row.left),
			right: normalizeSegments(row.right),
		});
	}
	const at = Number.isFinite(options.at) ? Math.trunc(options.at) : Date.now();
	return {
		id: isCompareId(options.id) ? options.id : makeId(COMPARE_ID_PREFIX, at),
		at,
		left: pickSideMeta(result.left),
		right: pickSideMeta(result.right),
		stats: {
			added: pickCount(result.stats?.added),
			removed: pickCount(result.stats?.removed),
			changed: pickCount(result.stats?.changed),
		},
		truncated: result.truncated === true,
		truncatedReason: typeof result.truncatedReason === "string" ? result.truncatedReason : null,
		rows,
		explanations: [],
	};
}

/**
 * 读取时重建 hunkId：始终从 `h0` 连续编号。
 *
 * 这样即使磁盘上的记录被手工改过（hunkId 跳号 / 重复），引用跳转与
 * `changeRows` 的下标也仍然对得上。旧 id 通过 `rawIdToHunk` 映射回来，
 * 映射不到的引用让整条解释作废（宁可少一条，也不指向错误的差异块）。
 */
function reindexRows(rawRows) {
	const rawIdToHunk = new Map();
	const rows = [];
	for (const rawRow of Array.isArray(rawRows) ? rawRows : []) {
		if (!isPlainObject(rawRow) || !HUNK_KINDS.has(rawRow.kind)) continue;
		const hunkId = `h${rows.length}`;
		if (typeof rawRow.hunkId === "string") rawIdToHunk.set(rawRow.hunkId, hunkId);
		rows.push({
			hunkId,
			kind: rawRow.kind,
			left: normalizeSegments(rawRow.left),
			right: normalizeSegments(rawRow.right),
		});
	}
	return { rows, rawIdToHunk };
}

function normalizeCitation(raw, hunksById, rawIdToHunk) {
	if (!isPlainObject(raw)) return undefined;
	const rawHunkId = typeof raw.hunkId === "string" ? raw.hunkId : "";
	const hunkId = rawIdToHunk.get(rawHunkId) ?? (hunksById.has(rawHunkId) ? rawHunkId : undefined);
	if (hunkId === undefined) return undefined;
	const side = raw.side;
	if (!SIDES.has(side)) return undefined;
	const quote = typeof raw.quote === "string" ? raw.quote.trim() : "";
	if (!isEvidenceQuoteLengthValid(quote)) return undefined;
	const hunk = hunksById.get(hunkId);
	if (!normalizeQuote(segmentsText(hunk[side])).includes(normalizeQuote(quote))) return undefined;
	return { hunkId, side, quote };
}

function normalizeExplanation(raw, hunksById, rawIdToHunk) {
	if (!isPlainObject(raw) || !isExplanationId(raw.id)) return undefined;
	const summary = typeof raw.summary === "string" ? raw.summary.trim() : "";
	if (summary === "" || summary.length > SUMMARY_MAX_CHARS) return undefined;
	const rawCitations = Array.isArray(raw.citations) ? raw.citations : [];
	if (rawCitations.length === 0 || rawCitations.length > CITATION_MAX_ENTRIES) return undefined;
	const citations = [];
	for (const item of rawCitations) {
		const citation = normalizeCitation(item, hunksById, rawIdToHunk);
		if (citation === undefined) return undefined;
		citations.push(citation);
	}
	const at = Number.isFinite(raw.at) ? Math.trunc(raw.at) : Date.now();
	const explanation = { id: raw.id, at, summary, citations };
	if (typeof raw.model === "string" && raw.model.trim() !== "") explanation.model = raw.model.trim();
	return explanation;
}

/** 结构校验：任何一层不对都返回 `undefined`（一条坏记录不该让对照台空白）。 */
function normalizeCompareRecord(raw) {
	if (!isPlainObject(raw) || !isCompareId(raw.id)) return undefined;
	const at = Number.isFinite(raw.at) ? Math.trunc(raw.at) : Date.now();
	const { rows, rawIdToHunk } = reindexRows(raw.rows);
	const hunksById = new Map(rows.map((row) => [row.hunkId, row]));
	const explanations = [];
	for (const item of Array.isArray(raw.explanations) ? raw.explanations : []) {
		const explanation = normalizeExplanation(item, hunksById, rawIdToHunk);
		if (explanation !== undefined) explanations.push(explanation);
	}
	return {
		id: raw.id,
		at,
		left: pickSideMeta(raw.left),
		right: pickSideMeta(raw.right),
		stats: {
			added: pickCount(raw.stats?.added),
			removed: pickCount(raw.stats?.removed),
			changed: pickCount(raw.stats?.changed),
		},
		truncated: raw.truncated === true,
		truncatedReason: typeof raw.truncatedReason === "string" ? raw.truncatedReason : null,
		rows,
		// 只保留最新 20 条：磁盘上如果有更旧的版本（手工改过 / 旧上限），
		// 读取时按「最新的那批」收敛，与 appendExplanation 的裁剪口径一致。
		explanations: explanations.slice(-EXPLANATION_MAX_ENTRIES),
	};
}

function readRecordFile(path) {
	/*
	 * 读取也要有上限：配置目录里的文件理论上只由本模块写入，但「损坏当空」的
	 * 另一半是「不要为了解析一条坏记录把几百 MiB 读进内存」。超过保存上限的文件
	 * 一定不是我们写的，直接当空。
	 */
	let size;
	try {
		size = statSync(path).size;
	} catch {
		return undefined;
	}
	if (size > COMPARE_MAX_BYTES) return undefined;
	let parsed;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return undefined;
	}
	return normalizeCompareRecord(parsed);
}

/** 扫描目录里的对照记录，按时间倒序；坏文件计入 `skipped`。 */
function scan(dir) {
	let names;
	try {
		names = readdirSync(comparesDir(dir));
	} catch {
		return { records: [], files: [], skipped: 0 };
	}
	const records = [];
	const files = [];
	let skipped = 0;
	for (const name of names) {
		if (!name.endsWith(COMPARE_EXT)) continue;
		const id = name.slice(0, -COMPARE_EXT.length);
		if (!isCompareId(id)) continue;
		const path = join(comparesDir(dir), name);
		const record = readRecordFile(path);
		if (record === undefined) {
			skipped += 1;
			continue;
		}
		records.push(record);
		files.push({ id, at: record.at, origin: path });
	}
	const byNewest = (a, b) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
	records.sort(byNewest);
	files.sort(byNewest);
	return { records, files, skipped };
}

function prune(dir) {
	const { files } = scan(dir);
	let dropped = 0;
	for (const file of files.slice(COMPARE_MAX_ENTRIES)) {
		try {
			rmSync(file.origin, { force: true });
			dropped += 1;
		} catch {
			// 删不掉不影响新记录；下一次保存会再试。
		}
	}
	return dropped;
}

/**
 * 保存一次对照结果。
 *
 * 返回 `{ ok:true, id, record }` 或 `{ ok:false, reason:"too-large", message }`。
 * **超限不写文件**：一份被截断的记录会让 hunk 与引用对不上，界面却以为它有据可查。
 */
function saveCompare(result, options = {}) {
	const record = buildCompareRecord(result, options);
	const serialized = `${JSON.stringify(record, null, 2)}\n`;
	const bytes = Buffer.byteLength(serialized, "utf8");
	if (bytes > COMPARE_MAX_BYTES) {
		return {
			ok: false,
			reason: "too-large",
			message: `对照记录约 ${Math.ceil(bytes / 1024)} KiB，超过 ${Math.round(COMPARE_MAX_BYTES / 1024)} KiB 上限，未保存；AI 变更说明不可用。`,
		};
	}
	const dir = comparesDir(options.dir);
	mkdirSync(dir, { recursive: true });
	const target = comparePath(record.id, options.dir);
	const tmp = `${target}${COMPARE_TMP_SUFFIX}`;
	writeFileSync(tmp, serialized, "utf8");
	renameSync(tmp, target);
	prune(options.dir);
	return { ok: true, id: record.id, record };
}

/** 读一条完整对照记录；不存在 / 损坏 / id 非法返回 `undefined`，不抛错。 */
function readCompareRecord(id, options = {}) {
	if (!isCompareId(id)) return undefined;
	const path = comparePath(id, options.dir);
	if (!existsSync(path)) return undefined;
	return readRecordFile(path);
}

/**
 * 追加一条解释。
 *
 * 校验顺序是刻意的：先把**所有**引用逐条核验完，再决定是否写盘 —— 任何一条
 * 失败都整体拒绝，错误里指出第几条。不会出现「一半的引用是真的」这种记录。
 *
 * 成功返回 `{ ok:true, explanation, record }`；失败返回
 * `{ ok:false, reason, message, errors? }`，不抛错。
 */
function appendExplanation(id, input = {}, options = {}) {
	if (!isCompareId(id)) {
		return { ok: false, reason: "unknown", message: `对照记录 id 格式不正确：${String(id)}` };
	}
	const record = readCompareRecord(id, options);
	if (record === undefined) {
		return { ok: false, reason: "unknown", message: `找不到对照记录 ${id}（可能已被清理），请让用户在对照台重新对照一次。` };
	}
	const summary = typeof input.summary === "string" ? input.summary.trim() : "";
	if (summary === "") {
		return { ok: false, reason: "invalid-summary", message: "解释摘要不能为空。" };
	}
	if (summary.length > SUMMARY_MAX_CHARS) {
		return { ok: false, reason: "invalid-summary", message: `解释摘要超过 ${SUMMARY_MAX_CHARS} 字，请精简。` };
	}
	const rawCitations = Array.isArray(input.citations) ? input.citations : [];
	if (rawCitations.length === 0) {
		return { ok: false, reason: "invalid-citation", message: "解释至少要有一条引用。" };
	}
	if (rawCitations.length > CITATION_MAX_ENTRIES) {
		return { ok: false, reason: "invalid-citation", message: `一条解释最多 ${CITATION_MAX_ENTRIES} 条引用。` };
	}

	const hunksById = new Map(record.rows.map((row) => [row.hunkId, row]));
	const citations = [];
	const errors = [];
	rawCitations.forEach((item, index) => {
		const where = `第 ${index + 1} 条引用`;
		if (!isPlainObject(item)) {
			errors.push({ index, reason: `${where}格式不正确` });
			return;
		}
		const hunkId = typeof item.hunkId === "string" ? item.hunkId : "";
		const side = item.side;
		const quote = typeof item.quote === "string" ? item.quote.trim() : "";
		const hunk = hunksById.get(hunkId);
		if (hunk === undefined) {
			errors.push({ index, reason: `${where}引用了不存在的差异块：${hunkId || "(空)"}` });
			return;
		}
		if (!SIDES.has(side)) {
			errors.push({ index, reason: `${where}的 side 必须是 left 或 right` });
			return;
		}
		if (!isEvidenceQuoteLengthValid(quote)) {
			errors.push({
				index,
				reason: `${where}的引文长度必须在 ${EVIDENCE_MIN_CHARS}–${EVIDENCE_MAX_CHARS} 字之间（当前 ${normalizeQuote(quote).length} 字）`,
			});
			return;
		}
		const sourceText = normalizeQuote(segmentsText(hunk[side]));
		if (!sourceText.includes(normalizeQuote(quote))) {
			errors.push({
				index,
				reason: `${where}的引文不在该差异块的${side === "left" ? "左侧" : "右侧"}原文中（必须是逐字连续的片段）`,
			});
			return;
		}
		citations.push({ hunkId, side, quote });
	});
	if (errors.length > 0) {
		const rest = errors.length > 1 ? `；另有 ${errors.length - 1} 条引用不合法` : "";
		return { ok: false, reason: "invalid-citation", errors, message: `${errors[0].reason}${rest}` };
	}

	const at = Number.isFinite(options.at) ? Math.trunc(options.at) : Date.now();
	const explanation = { id: makeId(EXPLANATION_ID_PREFIX, at), at, summary, citations };
	const model = typeof input.model === "string" ? input.model.trim() : "";
	if (model !== "") explanation.model = model;
	const explanations = [...record.explanations, explanation].slice(-EXPLANATION_MAX_ENTRIES);
	const next = { ...record, explanations };
	const serialized = `${JSON.stringify(next, null, 2)}\n`;
	if (Buffer.byteLength(serialized, "utf8") > COMPARE_MAX_BYTES) {
		return { ok: false, reason: "too-large", message: "这条解释保存后超过 512 KiB 上限，未保存。" };
	}
	const dir = comparesDir(options.dir);
	mkdirSync(dir, { recursive: true });
	const target = comparePath(record.id, options.dir);
	const tmp = `${target}${COMPARE_TMP_SUFFIX}`;
	writeFileSync(tmp, serialized, "utf8");
	renameSync(tmp, target);
	return { ok: true, explanation, record: next };
}

/** 列出一条对照的解释；对照不存在返回 `{ok:false, reason:"unknown"}`。 */
function listExplanations(id, options = {}) {
	if (!isCompareId(id)) {
		return { ok: false, reason: "unknown", message: `对照记录 id 格式不正确：${String(id)}` };
	}
	const record = readCompareRecord(id, options);
	if (record === undefined) {
		return { ok: false, reason: "unknown", message: `找不到对照记录 ${id}（可能已被清理）。` };
	}
	return { ok: true, explanations: record.explanations };
}

export {
	CITATION_MAX_ENTRIES,
	COMPARE_ID_RE,
	COMPARE_MAX_BYTES,
	COMPARE_MAX_ENTRIES,
	DocCompareStoreError,
	EXPLANATION_MAX_ENTRIES,
	SUMMARY_MAX_CHARS,
	appendExplanation,
	buildCompareRecord,
	isCompareId,
	listExplanations,
	normalizeCompareRecord,
	readCompareRecord,
	saveCompare,
	segmentsText,
};
