/**
 * 双语对照翻译台的术语表存储（#817）：`<工作区>/.zerowork/glossaries/<id>.json`。
 *
 * 与脱敏方案存储同一口径：
 *  - `.zerowork`、`glossaries` 目录与目标文件逐层 lstat / realpath 检查，
 *    符号链接与越界拒绝；
 *  - 单个坏文件进 `unloaded` 并给出原因，不拖垮列表；
 *  - 写盘原子（同目录临时文件 + rename）；保存 / 删除写审计只记文件名，不记
 *    术语正文；
 *  - 2 个内置示例只读返回、不自动写盘，由用户套用后显式保存。
 */
import { randomBytes } from "node:crypto";
import {
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { clipAuditDetail, writeAuditRecord } from "./audit.js";
import { isPathInside } from "./hooks.js";
import { normalizeTranslationGlossary } from "./translation-core.js";

const TRANSLATION_GLOSSARY_ID_MAX = 64;

const TRANSLATION_GLOSSARY_ID_RE = /^[\p{L}\p{N}_-]{1,64}$/u;

const GLOSSARY_FILE_MAX_BYTES = 256 * 1024;

const TRANSLATION_GLOSSARY_STORE_REASONS = Object.freeze({
	INVALID_REQUEST: "invalid-request",
	INVALID_WORKSPACE: "invalid-workspace",
	INVALID_ID: "invalid-id",
	INVALID_DIRECTORY: "invalid-directory",
	OUTSIDE_WORKSPACE: "outside-workspace",
	SYMLINK: "symlink",
	NOT_FOUND: "not-found",
	TOO_LARGE: "too-large",
	IO_ERROR: "io-error",
});

function isPlainObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error) {
	return error instanceof Error ? error.message : String(error);
}

function failStore(reason, message) {
	return { ok: false, reason, message };
}

function isValidTranslationGlossaryId(id) {
	if (typeof id !== "string" || id.length === 0 || id.length > TRANSLATION_GLOSSARY_ID_MAX) return false;
	return TRANSLATION_GLOSSARY_ID_RE.test(id);
}

function idError(id) {
	return `术语表 id 不合法：${JSON.stringify(id)}（只允许 Unicode 字母、数字、下划线与连字符，最长 64 个字符，不能包含路径分隔符或点号）`;
}

function translationGlossariesDir(cwd) {
	return join(cwd, ".zerowork", "glossaries");
}

function tryLstat(path) {
	try {
		return { ok: true, stat: lstatSync(path) };
	} catch (error) {
		if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return { ok: true, stat: undefined };
		return { ok: false, error };
	}
}

function checkContainerDir(rootReal, path, label) {
	const probe = tryLstat(path);
	if (!probe.ok) {
		return failStore(TRANSLATION_GLOSSARY_STORE_REASONS.IO_ERROR, `无法检查 ${label}：${path}（${errorText(probe.error)}）`);
	}
	if (probe.stat === undefined) return { ok: true, exists: false, real: undefined };
	if (probe.stat.isSymbolicLink()) {
		return failStore(TRANSLATION_GLOSSARY_STORE_REASONS.SYMLINK, `${label} 是符号链接，已拒绝（不跟随）：${path}`);
	}
	let real;
	try {
		real = realpathSync(path);
	} catch (error) {
		return failStore(
			TRANSLATION_GLOSSARY_STORE_REASONS.OUTSIDE_WORKSPACE,
			`${label} 无法解析到工作区内：${path}（${errorText(error)}）`,
		);
	}
	if (!isPathInside(rootReal, real)) {
		return failStore(
			TRANSLATION_GLOSSARY_STORE_REASONS.OUTSIDE_WORKSPACE,
			`${label} 不在工作区之内（可能是指向别处的符号链接）：${real}`,
		);
	}
	let targetStat;
	try {
		targetStat = statSync(real);
	} catch (error) {
		return failStore(TRANSLATION_GLOSSARY_STORE_REASONS.IO_ERROR, `无法访问 ${label}：${real}（${errorText(error)}）`);
	}
	if (!targetStat.isDirectory()) {
		return failStore(TRANSLATION_GLOSSARY_STORE_REASONS.INVALID_DIRECTORY, `${label} 不是目录：${path}`);
	}
	return { ok: true, exists: true, real };
}

