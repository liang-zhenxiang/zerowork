/**
 * 知识库回答记录（#641）：工作台按 id 读取的**快照**。
 *
 * 回答里的引用不只存 chunkId：还复制当时的文件路径、片段文本与偏移。索引重建后
 * chunkId 可能被重新编号，只有快照能让旧回答继续可读、可核对。
 *
 * 与 report-drafts 同一套存储纪律：原子写、坏记录忽略、id 校验、最多 50 条。
 */
import { createHash, randomBytes } from "node:crypto";
import { unlinkSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getConfigDir } from "./config-paths.js";

const ANSWER_ID_PREFIX = "answer-";
const ANSWER_ID_RE = /^answer-[a-z0-9]+-[a-f0-9]{6}$/;
const ANSWER_EXT = ".json";
const ANSWER_TMP_SUFFIX = ".tmp";
const ANSWER_MAX_ENTRIES = 50;
const ANSWER_MAX_BYTES = 256 * 1024;
const ANSWER_MAX_QUESTION = 2000;
const ANSWER_MAX_TEXT = 8000;
const ANSWER_MAX_CITATIONS = 12;

class KnowledgeAnswerError extends Error {
	constructor(code, message) {
		super(message);
		this.name = "KnowledgeAnswerError";
		this.code = code;
	}
}

function answersDir(dir) {
	return dir ?? join(getConfigDir(), "knowledge-answers");
}

function answerPath(id, dir) {
	return join(answersDir(dir), `${id}${ANSWER_EXT}`);
}

function isAnswerId(id) {
	return typeof id === "string" && ANSWER_ID_RE.test(id);
}

function makeId(at) {
	return `${ANSWER_ID_PREFIX}${Math.trunc(at).toString(36)}-${randomBytes(3).toString("hex")}`;
}

function requireText(value, label, max) {
	if (typeof value !== "string" || value.trim() === "") {
		throw new KnowledgeAnswerError("bad-request", `${label}不能为空`);
	}
	if (value.length > max) throw new KnowledgeAnswerError("bad-request", `${label}超过 ${max} 字`);
	return value.trim();
}

/** 从检索结果里取引用快照；未知 id 由调用方（工具）先拒绝。 */
function snapshotCitation(chunk) {
	return {
		chunkId: chunk.id,
		path: chunk.path,
		name: chunk.name,
		start: chunk.start,
		end: chunk.end,
		snippet: chunk.text,
	};
}

/**
 * 生成一条回答记录（纯计算）。
 *
 * @param {object} input
 * @param {string} input.question
 * @param {string} input.answer
 * @param {object[]} input.chunks 本次可用的检索片段（含 id/text/path/name/start/end）
 * @param {string[]} input.citationIds
 * @param {string} [input.sessionId]
 * @param {number} [input.at]
 */
function buildKnowledgeAnswer({ question, answer, chunks, citationIds, sessionId = "", at } = {}) {
	const normalizedQuestion = requireText(question, "问题", ANSWER_MAX_QUESTION);
	const normalizedAnswer = requireText(answer, "回答", ANSWER_MAX_TEXT);
	if (!Array.isArray(citationIds)) {
		throw new KnowledgeAnswerError("bad-request", "citations 必须是数组");
	}
	if (citationIds.length > ANSWER_MAX_CITATIONS) {
		throw new KnowledgeAnswerError("bad-request", `最多 ${ANSWER_MAX_CITATIONS} 条引用`);
	}
	const byId = new Map((Array.isArray(chunks) ? chunks : []).map((chunk) => [chunk.id, chunk]));
	const citations = [];
	for (const chunkId of citationIds) {
		const chunk = byId.get(chunkId);
		if (chunk === undefined) {
			throw new KnowledgeAnswerError("unknown-citation", `引用了本次检索中不存在的片段：${String(chunkId)}`);
		}
		if (!citations.some((item) => item.chunkId === chunkId)) citations.push(snapshotCitation(chunk));
	}
	const createdAt = typeof at === "number" && Number.isFinite(at) ? at : Date.now();
	const record = {
		id: makeId(createdAt),
		question: normalizedQuestion,
		answer: normalizedAnswer,
		citations,
		sessionId: typeof sessionId === "string" ? sessionId : "",
		createdAt,
	};
	const bytes = Buffer.byteLength(JSON.stringify(record), "utf8");
	if (bytes > ANSWER_MAX_BYTES) {
		throw new KnowledgeAnswerError("too-large", "回答记录超过 256 KiB，请减少引用或缩短回答");
	}
	return record;
}

