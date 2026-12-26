/**
 * 资料抽取台的抽取方案存储（#771）：`<工作区>/.zerowork/extractors/<id>.json`。
 *
 * 定位与模板工坊的模板元数据 / 剧本同一口径：
 *  - `.zerowork`、`extractors` 目录与目标文件在读写前逐层做 lstat / realpath 检查，
 *    符号链接与越界一律拒绝；
 *  - 单个坏文件进 `unloaded` 并给出原因，不拖垮列表；
 *  - 写盘原子（同目录临时文件 + rename）；保存 / 删除写审计，只记文件名，不记
 *    字段说明或补充说明正文；
 *  - 2 个内置示例只读返回，不自动写盘，由用户套用后显式保存。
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
import { normalizeExtractSchema } from "./extract-core.js";

const EXTRACTOR_ID_MAX = 64;

const EXTRACTOR_ID_RE = /^[\p{L}\p{N}_-]{1,64}$/u;

const SCHEMA_FILE_MAX_BYTES = 256 * 1024;

const EXTRACT_SCHEMA_STORE_REASONS = Object.freeze({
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

function isValidExtractSchemaId(id) {
	if (typeof id !== "string" || id.length === 0 || id.length > EXTRACTOR_ID_MAX) return false;
	return EXTRACTOR_ID_RE.test(id);
}

function idError(id) {
	return `抽取方案 id 不合法：${JSON.stringify(id)}（只允许 Unicode 字母、数字、下划线与连字符，最长 64 个字符，不能包含路径分隔符或点号）`;
}

function extractorsDir(cwd) {
	return join(cwd, ".zerowork", "extractors");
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
		return failStore(EXTRACT_SCHEMA_STORE_REASONS.IO_ERROR, `无法检查 ${label}：${path}（${errorText(probe.error)}）`);
	}
	if (probe.stat === undefined) return { ok: true, exists: false, real: undefined };
	if (probe.stat.isSymbolicLink()) {
		return failStore(EXTRACT_SCHEMA_STORE_REASONS.SYMLINK, `${label} 是符号链接，已拒绝（不跟随）：${path}`);
	}
	let real;
	try {
		real = realpathSync(path);
	} catch (error) {
		return failStore(
			EXTRACT_SCHEMA_STORE_REASONS.OUTSIDE_WORKSPACE,
			`${label} 无法解析到工作区内：${path}（${errorText(error)}）`,
		);
	}
	if (!isPathInside(rootReal, real)) {
		return failStore(
			EXTRACT_SCHEMA_STORE_REASONS.OUTSIDE_WORKSPACE,
			`${label} 不在工作区之内（可能是指向别处的符号链接）：${real}`,
		);
	}
	let targetStat;
	try {
		targetStat = statSync(real);
	} catch (error) {
		return failStore(EXTRACT_SCHEMA_STORE_REASONS.IO_ERROR, `无法访问 ${label}：${real}（${errorText(error)}）`);
	}
	if (!targetStat.isDirectory()) {
		return failStore(EXTRACT_SCHEMA_STORE_REASONS.INVALID_DIRECTORY, `${label} 不是目录：${path}`);
	}
	return { ok: true, exists: true, real };
}

function inspectStore(cwd) {
	if (typeof cwd !== "string" || cwd.trim() === "") {
		return failStore(EXTRACT_SCHEMA_STORE_REASONS.INVALID_WORKSPACE, "工作区路径不能为空");
	}
	const absolute = resolve(cwd);
	let rootStat;
	try {
		rootStat = statSync(absolute);
	} catch (error) {
		return failStore(
			EXTRACT_SCHEMA_STORE_REASONS.INVALID_WORKSPACE,
			`工作区目录不存在或不可访问：${cwd}（${errorText(error)}）`,
		);
	}
	if (!rootStat.isDirectory()) {
		return failStore(EXTRACT_SCHEMA_STORE_REASONS.INVALID_WORKSPACE, `工作区路径不是目录：${cwd}`);
	}
	let rootReal;
	try {
		rootReal = realpathSync(absolute);
	} catch (error) {
		return failStore(
			EXTRACT_SCHEMA_STORE_REASONS.INVALID_WORKSPACE,
			`无法解析工作区真实路径：${cwd}（${errorText(error)}）`,
		);
	}
	const configPath = join(rootReal, ".zerowork");
	const dirPath = join(configPath, "extractors");
	const config = checkContainerDir(rootReal, configPath, ".zerowork");
	if (!config.ok) return config;
	const dir = checkContainerDir(rootReal, dirPath, ".zerowork/extractors");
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
	const before = inspectStore(cwd);
	if (!before.ok) return before;
	if (!before.exists) {
		try {
			mkdirSync(before.dirPath, { recursive: true });
		} catch (error) {
			return failStore(
				EXTRACT_SCHEMA_STORE_REASONS.IO_ERROR,
				`创建抽取方案目录失败：${before.dirPath}（${errorText(error)}）`,
			);
		}
	}
	const after = inspectStore(cwd);
	if (!after.ok) return after;
	if (!after.exists) {
		return failStore(EXTRACT_SCHEMA_STORE_REASONS.IO_ERROR, `抽取方案目录创建后仍不存在：${before.dirPath}`);
	}
	return after;
}

function existingSchemaIds(store) {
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

function deriveExtractSchemaId(name, existing = new Set()) {
	let base = String(name ?? "")
		.trim()
		.replace(/\s+/g, "-")
		.replace(/[^\p{L}\p{N}_-]/gu, "")
		.replace(/-+/g, "-")
		.replace(/^-+|-+$/g, "");
	if (base === "") base = "抽取方案";
	if (base.length > EXTRACTOR_ID_MAX) base = base.slice(0, EXTRACTOR_ID_MAX);
	if (!existing.has(base)) return base;
	let index = 2;
	while (index < 1000) {
		const suffix = `-${index}`;
		const candidate = `${base.slice(0, EXTRACTOR_ID_MAX - suffix.length)}${suffix}`;
		if (!existing.has(candidate)) return candidate;
		index += 1;
	}
	return `${base.slice(0, EXTRACTOR_ID_MAX - 5)}-${Date.now().toString(36).slice(-4)}`;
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

function inspectSchemaPath(store, id) {
	const path = join(store.dirReal, `${id}.json`);
	if (!isPathInside(store.rootReal, path)) {
		return failStore(EXTRACT_SCHEMA_STORE_REASONS.OUTSIDE_WORKSPACE, `抽取方案文件不在工作区之内：${id}.json`);
	}
	const probe = tryLstat(path);
	if (!probe.ok) {
		return failStore(EXTRACT_SCHEMA_STORE_REASONS.IO_ERROR, `无法检查抽取方案 ${id}.json：${errorText(probe.error)}`);
	}
	if (probe.stat === undefined) return { ok: true, exists: false, path };
	if (probe.stat.isSymbolicLink()) {
		return failStore(EXTRACT_SCHEMA_STORE_REASONS.SYMLINK, `抽取方案 ${id}.json 是符号链接，已拒绝（不跟随）`);
	}
	if (!probe.stat.isFile()) {
		return failStore(EXTRACT_SCHEMA_STORE_REASONS.IO_ERROR, `抽取方案路径不是普通文件：${id}.json`);
	}
	let real;
	try {
		real = realpathSync(path);
	} catch (error) {
		return failStore(EXTRACT_SCHEMA_STORE_REASONS.IO_ERROR, `无法解析抽取方案真实路径：${errorText(error)}`);
	}
	if (!isPathInside(store.rootReal, real)) {
		return failStore(EXTRACT_SCHEMA_STORE_REASONS.OUTSIDE_WORKSPACE, `抽取方案真实路径不在工作区内：${id}.json`);
	}
	if (probe.stat.size > SCHEMA_FILE_MAX_BYTES) {
		return failStore(
			EXTRACT_SCHEMA_STORE_REASONS.TOO_LARGE,
			`抽取方案 ${id}.json 超过 ${SCHEMA_FILE_MAX_BYTES} 字节上限`,
		);
	}
	return { ok: true, exists: true, path, stat: probe.stat };
}

function parseSchemaFile(id, text) {
	let raw;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		return failStore("invalid-schema", `${id}.json 不是合法 JSON：${errorText(error)}`);
	}
	const normalized = normalizeExtractSchema(raw);
	if (!normalized.ok) return { ok: false, reason: normalized.reason, message: `${id}.json：${normalized.message}` };
	return { ok: true, schema: { id, ...normalized.schema } };
}

/** 列出工作区里的抽取方案；目录不存在返回空列表（不创建目录）。 */
function listExtractSchemas(input = {}) {
	if (!isPlainObject(input)) {
		return failStore(EXTRACT_SCHEMA_STORE_REASONS.INVALID_REQUEST, "列出抽取方案需要传入 { cwd } 对象");
	}
	const store = inspectStore(input.cwd);
	if (!store.ok) return store;
	if (!store.exists) return { ok: true, schemas: [], unloaded: [] };
	let names;
	try {
		names = readdirSync(store.dirReal);
	} catch (error) {
		return failStore(EXTRACT_SCHEMA_STORE_REASONS.IO_ERROR, `读取抽取方案目录失败：${errorText(error)}`);
	}
	names.sort();
	const schemas = [];
	const unloaded = [];
	for (const fileName of names) {
		if (!fileName.endsWith(".json")) continue;
		const id = fileName.slice(0, -5);
		if (!isValidExtractSchemaId(id)) {
			unloaded.push({ fileName, reason: EXTRACT_SCHEMA_STORE_REASONS.INVALID_ID, message: idError(id) });
			continue;
		}
		const probe = inspectSchemaPath(store, id);
		if (!probe.ok) {
			unloaded.push({ fileName, reason: probe.reason, message: probe.message });
			continue;
		}
		if (!probe.exists) continue;
		let text;
		try {
			text = readFileSync(probe.path, "utf8");
		} catch (error) {
			unloaded.push({ fileName, reason: EXTRACT_SCHEMA_STORE_REASONS.IO_ERROR, message: `读取失败：${errorText(error)}` });
			continue;
		}
		const parsed = parseSchemaFile(id, text);
		if (!parsed.ok) {
			unloaded.push({ fileName, reason: parsed.reason, message: parsed.message });
			continue;
		}
		schemas.push({ ...parsed.schema, updatedAt: Math.trunc(probe.stat.mtimeMs) });
	}
	return { ok: true, schemas, unloaded };
}