function inspectTranslationStore(cwd) {
	if (typeof cwd !== "string" || cwd.trim() === "") {
		return failStore(TRANSLATION_GLOSSARY_STORE_REASONS.INVALID_WORKSPACE, "工作区路径不能为空");
	}
	const absolute = resolve(cwd);
	let rootStat;
	try {
		rootStat = statSync(absolute);
	} catch (error) {
		return failStore(
			TRANSLATION_GLOSSARY_STORE_REASONS.INVALID_WORKSPACE,
			`工作区目录不存在或不可访问：${cwd}（${errorText(error)}）`,
		);
	}
	if (!rootStat.isDirectory()) {
		return failStore(TRANSLATION_GLOSSARY_STORE_REASONS.INVALID_WORKSPACE, `工作区路径不是目录：${cwd}`);
	}
	let rootReal;
	try {
		rootReal = realpathSync(absolute);
	} catch (error) {
		return failStore(
			TRANSLATION_GLOSSARY_STORE_REASONS.INVALID_WORKSPACE,
			`无法解析工作区真实路径：${cwd}（${errorText(error)}）`,
		);
	}
	const configPath = join(rootReal, ".zerowork");
	const dirPath = join(configPath, "glossaries");
	const config = checkContainerDir(rootReal, configPath, ".zerowork");
	if (!config.ok) return config;
	const dir = checkContainerDir(rootReal, dirPath, ".zerowork/glossaries");
	if (!dir.ok) return dir;
	return {
		ok: true,
		rootReal,
		configPath,
		dirPath,
		exists: dir.exists,
		dirReal: dir.real,
	};
}

function ensureStore(cwd) {
	const before = inspectTranslationStore(cwd);
	if (!before.ok) return before;
	if (!before.exists) {
		try {
			mkdirSync(before.dirPath, { recursive: true });
		} catch (error) {
			return failStore(
				TRANSLATION_GLOSSARY_STORE_REASONS.IO_ERROR,
				`创建术语表目录失败：${before.dirPath}（${errorText(error)}）`,
			);
		}
	}
	const after = inspectTranslationStore(cwd);
	if (!after.ok) return after;
	if (!after.exists) {
		return failStore(TRANSLATION_GLOSSARY_STORE_REASONS.IO_ERROR, `术语表目录创建后仍不存在：${before.dirPath}`);
	}
	return after;
}

function existingGlossaryIds(store) {
	const ids = new Set();
	if (!store.exists) return ids;
	let names;
	try {
		names = readdirSync(store.dirReal);
	} catch {
		return ids;
	}
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const id = name.slice(0, -5);
		if (id !== "") ids.add(id);
	}
	return ids;
}

function deriveTranslationGlossaryId(name, existing = new Set()) {
	let base = String(name ?? "")
		.trim()
		.replace(/\s+/g, "-")
		.replace(/[^\p{L}\p{N}_-]/gu, "")
		.replace(/-+/g, "-")
		.replace(/^-+|-+$/g, "");
	if (base === "") base = "术语表";
	if (base.length > TRANSLATION_GLOSSARY_ID_MAX) base = base.slice(0, TRANSLATION_GLOSSARY_ID_MAX);
	if (!existing.has(base)) return base;
	let index = 2;
	while (index < 1000) {
		const suffix = `-${index}`;
		const candidate = `${base.slice(0, TRANSLATION_GLOSSARY_ID_MAX - suffix.length)}${suffix}`;
		if (!existing.has(candidate)) return candidate;
		index += 1;
	}
	return `${base.slice(0, TRANSLATION_GLOSSARY_ID_MAX - 5)}-${Date.now().toString(36).slice(-4)}`;
}

