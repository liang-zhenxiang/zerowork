/**
 * 脱敏工作台的方案存储（#798）：`<工作区>/.zerowork/redaction-profiles/<id>.json`。
 *
 * 定位与审阅规则包 / 抽取方案存储同一口径：
 *  - `.zerowork`、`redaction-profiles` 目录与目标文件逐层 lstat / realpath 检查，
 *    符号链接与越界拒绝；
 *  - 单个坏文件进 `unloaded` 并给出原因，不拖垮列表；
 *  - 写盘原子（同目录临时文件 + rename）；保存 / 删除写审计只记文件名，不记
 *    自定义词或方案正文；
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
import { normalizeRedactionProfile } from "./redaction-core.js";

const REDACTION_PROFILE_ID_MAX = 64;

const REDACTION_PROFILE_ID_RE = /^[\p{L}\p{N}_-]{1,64}$/u;

const PROFILE_FILE_MAX_BYTES = 256 * 1024;

const REDACTION_PROFILE_STORE_REASONS = Object.freeze({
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

function isValidRedactionProfileId(id) {
	if (typeof id !== "string" || id.length === 0 || id.length > REDACTION_PROFILE_ID_MAX) return false;
	return REDACTION_PROFILE_ID_RE.test(id);
}

function idError(id) {
	return `脱敏方案 id 不合法：${JSON.stringify(id)}（只允许 Unicode 字母、数字、下划线与连字符，最长 64 个字符，不能包含路径分隔符或点号）`;
}

function redactionProfilesDir(cwd) {
	return join(cwd, ".zerowork", "redaction-profiles");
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
		return failStore(REDACTION_PROFILE_STORE_REASONS.IO_ERROR, `无法检查 ${label}：${path}（${errorText(probe.error)}）`);
	}
	if (probe.stat === undefined) return { ok: true, exists: false, real: undefined };
	if (probe.stat.isSymbolicLink()) {
		return failStore(REDACTION_PROFILE_STORE_REASONS.SYMLINK, `${label} 是符号链接，已拒绝（不跟随）：${path}`);
	}
	let real;
	try {
		real = realpathSync(path);
	} catch (error) {
		return failStore(
			REDACTION_PROFILE_STORE_REASONS.OUTSIDE_WORKSPACE,
			`${label} 无法解析到工作区内：${path}（${errorText(error)}）`,
		);
	}
	if (!isPathInside(rootReal, real)) {
		return failStore(
			REDACTION_PROFILE_STORE_REASONS.OUTSIDE_WORKSPACE,
			`${label} 不在工作区之内（可能是指向别处的符号链接）：${real}`,
		);
	}
	let targetStat;
	try {
		targetStat = statSync(real);
	} catch (error) {
		return failStore(REDACTION_PROFILE_STORE_REASONS.IO_ERROR, `无法访问 ${label}：${real}（${errorText(error)}）`);
	}
	if (!targetStat.isDirectory()) {
		return failStore(REDACTION_PROFILE_STORE_REASONS.INVALID_DIRECTORY, `${label} 不是目录：${path}`);
	}
	return { ok: true, exists: true, real };
}

function inspectRedactionStore(cwd) {
	if (typeof cwd !== "string" || cwd.trim() === "") {
		return failStore(REDACTION_PROFILE_STORE_REASONS.INVALID_WORKSPACE, "工作区路径不能为空");
	}
	const absolute = resolve(cwd);
	let rootStat;
	try {
		rootStat = statSync(absolute);
	} catch (error) {
		return failStore(
			REDACTION_PROFILE_STORE_REASONS.INVALID_WORKSPACE,
			`工作区目录不存在或不可访问：${cwd}（${errorText(error)}）`,
		);
	}
	if (!rootStat.isDirectory()) {
		return failStore(REDACTION_PROFILE_STORE_REASONS.INVALID_WORKSPACE, `工作区路径不是目录：${cwd}`);
	}
	let rootReal;
	try {
		rootReal = realpathSync(absolute);
	} catch (error) {
		return failStore(
			REDACTION_PROFILE_STORE_REASONS.INVALID_WORKSPACE,
			`无法解析工作区真实路径：${cwd}（${errorText(error)}）`,
		);
	}
	const configPath = join(rootReal, ".zerowork");
	const dirPath = join(configPath, "redaction-profiles");
	const config = checkContainerDir(rootReal, configPath, ".zerowork");
	if (!config.ok) return config;
	const dir = checkContainerDir(rootReal, dirPath, ".zerowork/redaction-profiles");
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
	const before = inspectRedactionStore(cwd);
	if (!before.ok) return before;
	if (!before.exists) {
		try {
			mkdirSync(before.dirPath, { recursive: true });
		} catch (error) {
			return failStore(
				REDACTION_PROFILE_STORE_REASONS.IO_ERROR,
				`创建脱敏方案目录失败：${before.dirPath}（${errorText(error)}）`,
			);
		}
	}
	const after = inspectRedactionStore(cwd);
	if (!after.ok) return after;
	if (!after.exists) {
		return failStore(REDACTION_PROFILE_STORE_REASONS.IO_ERROR, `脱敏方案目录创建后仍不存在：${before.dirPath}`);
	}
	return after;
}

function existingProfileIds(store) {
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

function deriveRedactionProfileId(name, existing = new Set()) {
	let base = String(name ?? "")
		.trim()
		.replace(/\s+/g, "-")
		.replace(/[^\p{L}\p{N}_-]/gu, "")
		.replace(/-+/g, "-")
		.replace(/^-+|-+$/g, "");
	if (base === "") base = "脱敏方案";
	if (base.length > REDACTION_PROFILE_ID_MAX) base = base.slice(0, REDACTION_PROFILE_ID_MAX);
	if (!existing.has(base)) return base;
	let index = 2;
	while (index < 1000) {
		const suffix = `-${index}`;
		const candidate = `${base.slice(0, REDACTION_PROFILE_ID_MAX - suffix.length)}${suffix}`;
		if (!existing.has(candidate)) return candidate;
		index += 1;
	}
	return `${base.slice(0, REDACTION_PROFILE_ID_MAX - 5)}-${Date.now().toString(36).slice(-4)}`;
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

function inspectProfilePath(store, id) {
	const path = join(store.dirReal, `${id}.json`);
	if (!isPathInside(store.rootReal, path)) {
		return failStore(
			REDACTION_PROFILE_STORE_REASONS.OUTSIDE_WORKSPACE,
			`脱敏方案文件不在工作区之内：${id}.json`,
		);
	}
	const probe = tryLstat(path);
	if (!probe.ok) {
		return failStore(
			REDACTION_PROFILE_STORE_REASONS.IO_ERROR,
			`无法检查脱敏方案 ${id}.json：${errorText(probe.error)}`,
		);
	}
	if (probe.stat === undefined) return { ok: true, exists: false, path };
	if (probe.stat.isSymbolicLink()) {
		return failStore(
			REDACTION_PROFILE_STORE_REASONS.SYMLINK,
			`脱敏方案 ${id}.json 是符号链接，已拒绝（不跟随）`,
		);
	}
	if (!probe.stat.isFile()) {
		return failStore(REDACTION_PROFILE_STORE_REASONS.IO_ERROR, `脱敏方案路径不是普通文件：${id}.json`);
	}
	let real;
	try {
		real = realpathSync(path);
	} catch (error) {
		return failStore(
			REDACTION_PROFILE_STORE_REASONS.IO_ERROR,
			`无法解析脱敏方案真实路径：${errorText(error)}`,
		);
	}
	if (!isPathInside(store.rootReal, real)) {
		return failStore(
			REDACTION_PROFILE_STORE_REASONS.OUTSIDE_WORKSPACE,
			`脱敏方案真实路径不在工作区内：${id}.json`,
		);
	}
	if (probe.stat.size > PROFILE_FILE_MAX_BYTES) {
		return failStore(
			REDACTION_PROFILE_STORE_REASONS.TOO_LARGE,
			`脱敏方案 ${id}.json 超过 ${PROFILE_FILE_MAX_BYTES} 字节上限`,
		);
	}
	return { ok: true, exists: true, path, stat: probe.stat };
}

function parseProfileFile(id, text) {
	let raw;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		return failStore("invalid-profile", `${id}.json 不是合法 JSON：${errorText(error)}`);
	}
	const normalized = normalizeRedactionProfile(raw);
	if (!normalized.ok) {
		return { ok: false, reason: normalized.reason, message: `${id}.json：${normalized.message}` };
	}
	return { ok: true, profile: { id, ...normalized.profile } };
}

/** 列出工作区里的脱敏方案；目录不存在返回空列表（不创建目录）。 */
function listRedactionProfiles(input = {}) {
	if (!isPlainObject(input)) {
		return failStore(REDACTION_PROFILE_STORE_REASONS.INVALID_REQUEST, "列出脱敏方案需要传入 { cwd } 对象");
	}
	const store = inspectRedactionStore(input.cwd);
	if (!store.ok) return store;
	if (!store.exists) return { ok: true, profiles: [], unloaded: [] };
	let names;
	try {
		names = readdirSync(store.dirReal);
	} catch (error) {
		return failStore(REDACTION_PROFILE_STORE_REASONS.IO_ERROR, `读取脱敏方案目录失败：${errorText(error)}`);
	}
	names.sort();
	const profiles = [];
	const unloaded = [];
	for (const fileName of names) {
		if (!fileName.endsWith(".json")) continue;
		const id = fileName.slice(0, -5);
		if (!isValidRedactionProfileId(id)) {
			unloaded.push({ fileName, reason: REDACTION_PROFILE_STORE_REASONS.INVALID_ID, message: idError(id) });
			continue;
		}
		const probe = inspectProfilePath(store, id);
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
				reason: REDACTION_PROFILE_STORE_REASONS.IO_ERROR,
				message: `读取失败：${errorText(error)}`,
			});
			continue;
		}
		const parsed = parseProfileFile(id, text);
		if (!parsed.ok) {
			unloaded.push({ fileName, reason: parsed.reason, message: parsed.message });
			continue;
		}
		profiles.push({ ...parsed.profile, updatedAt: Math.trunc(probe.stat.mtimeMs) });
	}
	return { ok: true, profiles, unloaded };
}

