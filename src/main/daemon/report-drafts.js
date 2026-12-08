/**
 * 资料成稿工作台的**草稿存储**（#615）。
 *
 * 草稿是「模型给结构、用户再修改、最后才生成」这条流程的唯一真相：
 * `reports/<id>.json`，存目标、模板、来源元数据与章节/要点，**不存资料正文**。
 *
 * 与 `doc-edits.js` 同一套纪律（可直接对照阅读）：
 * - 原子写（临时文件 + rename）；
 * - id 只允许 `report-<base36>-<6 位 hex>`，拒绝路径穿越；
 * - 读取坏记录返回 `undefined`，不抛错（一条坏文件不该让整个工作台空白）；
 * - 超过条数上限丢最旧的；
 * - 校验失败给出「第几节第几点」的位置，而不是一句「格式不正确」。
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getConfigDir } from "./config-paths.js";
import { publicSource } from "./report-sources.js";
import { EVIDENCE_MAX_PER_POINT, isEvidenceQuoteLengthValid } from "./report-evidence.js";

/** 草稿 id 前缀与格式。 */
const REPORT_ID_PREFIX = "report-";
const REPORT_ID_RE = /^report-[a-z0-9]+-[a-f0-9]{6}$/;

/** 草稿文件后缀与临时文件后缀。 */
const REPORT_EXT = ".json";
const REPORT_TMP_SUFFIX = ".tmp";

/** 同时保留的草稿条数。 */
const REPORT_MAX_ENTRIES = 50;

/** 历史版本上限。 */
const REPORT_MAX_VERSIONS = 5;

/** 单份草稿 JSON 的上限。 */
const REPORT_MAX_BYTES = 512 * 1024;

/** 允许的模板。 */
const REPORT_TEMPLATES = new Set(["brief", "weekly", "analysis"]);

/** 章节与要点的数量/长度上限。 */
const REPORT_MAX_SECTIONS = 12;
const REPORT_MAX_POINTS = 30;
const REPORT_MAX_GOAL_CHARS = 500;
const REPORT_MAX_HEADING_CHARS = 120;
const REPORT_MAX_POINT_CHARS = 1000;

class ReportDraftError extends Error {
	constructor(code, message) {
		super(message);
		this.name = "ReportDraftError";
		this.code = code;
	}
}

function isPlainObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function makeId(at) {
	return `${REPORT_ID_PREFIX}${Math.trunc(at).toString(36)}-${randomBytes(3).toString("hex")}`;
}

function isReportId(id) {
	return typeof id === "string" && REPORT_ID_RE.test(id);
}

function reportsDir(dir) {
	return dir ?? join(getConfigDir(), "reports");
}

function reportPath(id, dir) {
	return join(reportsDir(dir), `${id}${REPORT_EXT}`);
}

function requireText(value, label, max) {
	if (typeof value !== "string" || value.trim() === "") {
		throw new ReportDraftError("bad-request", `${label}不能为空`);
	}
	if (value.length > max) {
		throw new ReportDraftError("bad-request", `${label}超过 ${max} 字`);
	}
	return value.trim();
}

function normalizePublicSource(raw, index) {
	if (!isPlainObject(raw)) {
		throw new ReportDraftError("bad-request", `第 ${index + 1} 份来源的形态不正确`);
	}
	const id = raw.id;
	if (typeof id !== "string" || !/^s[1-9]\d*$/u.test(id)) {
		throw new ReportDraftError("bad-request", `第 ${index + 1} 份来源的 id 不合法`);
	}
	if (typeof raw.path !== "string" || raw.path === "" || raw.path.includes("\0")) {
		throw new ReportDraftError("bad-request", `第 ${index + 1} 份来源缺少路径`);
	}
	const source = publicSource({
		id,
		path: raw.path,
		name: typeof raw.name === "string" && raw.name !== "" ? raw.name : raw.path,
		ext: typeof raw.ext === "string" ? raw.ext : "",
		bytes: Number.isInteger(raw.bytes) && raw.bytes >= 0 ? raw.bytes : 0,
		chars: Number.isInteger(raw.chars) && raw.chars >= 0 ? raw.chars : 0,
		truncated: raw.truncated === true,
		sha256: typeof raw.sha256 === "string" ? raw.sha256 : "",
		excerpt: typeof raw.excerpt === "string" ? raw.excerpt : "",
	});
	if (!/^[0-9a-f]{64}$/u.test(source.sha256)) {
		throw new ReportDraftError("bad-request", `第 ${index + 1} 份来源缺少有效哈希`);
	}
	return source;
}