function audit(options, detail) {
	const record = { category: "file", outcome: "allowed", detail: clipAuditDetail(detail) };
	try {
		if (typeof options.audit === "function") options.audit(record);
		else writeAuditRecord(record);
	} catch {
		/* 审计失败不掩盖主操作结果 */
	}
}

function inspectGlossaryPath(store, id) {
	const path = join(store.dirReal, `${id}.json`);
	if (!isPathInside(store.rootReal, path)) {
		return failStore(
			TRANSLATION_GLOSSARY_STORE_REASONS.OUTSIDE_WORKSPACE,
			`术语表文件不在工作区之内：${id}.json`,
		);
	}
	const probe = tryLstat(path);
	if (!probe.ok) {
		return failStore(
			TRANSLATION_GLOSSARY_STORE_REASONS.IO_ERROR,
			`无法检查术语表 ${id}.json：${errorText(probe.error)}`,
		);
	}
	if (probe.stat === undefined) return { ok: true, exists: false, path };
	if (probe.stat.isSymbolicLink()) {
		return failStore(
			TRANSLATION_GLOSSARY_STORE_REASONS.SYMLINK,
			`术语表 ${id}.json 是符号链接，已拒绝（不跟随）`,
		);
	}
	if (!probe.stat.isFile()) {
		return failStore(TRANSLATION_GLOSSARY_STORE_REASONS.IO_ERROR, `术语表路径不是普通文件：${id}.json`);
	}
	let real;
	try {
		real = realpathSync(path);
	} catch (error) {
		return failStore(
			TRANSLATION_GLOSSARY_STORE_REASONS.IO_ERROR,
			`无法解析术语表真实路径：${errorText(error)}`,
		);
	}
	if (!isPathInside(store.rootReal, real)) {
		return failStore(
			TRANSLATION_GLOSSARY_STORE_REASONS.OUTSIDE_WORKSPACE,
			`术语表真实路径不在工作区内：${id}.json`,
		);
	}
	if (probe.stat.size > GLOSSARY_FILE_MAX_BYTES) {
		return failStore(
			TRANSLATION_GLOSSARY_STORE_REASONS.TOO_LARGE,
			`术语表 ${id}.json 超过 ${GLOSSARY_FILE_MAX_BYTES} 字节上限`,
		);
	}
	return { ok: true, exists: true, path, stat: probe.stat };
}

function parseGlossaryFile(id, text) {
	let raw;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		return failStore("invalid-glossary", `${id}.json 不是合法 JSON：${errorText(error)}`);
	}
	const normalized = normalizeTranslationGlossary(raw);
	if (!normalized.ok) {
		return { ok: false, reason: normalized.reason, message: `${id}.json：${normalized.message}` };
	}
	return { ok: true, glossary: { id, ...normalized.glossary } };
}