function normalizeAnswer(raw) {
	if (typeof raw !== "object" || raw === null || !isAnswerId(raw.id)) return undefined;
	try {
		const built = buildKnowledgeAnswer({
			question: raw.question,
			answer: raw.answer,
			chunks: (Array.isArray(raw.citations) ? raw.citations : []).map((citation) => ({
				id: citation.chunkId,
				path: citation.path,
				name: citation.name ?? citation.path,
				start: citation.start,
				end: citation.end,
				text: citation.snippet,
			})),
			citationIds: (Array.isArray(raw.citations) ? raw.citations : []).map((citation) => citation.chunkId),
			sessionId: raw.sessionId,
			at: raw.createdAt,
		});
		built.id = raw.id;
		return built;
	} catch {
		return undefined;
	}
}

function readAnswerFile(path) {
	try {
		return normalizeAnswer(JSON.parse(readFileSync(path, "utf8")));
	} catch {
		return undefined;
	}
}

function scan(dir) {
	let names;
	try {
		names = readdirSync(answersDir(dir));
	} catch {
		return { entries: [], files: [], skipped: 0 };
	}
	const entries = [];
	const files = [];
	let skipped = 0;
	for (const name of names) {
		if (!name.endsWith(ANSWER_EXT)) continue;
		const id = name.slice(0, -ANSWER_EXT.length);
		if (!isAnswerId(id)) continue;
		const path = join(answersDir(dir), name);
		const record = readAnswerFile(path);
		if (record === undefined) {
			skipped += 1;
			continue;
		}
		entries.push(summarize(record));
		files.push({ id, createdAt: record.createdAt, origin: path });
	}
	entries.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
	files.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
	return { entries, files, skipped };
}

function summarize(record) {
	return {
		id: record.id,
		question: record.question,
		createdAt: record.createdAt,
		citationCount: record.citations.length,
	};
}

function prune(dir) {
	const { files } = scan(dir);
	let dropped = 0;
	for (const file of files.slice(ANSWER_MAX_ENTRIES)) {
		try {
			rmSync(file.origin, { force: true });
			dropped += 1;
		} catch {
			// 删不掉不影响新记录；下一次保存会再试。
		}
	}
	return dropped;
}

function saveKnowledgeAnswer(record, options = {}) {
	if (typeof record !== "object" || record === null || !isAnswerId(record.id)) {
		throw new KnowledgeAnswerError("bad-request", "回答记录 id 不合法");
	}
	const normalized = normalizeAnswer(record);
	if (normalized === undefined) throw new KnowledgeAnswerError("bad-request", "回答记录不完整");
	const dir = answersDir(options.dir);
	mkdirSync(dir, { recursive: true });
	const target = answerPath(normalized.id, options.dir);
	const tmp = `${target}${ANSWER_TMP_SUFFIX}`;
	writeFileSync(tmp, `${JSON.stringify(normalized, null, 2)}\n`, "utf8");
	renameSync(tmp, target);
	prune(options.dir);
	return { id: normalized.id, path: target };
}

function listKnowledgeAnswers(options = {}) {
	const { entries, skipped } = scan(options.dir);
	return { entries, skipped };
}

function readKnowledgeAnswer(id, options = {}) {
	if (!isAnswerId(id)) throw new KnowledgeAnswerError("bad-request", `回答 id 格式不正确：${String(id)}`);
	const path = answerPath(id, options.dir);
	if (!existsSync(path)) return undefined;
	return readAnswerFile(path);
}

/** 删除一条回答（幂等：文件不存在也算成功）。#801 第六十五轮 F1。 */
function deleteKnowledgeAnswer(id, dir) {
	if (!isAnswerId(id)) throw new KnowledgeAnswerError("bad-request", "回答 id 非法");
	const path = answerPath(id, dir);
	try {
		unlinkSync(path);
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
}

export {
	ANSWER_MAX_CITATIONS,
	ANSWER_MAX_ENTRIES,
	ANSWER_MAX_QUESTION,
	ANSWER_MAX_TEXT,
	KnowledgeAnswerError,
	buildKnowledgeAnswer,
	isAnswerId,
	listKnowledgeAnswers,
	readKnowledgeAnswer,
	deleteKnowledgeAnswer,
	saveKnowledgeAnswer,
};