/** 读取一份脱敏方案。 */
function readRedactionProfile(input = {}) {
	if (!isPlainObject(input)) {
		return failStore(REDACTION_PROFILE_STORE_REASONS.INVALID_REQUEST, "读取脱敏方案需要传入 { cwd, id } 对象");
	}
	const { cwd, id } = input;
	if (!isValidRedactionProfileId(id)) return failStore(REDACTION_PROFILE_STORE_REASONS.INVALID_ID, idError(id));
	const store = inspectRedactionStore(cwd);
	if (!store.ok) return store;
	if (!store.exists) return failStore(REDACTION_PROFILE_STORE_REASONS.NOT_FOUND, `找不到脱敏方案：${id}`);
	const probe = inspectProfilePath(store, id);
	if (!probe.ok) return probe;
	if (!probe.exists) return failStore(REDACTION_PROFILE_STORE_REASONS.NOT_FOUND, `找不到脱敏方案：${id}`);
	let text;
	try {
		text = readFileSync(probe.path, "utf8");
	} catch (error) {
		return failStore(REDACTION_PROFILE_STORE_REASONS.IO_ERROR, `读取脱敏方案失败：${errorText(error)}`);
	}
	const parsed = parseProfileFile(id, text);
	if (!parsed.ok) return parsed;
	return { ok: true, profile: { ...parsed.profile, updatedAt: Math.trunc(probe.stat.mtimeMs) } };
}