/** 列出工作区里的术语表；目录不存在返回空列表（不创建目录）。 */
function listTranslationGlossaries(input = {}) {
	if (!isPlainObject(input)) {
		return failStore(TRANSLATION_GLOSSARY_STORE_REASONS.INVALID_REQUEST, "列出术语表需要传入 { cwd } 对象");
	}
	const store = inspectTranslationStore(input.cwd);
	if (!store.ok) return store;
	if (!store.exists) return { ok: true, glossaries: [], unloaded: [] };
	let names;
	try {
		names = readdirSync(store.dirReal);
	} catch (error) {
		return failStore(TRANSLATION_GLOSSARY_STORE_REASONS.IO_ERROR, `读取术语表目录失败：${errorText(error)}`);
	}
	names.sort();
	const glossaries = [];
	const unloaded = [];
	for (const fileName of names) {
		if (!fileName.endsWith(".json")) continue;
		const id = fileName.slice(0, -5);
		if (!isValidTranslationGlossaryId(id)) {
			unloaded.push({ fileName, reason: TRANSLATION_GLOSSARY_STORE_REASONS.INVALID_ID, message: idError(id) });
			continue;
		}
		const probe = inspectGlossaryPath(store, id);
		if (!probe.ok) {
			unloaded.push({ fileName, reason: probe.reason, message: probe.message });
			continue;
		}
		if (!probe.exists) continue;
		let text;
		try {
			text = readFileSync(probe.path, "utf8");
		} catch (error) {
			unloaded.push({
				fileName,
				reason: TRANSLATION_GLOSSARY_STORE_REASONS.IO_ERROR,
				message: `读取失败：${errorText(error)}`,
			});
			continue;
		}
		const parsed = parseGlossaryFile(id, text);
		if (!parsed.ok) {
			unloaded.push({ fileName, reason: parsed.reason, message: parsed.message });
			continue;
		}
		glossaries.push({ ...parsed.glossary, updatedAt: Math.trunc(probe.stat.mtimeMs) });
	}
	return { ok: true, glossaries, unloaded };
}

/** 读取一份术语表。 */
function readTranslationGlossary(input = {}) {
	if (!isPlainObject(input)) {
		return failStore(TRANSLATION_GLOSSARY_STORE_REASONS.INVALID_REQUEST, "读取术语表需要传入 { cwd, id } 对象");
	}
	const { cwd, id } = input;
	if (!isValidTranslationGlossaryId(id)) return failStore(TRANSLATION_GLOSSARY_STORE_REASONS.INVALID_ID, idError(id));
	const store = inspectTranslationStore(cwd);
	if (!store.ok) return store;
	if (!store.exists) return failStore(TRANSLATION_GLOSSARY_STORE_REASONS.NOT_FOUND, `找不到术语表：${id}`);
	const probe = inspectGlossaryPath(store, id);
	if (!probe.ok) return probe;
	if (!probe.exists) return failStore(TRANSLATION_GLOSSARY_STORE_REASONS.NOT_FOUND, `找不到术语表：${id}`);
	let text;
	try {
		text = readFileSync(probe.path, "utf8");
	} catch (error) {
		return failStore(TRANSLATION_GLOSSARY_STORE_REASONS.IO_ERROR, `读取术语表失败：${errorText(error)}`);
	}
	const parsed = parseGlossaryFile(id, text);
	if (!parsed.ok) return parsed;
	return { ok: true, glossary: { ...parsed.glossary, updatedAt: Math.trunc(probe.stat.mtimeMs) } };
}