/** 读取一份抽取方案。 */
function readExtractSchema(input = {}) {
	if (!isPlainObject(input)) {
		return failStore(EXTRACT_SCHEMA_STORE_REASONS.INVALID_REQUEST, "读取抽取方案需要传入 { cwd, id } 对象");
	}
	const { cwd, id } = input;
	if (!isValidExtractSchemaId(id)) return failStore(EXTRACT_SCHEMA_STORE_REASONS.INVALID_ID, idError(id));
	const store = inspectStore(cwd);
	if (!store.ok) return store;
	if (!store.exists) return failStore(EXTRACT_SCHEMA_STORE_REASONS.NOT_FOUND, `找不到抽取方案：${id}`);
	const probe = inspectSchemaPath(store, id);
	if (!probe.ok) return probe;
	if (!probe.exists) return failStore(EXTRACT_SCHEMA_STORE_REASONS.NOT_FOUND, `找不到抽取方案：${id}`);
	let text;
	try {
		text = readFileSync(probe.path, "utf8");
	} catch (error) {
		return failStore(EXTRACT_SCHEMA_STORE_REASONS.IO_ERROR, `读取抽取方案失败：${errorText(error)}`);
	}
	const parsed = parseSchemaFile(id, text);
	if (!parsed.ok) return parsed;
	return { ok: true, schema: { ...parsed.schema, updatedAt: Math.trunc(probe.stat.mtimeMs) } };
}