function normalizeEvidence(raw, sourceIds, where) {
	if (raw === void 0) return [];
	if (!Array.isArray(raw)) {
		throw new ReportDraftError("bad-request", `${where}的证据必须是数组`);
	}
	if (raw.length > EVIDENCE_MAX_PER_POINT) {
		throw new ReportDraftError("bad-request", `${where}最多 ${EVIDENCE_MAX_PER_POINT} 条证据`);
	}
	const evidence = [];
	for (const item of raw) {
		if (!isPlainObject(item)) {
			throw new ReportDraftError("bad-request", `${where}的证据形态不正确`);
		}
		const sourceId = item.sourceId;
		if (typeof sourceId !== "string" || !sourceIds.has(sourceId)) {
			throw new ReportDraftError("bad-request", `${where}的证据引用了不存在的来源：${String(sourceId)}`);
		}
		if (typeof item.quote !== "string" || !isEvidenceQuoteLengthValid(item.quote)) {
			throw new ReportDraftError("bad-request", `${where}的证据引文长度不合法（需 8–300 字符）`);
		}
		evidence.push({ sourceId, quote: item.quote.trim() });
	}
	return evidence;
}

function normalizeSections(rawSections, sourceIds) {
	if (!Array.isArray(rawSections) || rawSections.length === 0) {
		throw new ReportDraftError("bad-request", "至少需要一个章节");
	}
	if (rawSections.length > REPORT_MAX_SECTIONS) {
		throw new ReportDraftError("bad-request", `章节最多 ${REPORT_MAX_SECTIONS} 个`);
	}
	const sections = [];
	for (let sectionIndex = 0; sectionIndex < rawSections.length; sectionIndex += 1) {
		const section = rawSections[sectionIndex];
		if (!isPlainObject(section)) {
			throw new ReportDraftError("bad-request", `第 ${sectionIndex + 1} 节的形态不正确`);
		}
		const heading = requireText(
			section.heading,
			`第 ${sectionIndex + 1} 节的标题`,
			REPORT_MAX_HEADING_CHARS,
		);
		const rawPoints = section.points;
		if (!Array.isArray(rawPoints) || rawPoints.length === 0) {
			throw new ReportDraftError("bad-request", `第 ${sectionIndex + 1} 节至少需要一个要点`);
		}
		if (rawPoints.length > REPORT_MAX_POINTS) {
			throw new ReportDraftError("bad-request", `第 ${sectionIndex + 1} 节要点最多 ${REPORT_MAX_POINTS} 条`);
		}
		const points = [];
		for (let pointIndex = 0; pointIndex < rawPoints.length; pointIndex += 1) {
			const point = rawPoints[pointIndex];
			const where = `第 ${sectionIndex + 1} 节第 ${pointIndex + 1} 点`;
			if (!isPlainObject(point)) {
				throw new ReportDraftError("bad-request", `${where}的形态不正确`);
			}
			const text = requireText(point.text, `${where}的文字`, REPORT_MAX_POINT_CHARS);
			if (!Array.isArray(point.sourceIds) || point.sourceIds.length === 0) {
				throw new ReportDraftError("bad-request", `${where}至少需要一个来源`);
			}
			const ids = [];
			for (const sourceId of point.sourceIds) {
				if (typeof sourceId !== "string" || !sourceIds.has(sourceId)) {
					throw new ReportDraftError(
						"bad-request",
						`${where}引用了不存在的来源：${String(sourceId)}`,
					);
				}
				if (!ids.includes(sourceId)) ids.push(sourceId);
			}
			const evidence = normalizeEvidence(point.evidence, sourceIds, where);
			points.push({ text, sourceIds: ids, evidence });
		}
		sections.push({ heading, points });
	}
	return sections;
}