/** 新建或编辑术语表。 */
function saveTranslationGlossary(input = {}, options = {}) {
	if (!isPlainObject(input)) {
		return failStore(TRANSLATION_GLOSSARY_STORE_REASONS.INVALID_REQUEST, "保存术语表需要传入对象");
	}
	const inspected = inspectTranslationStore(input.cwd);
	if (!inspected.ok) return inspected;
	if (typeof input.id === "string" && input.id !== "" && !isValidTranslationGlossaryId(input.id)) {
		return failStore(TRANSLATION_GLOSSARY_STORE_REASONS.INVALID_ID, idError(input.id));
	}
	const normalized = normalizeTranslationGlossary({
		name: input.name,
		description: input.description,
		entries: input.entries,
	});
	if (!normalized.ok) return normalized;
	const store = ensureStore(input.cwd);
	if (!store.ok) return store;

	let id;
	let editing = false;
	if (typeof input.id === "string" && input.id !== "") {
		const probe = inspectGlossaryPath(store, input.id);
		if (!probe.ok) return probe;
		editing = probe.exists;
		id = input.id;
	} else {
		id = deriveTranslationGlossaryId(normalized.glossary.name, existingGlossaryIds(store));
	}
	const target = inspectGlossaryPath(store, id);
	if (!target.ok) return target;
	const tmp = join(store.dirReal, `.${id}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
	const text = `${JSON.stringify({ version: 1, ...normalized.glossary }, null, 2)}\n`;
	try {
		writeFileSync(tmp, text, { encoding: "utf8", flag: "wx" });
		renameSync(tmp, target.path);
	} catch (error) {
		try {
			rmSync(tmp, { force: true });
		} catch {
			/* 临时文件残留不影响结果 */
		}
		return failStore(
			TRANSLATION_GLOSSARY_STORE_REASONS.IO_ERROR,
			`写入术语表 ${id}.json 失败：${errorText(error)}`,
		);
	}
	let updatedAt = Date.now();
	try {
		updatedAt = Math.trunc(statSync(target.path).mtimeMs);
	} catch {
		/* 取不到 mtime 时退回当前时间 */
	}
	audit(options, `术语表保存：${id}.json${editing ? "（更新）" : ""}`);
	return { ok: true, updated: editing, glossary: { id, ...normalized.glossary, updatedAt } };
}

/** 删除一份术语表（只删 JSON 文件，不影响已导出的双语文档）。 */
function deleteTranslationGlossary(input = {}, options = {}) {
	if (!isPlainObject(input)) {
		return failStore(TRANSLATION_GLOSSARY_STORE_REASONS.INVALID_REQUEST, "删除术语表需要传入 { cwd, id } 对象");
	}
	const { cwd, id } = input;
	if (!isValidTranslationGlossaryId(id)) return failStore(TRANSLATION_GLOSSARY_STORE_REASONS.INVALID_ID, idError(id));
	const store = inspectTranslationStore(cwd);
	if (!store.ok) return store;
	if (!store.exists) return failStore(TRANSLATION_GLOSSARY_STORE_REASONS.NOT_FOUND, `找不到术语表：${id}`);
	const probe = inspectGlossaryPath(store, id);
	if (!probe.ok) return probe;
	if (!probe.exists) return failStore(TRANSLATION_GLOSSARY_STORE_REASONS.NOT_FOUND, `找不到术语表：${id}`);
	try {
		unlinkSync(probe.path);
	} catch (error) {
		return failStore(
			TRANSLATION_GLOSSARY_STORE_REASONS.IO_ERROR,
			`删除术语表 ${id}.json 失败：${errorText(error)}`,
		);
	}
	audit(options, `术语表删除：${id}.json`);
	return { ok: true, id };
}

/** 内置示例：只读返回深拷贝，不自动写盘；保存时由用户显式套用后再保存。 */
function sampleTranslationGlossaries() {
	const samples = [
		{
			key: "business_zh_en",
			name: "中英商务术语",
			description: "合同与商务往来常用译法",
			entries: [
				{ source: "甲方", target: "Party A" },
				{ source: "乙方", target: "Party B" },
				{ source: "合同", target: "Contract" },
				{ source: "保密信息", target: "Confidential Information" },
				{ source: "违约责任", target: "Liability for Breach of Contract" },
				{ source: "不可抗力", target: "Force Majeure" },
			],
		},
		{
			key: "product_zh_en",
			name: "中英产品术语",
			description: "产品需求与研发文档常用译法",
			entries: [
				{ source: "用户", target: "User" },
				{ source: "需求", target: "Requirement" },
				{ source: "迭代", target: "Iteration" },
				{ source: "发布", target: "Release" },
				{ source: "缺陷", target: "Defect" },
				{ source: "文档", target: "Documentation" },
			],
		},
	];
	return JSON.parse(JSON.stringify(samples));
}

export {
	GLOSSARY_FILE_MAX_BYTES,
	TRANSLATION_GLOSSARY_STORE_REASONS,
	deleteTranslationGlossary,
	deriveTranslationGlossaryId,
	inspectTranslationStore,
	isValidTranslationGlossaryId,
	listTranslationGlossaries,
	readTranslationGlossary,
	sampleTranslationGlossaries,
	saveTranslationGlossary,
	translationGlossariesDir,
};