/** 新建或编辑脱敏方案。 */
function saveRedactionProfile(input = {}, options = {}) {
	if (!isPlainObject(input)) {
		return failStore(REDACTION_PROFILE_STORE_REASONS.INVALID_REQUEST, "保存脱敏方案需要传入对象");
	}
	const inspected = inspectRedactionStore(input.cwd);
	if (!inspected.ok) return inspected;
	if (typeof input.id === "string" && input.id !== "" && !isValidRedactionProfileId(input.id)) {
		return failStore(REDACTION_PROFILE_STORE_REASONS.INVALID_ID, idError(input.id));
	}
	const normalized = normalizeRedactionProfile({
		name: input.name,
		description: input.description,
		categories: input.categories,
		customTerms: input.customTerms,
	});
	if (!normalized.ok) return normalized;
	const store = ensureStore(input.cwd);
	if (!store.ok) return store;

	let id;
	let editing = false;
	if (typeof input.id === "string" && input.id !== "") {
		const probe = inspectProfilePath(store, input.id);
		if (!probe.ok) return probe;
		editing = probe.exists;
		id = input.id;
	} else {
		id = deriveRedactionProfileId(normalized.profile.name, existingProfileIds(store));
	}
	const target = inspectProfilePath(store, id);
	if (!target.ok) return target;
	const tmp = join(store.dirReal, `.${id}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
	const text = `${JSON.stringify({ version: 1, ...normalized.profile }, null, 2)}\n`;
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
			REDACTION_PROFILE_STORE_REASONS.IO_ERROR,
			`写入脱敏方案 ${id}.json 失败：${errorText(error)}`,
		);
	}
	let updatedAt = Date.now();
	try {
		updatedAt = Math.trunc(statSync(target.path).mtimeMs);
	} catch {
		/* 取不到 mtime 时退回当前时间 */
	}
	audit(options, `脱敏方案保存：${id}.json${editing ? "（更新）" : ""}`);
	return { ok: true, updated: editing, profile: { id, ...normalized.profile, updatedAt } };
}

/** 删除一份脱敏方案（只删 JSON 文件，不影响已导出的脱敏副本）。 */
function deleteRedactionProfile(input = {}, options = {}) {
	if (!isPlainObject(input)) {
		return failStore(REDACTION_PROFILE_STORE_REASONS.INVALID_REQUEST, "删除脱敏方案需要传入 { cwd, id } 对象");
	}
	const { cwd, id } = input;
	if (!isValidRedactionProfileId(id)) return failStore(REDACTION_PROFILE_STORE_REASONS.INVALID_ID, idError(id));
	const store = inspectRedactionStore(cwd);
	if (!store.ok) return store;
	if (!store.exists) return failStore(REDACTION_PROFILE_STORE_REASONS.NOT_FOUND, `找不到脱敏方案：${id}`);
	const probe = inspectProfilePath(store, id);
	if (!probe.ok) return probe;
	if (!probe.exists) return failStore(REDACTION_PROFILE_STORE_REASONS.NOT_FOUND, `找不到脱敏方案：${id}`);
	try {
		unlinkSync(probe.path);
	} catch (error) {
		return failStore(
			REDACTION_PROFILE_STORE_REASONS.IO_ERROR,
			`删除脱敏方案 ${id}.json 失败：${errorText(error)}`,
		);
	}
	audit(options, `脱敏方案删除：${id}.json`);
	return { ok: true, id };
}

/** 内置示例：只读返回深拷贝，不自动写盘；保存时由用户显式套用后再保存。 */
function sampleRedactionProfiles() {
	const samples = [
		{
			key: "general_privacy",
			name: "通用隐私清理",
			description: "邮箱、手机号、身份证、银行卡、IP 与网址全开",
			categories: ["email", "phone", "id_card", "bank_card", "ip", "url"],
			customTerms: [],
		},
		{
			key: "contract_outbound",
			name: "合同外发脱敏",
			description: "隐藏联系方式与账号，保留正文结构",
			categories: ["email", "phone", "id_card", "bank_card"],
			customTerms: [],
		},
	];
	return JSON.parse(JSON.stringify(samples));
}

export {
	REDACTION_PROFILE_STORE_REASONS,
	PROFILE_FILE_MAX_BYTES,
	deleteRedactionProfile,
	deriveRedactionProfileId,
	inspectRedactionStore,
	isValidRedactionProfileId,
	listRedactionProfiles,
	readRedactionProfile,
	redactionProfilesDir,
	sampleRedactionProfiles,
	saveRedactionProfile,
};