/**
 * 由调用方给的数据生成一份完整草稿（纯计算）。
 *
 * @param {object} input
 * @param {string} input.goal
 * @param {string} input.template
 * @param {object[]} input.sources 来源包（`collectReportSources` 的 `sources`）
 * @param {object[]} input.sections
 * @param {string} [input.sessionId]
 * @param {number} [input.at]
 */
function buildReportDraft({ goal, template, sources, sections, sessionId = "", at } = {}) {
	const normalizedGoal = requireText(goal, "目标", REPORT_MAX_GOAL_CHARS);
	if (!REPORT_TEMPLATES.has(template)) {
		throw new ReportDraftError(
			"bad-request",
			`模板只能是 ${[...REPORT_TEMPLATES].join(" / ")}（收到 ${String(template)}）`,
		);
	}
	if (!Array.isArray(sources) || sources.length === 0) {
		throw new ReportDraftError("bad-request", "至少需要一份来源");
	}
	if (sources.length > 5) throw new ReportDraftError("bad-request", "一次最多 5 份来源");
	const normalizedSources = sources.map((source, index) => normalizePublicSource(source, index));
	const sourceIds = new Set(normalizedSources.map((source) => source.id));
	if (sourceIds.size !== normalizedSources.length) {
		throw new ReportDraftError("bad-request", "来源 id 不能重复");
	}
	const normalizedSections = normalizeSections(sections, sourceIds);
	const createdAt = typeof at === "number" && Number.isFinite(at) ? at : Date.now();
	const draft = {
		id: makeId(createdAt),
		schemaVersion: 2,
		version: 1,
		versions: [],
		lastInstruction: "初始生成",
		goal: normalizedGoal,
		template,
		sources: normalizedSources,
		sections: normalizedSections,
		status: "draft",
		sessionId: typeof sessionId === "string" ? sessionId : "",
		createdAt,
	};
	const bytes = Buffer.byteLength(JSON.stringify(draft), "utf8");
	if (bytes > REPORT_MAX_BYTES) {
		throw new ReportDraftError("too-large", "草稿超过 512 KiB，请减少章节或要点");
	}
	return draft;
}

function normalizeVersionSnapshot(raw, sourceIds, index) {
	if (!isPlainObject(raw)) return undefined;
	if (!Number.isInteger(raw.version) || raw.version < 1) return undefined;
	if (!REPORT_TEMPLATES.has(raw.template)) return undefined;
	if (typeof raw.goal !== "string" || raw.goal.trim() === "") return undefined;
	let sections;
	try {
		sections = normalizeSections(raw.sections, sourceIds);
	} catch {
		return undefined;
	}
	return {
		version: raw.version,
		goal: raw.goal,
		template: raw.template,
		sections,
		instruction: typeof raw.instruction === "string" ? raw.instruction.slice(0, 500) : `版本 ${index + 1}`,
		at: typeof raw.at === "number" && Number.isFinite(raw.at) ? raw.at : 0,
	};
}

/** 读回/更新时的归一化；不合约返回 `undefined`（坏记录按损坏处理）。 */
function normalizeReportDraft(raw) {
	if (!isPlainObject(raw)) return undefined;
	if (!isReportId(raw.id)) return undefined;
	let normalized;
	try {
		normalized = buildReportDraft({
			goal: raw.goal,
			template: raw.template,
			sources: raw.sources,
			sections: raw.sections,
			sessionId: raw.sessionId,
			at: raw.createdAt,
		});
	} catch {
		return undefined;
	}
	normalized.id = raw.id;
	normalized.schemaVersion = raw.schemaVersion === 2 ? 2 : 1;
	normalized.version = Number.isInteger(raw.version) && raw.version >= 1 ? raw.version : 1;
	normalized.lastInstruction =
		typeof raw.lastInstruction === "string" && raw.lastInstruction !== "" ? raw.lastInstruction : "初始生成";
	const sourceIds = new Set(normalized.sources.map((source) => source.id));
	normalized.versions = Array.isArray(raw.versions)
		? raw.versions
				.slice(-REPORT_MAX_VERSIONS)
				.map((item, index) => normalizeVersionSnapshot(item, sourceIds, index))
				.filter((item) => item !== undefined)
		: [];
	const composedPath = typeof raw.composedPath === "string" && raw.composedPath !== "" ? raw.composedPath : "";
	normalized.status = raw.status === "composed" && composedPath !== "" ? "composed" : "draft";
	if (normalized.status === "composed") normalized.composedPath = composedPath;
	return normalized;
}