/** 新建或编辑抽取方案。 */
function saveExtractSchema(input = {}, options = {}) {
	if (!isPlainObject(input)) {
		return failStore(EXTRACT_SCHEMA_STORE_REASONS.INVALID_REQUEST, "保存抽取方案需要传入对象");
	}
	const inspected = inspectStore(input.cwd);
	if (!inspected.ok) return inspected;
	if (typeof input.id === "string" && input.id !== "" && !isValidExtractSchemaId(input.id)) {
		return failStore(EXTRACT_SCHEMA_STORE_REASONS.INVALID_ID, idError(input.id));
	}
	const normalized = normalizeExtractSchema({
		name: input.name,
		description: input.description,
		instruction: input.instruction,
		fields: input.fields,
	});
	if (!normalized.ok) return normalized;
	const store = ensureStore(input.cwd);
	if (!store.ok) return store;

	let id;
	let editing = false;
	if (typeof input.id === "string" && input.id !== "") {
		const probe = inspectSchemaPath(store, input.id);
		if (!probe.ok) return probe;
		editing = probe.exists;
		id = input.id;
	} else {
		id = deriveExtractSchemaId(normalized.schema.name, existingSchemaIds(store));
	}
	const target = inspectSchemaPath(store, id);
	if (!target.ok) return target;
	const tmp = join(store.dirReal, `.${id}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
	const text = `${JSON.stringify({ version: 1, ...normalized.schema }, null, 2)}\n`;
	try {
		writeFileSync(tmp, text, { encoding: "utf8", flag: "wx" });
		renameSync(tmp, target.path);
	} catch (error) {
		try {
			rmSync(tmp, { force: true });
		} catch {
			/* 临时文件残留不影响结果 */
		}
		return failStore(EXTRACT_SCHEMA_STORE_REASONS.IO_ERROR, `写入抽取方案 ${id}.json 失败：${errorText(error)}`);
	}
	let updatedAt = Date.now();
	try {
		updatedAt = Math.trunc(statSync(target.path).mtimeMs);
	} catch {
		/* 取不到 mtime 时退回当前时间 */
	}
	audit(options, `抽取方案保存：${id}.json${editing ? "（更新）" : ""}`);
	return { ok: true, updated: editing, schema: { id, ...normalized.schema, updatedAt } };
}

/** 删除一份抽取方案（只删 JSON 文件，不影响已导出的结果）。 */
function deleteExtractSchema(input = {}, options = {}) {
	if (!isPlainObject(input)) {
		return failStore(EXTRACT_SCHEMA_STORE_REASONS.INVALID_REQUEST, "删除抽取方案需要传入 { cwd, id } 对象");
	}
	const { cwd, id } = input;
	if (!isValidExtractSchemaId(id)) return failStore(EXTRACT_SCHEMA_STORE_REASONS.INVALID_ID, idError(id));
	const store = inspectStore(cwd);
	if (!store.ok) return store;
	if (!store.exists) return failStore(EXTRACT_SCHEMA_STORE_REASONS.NOT_FOUND, `找不到抽取方案：${id}`);
	const probe = inspectSchemaPath(store, id);
	if (!probe.ok) return probe;
	if (!probe.exists) return failStore(EXTRACT_SCHEMA_STORE_REASONS.NOT_FOUND, `找不到抽取方案：${id}`);
	try {
		unlinkSync(probe.path);
	} catch (error) {
		return failStore(EXTRACT_SCHEMA_STORE_REASONS.IO_ERROR, `删除抽取方案 ${id}.json 失败：${errorText(error)}`);
	}
	audit(options, `抽取方案删除：${id}.json`);
	return { ok: true, id };
}

/** 内置示例：只读返回深拷贝，不自动写盘。 */
function sampleExtractSchemas() {
	const samples = [
		{
			key: "contract",
			name: "合同关键信息",
			description: "从合同文档中抽取双方、金额与签署日期",
			instruction: "金额只取合同总金额；日期按合同签署日期填写。",
			fields: [
				{ key: "contract_name", label: "合同名称", type: "text", description: "合同标题或名称", required: true },
				{ key: "party_a", label: "甲方", type: "text", description: "甲方公司全称", required: true },
				{ key: "party_b", label: "乙方", type: "text", description: "乙方公司全称", required: true },
				{ key: "amount", label: "金额", type: "number", description: "合同总金额（纯数字）", required: true },
				{ key: "sign_date", label: "签署日期", type: "date", description: "合同签署日期", required: false },
			],
		},
		{
			key: "actions",
			name: "会议行动项",
			description: "从会议纪要中抽取负责人、事项与截止日期",
			instruction: "只抽取明确分配了负责人的待办事项；没有负责人时不要猜。",
			fields: [
				{ key: "owner", label: "负责人", type: "text", description: "负责执行该事项的人", required: true },
				{ key: "task", label: "事项", type: "text", description: "需要完成的具体事项", required: true },
				{ key: "due_date", label: "截止日期", type: "date", description: "计划完成日期", required: false },
				{ key: "priority", label: "优先级", type: "text", description: "高 / 中 / 低（如纪要中写明）", required: false },
			],
		},
	];
	return JSON.parse(JSON.stringify(samples));
}

export {
	EXTRACT_SCHEMA_STORE_REASONS,
	SCHEMA_FILE_MAX_BYTES,
	deleteExtractSchema,
	deriveExtractSchemaId,
	extractorsDir,
	inspectStore,
	isValidExtractSchemaId,
	listExtractSchemas,
	readExtractSchema,
	sampleExtractSchemas,
	saveExtractSchema,
};