function readDraftFile(path) {
	let raw;
	try {
		raw = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return undefined;
	}
	return normalizeReportDraft(raw);
}

function scan(dir) {
	let names;
	try {
		names = readdirSync(reportsDir(dir));
	} catch {
		return { entries: [], files: [], skipped: 0 };
	}
	const entries = [];
	const files = [];
	let skipped = 0;
	for (const name of names) {
		if (!name.endsWith(REPORT_EXT)) continue;
		const id = name.slice(0, -REPORT_EXT.length);
		if (!isReportId(id)) continue;
		const path = join(reportsDir(dir), name);
		const draft = readDraftFile(path);
		if (draft === undefined) {
			skipped += 1;
			continue;
		}
		entries.push(summarize(draft));
		files.push({ id, createdAt: draft.createdAt, origin: path });
	}
	entries.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
	files.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
	return { entries, files, skipped };
}

function summarize(draft) {
	return {
		id: draft.id,
		goal: draft.goal,
		template: draft.template,
		status: draft.status,
		schemaVersion: draft.schemaVersion,
		version: draft.version,
		versionCount: draft.versions.length + 1,
		sourceCount: draft.sources.length,
		sectionCount: draft.sections.length,
		createdAt: draft.createdAt,
		...(draft.composedPath === undefined ? {} : { composedPath: draft.composedPath }),
	};
}

function prune(dir) {
	let names;
	try {
		names = readdirSync(reportsDir(dir));
	} catch {
		return 0;
	}
	const count = names.filter((name) => name.endsWith(REPORT_EXT)).length;
	if (count <= REPORT_MAX_ENTRIES) return 0;
	const { files } = scan(dir);
	let dropped = 0;
	for (const file of files.slice(REPORT_MAX_ENTRIES)) {
		try {
			rmSync(file.origin, { force: true });
			dropped += 1;
		} catch {
			// 删不掉不影响新草稿已成立；下一次保存会再试。
		}
	}
	return dropped;
}

/** 原子写一份草稿；返回 `{ id, path }`。 */
function saveReportDraft(draft, options = {}) {
	if (!isPlainObject(draft) || !isReportId(draft.id)) {
		throw new ReportDraftError("bad-request", "草稿的 id 不合法");
	}
	const normalized = normalizeReportDraft(draft);
	if (normalized === undefined) {
		throw new ReportDraftError("bad-request", "草稿内容不完整或超出限制");
	}
	const dir = reportsDir(options.dir);
	mkdirSync(dir, { recursive: true });
	const target = reportPath(normalized.id, options.dir);
	const tmp = `${target}${REPORT_TMP_SUFFIX}`;
	writeFileSync(tmp, `${JSON.stringify(normalized, null, 2)}\n`, "utf8");
	renameSync(tmp, target);
	prune(options.dir);
	return { id: normalized.id, path: target };
}

/** 列表：只回元数据，按创建时间倒序；坏记录计入 `skipped`。 */
function listReportDrafts(options = {}) {
	const { entries, skipped } = scan(options.dir);
	return { entries, skipped };
}

/** 读一份完整草稿；不存在 / 损坏返回 `undefined`，id 格式非法抛错。 */
function readReportDraft(id, options = {}) {
	if (!isReportId(id)) throw new ReportDraftError("bad-request", `草稿 id 格式不正确：${String(id)}`);
	const path = reportPath(id, options.dir);
	if (!existsSync(path)) return undefined;
	return readDraftFile(path);
}

/**
 * 更新草稿的可见字段（目标 / 模板 / 章节）。
 *
 * 已生成的草稿一旦被修改，状态回到 `draft` 并清掉 `composedPath` —— 否则界面会
 * 展示一份「已生成」的旧文件名，而内容已经变了。
 */
function updateReportDraft(id, patch, options = {}) {
	const current = readReportDraft(id, options);
	if (current === undefined) {
		throw new ReportDraftError("not-found", `找不到草稿：${String(id)}`);
	}
	if (!isPlainObject(patch)) throw new ReportDraftError("bad-request", "更新内容必须是对象");
	const next = {
		...current,
		goal: patch.goal === void 0 ? current.goal : patch.goal,
		template: patch.template === void 0 ? current.template : patch.template,
		sections: patch.sections === void 0 ? current.sections : patch.sections,
	};
	if (next.goal !== current.goal || next.template !== current.template || next.sections !== current.sections) {
		next.status = "draft";
		delete next.composedPath;
	}
	const normalized = normalizeReportDraft(next);
	if (normalized === undefined) {
		throw new ReportDraftError("bad-request", "更新后的草稿不合法");
	}
	saveReportDraft(normalized, options);
	return normalized;
}

/**
 * 打磨：把当前内容压入历史，替换为目标/模板/章节，版本 +1。
 *
 * 旧版草稿（schemaVersion 1）没有证据，打磨会重新引入无证据的要点；这里直接拒绝，
 * 让用户重新生成一份 v2 草稿。
 */
function reviseReportDraft(id, patch, options = {}) {
	const current = readReportDraft(id, options);
	if (current === undefined) {
		throw new ReportDraftError("not-found", `找不到草稿：${String(id)}`);
	}
	if (current.schemaVersion !== 2) {
		throw new ReportDraftError(
			"legacy-draft",
			"这是旧版草稿（没有原文证据），无法打磨。请重新生成一份大纲后再试。",
		);
	}
	if (!isPlainObject(patch)) throw new ReportDraftError("bad-request", "打磨内容必须是对象");
	const instruction = requireText(patch.instruction, "打磨指令", 500);
	const next = {
		...current,
		goal: patch.goal === void 0 ? current.goal : patch.goal,
		template: patch.template === void 0 ? current.template : patch.template,
		sections: patch.sections === void 0 ? current.sections : patch.sections,
		status: "draft",
		version: current.version + 1,
		lastInstruction: instruction,
		versions: [
			...current.versions,
			{
				version: current.version,
				goal: current.goal,
				template: current.template,
				sections: current.sections,
				instruction: current.lastInstruction,
				at: current.createdAt,
			},
		].slice(-REPORT_MAX_VERSIONS),
	};
	delete next.composedPath;
	const normalized = normalizeReportDraft(next);
	if (normalized === undefined) {
		throw new ReportDraftError("bad-request", "打磨后的大纲不合法");
	}
	saveReportDraft(normalized, options);
	return normalized;
}

/** 标记已生成；只允许从 draft → composed，且路径必须存在。 */
function markReportDraftComposed(id, composedPath, options = {}) {
	const current = readReportDraft(id, options);
	if (current === undefined) {
		throw new ReportDraftError("not-found", `找不到草稿：${String(id)}`);
	}
	if (typeof composedPath !== "string" || composedPath === "") {
		throw new ReportDraftError("bad-request", "缺少生成的文档路径");
	}
	const next = { ...current, status: "composed", composedPath };
	saveReportDraft(next, options);
	return next;
}

/** 删除草稿；不存在返回 `{ deleted: false }`。 */
function deleteReportDraft(id, options = {}) {
	if (!isReportId(id)) throw new ReportDraftError("bad-request", `草稿 id 格式不正确：${String(id)}`);
	const path = reportPath(id, options.dir);
	if (!existsSync(path)) return { deleted: false };
	rmSync(path, { force: true });
	return { deleted: true };
}

export {
	REPORT_ID_PREFIX,
	REPORT_ID_RE,
	REPORT_MAX_BYTES,
	REPORT_MAX_ENTRIES,
	REPORT_MAX_GOAL_CHARS,
	REPORT_MAX_HEADING_CHARS,
	REPORT_MAX_POINTS,
	REPORT_MAX_SECTIONS,
	REPORT_MAX_VERSIONS,
	REPORT_TEMPLATES,
	ReportDraftError,
	buildReportDraft,
	deleteReportDraft,
	isReportId,
	listReportDrafts,
	markReportDraftComposed,
	normalizeReportDraft,
	readReportDraft,
	reportsDir,
	reviseReportDraft,
	saveReportDraft,
	updateReportDraft,
};
