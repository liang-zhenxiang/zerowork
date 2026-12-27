/**
 * 审阅规则台的规则包存储（#783）：`<工作区>/.zerowork/review-rules/<id>.json`。
 *
 * 定位与资料抽取台的方案存储同一口径：
 *  - `.zerowork`、`review-rules` 目录与目标文件逐层 lstat / realpath 检查，
 *    符号链接与越界拒绝；
 *  - 单个坏文件进 `unloaded` 并给出原因，不拖垮列表；
 *  - 写盘原子（同目录临时文件 + rename）；保存 / 删除写审计只记文件名，不记
 *    规则口径、标题或补充说明正文；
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
import { normalizeReviewRuleset } from "./review-core.js";

const REVIEW_RULESET_ID_MAX = 64;

const REVIEW_RULESET_ID_RE = /^[\p{L}\p{N}_-]{1,64}$/u;

const RULESET_FILE_MAX_BYTES = 256 * 1024;

const REVIEW_RULESET_STORE_REASONS = Object.freeze({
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

function isValidReviewRulesetId(id) {
	if (typeof id !== "string" || id.length === 0 || id.length > REVIEW_RULESET_ID_MAX) return false;
	return REVIEW_RULESET_ID_RE.test(id);
}

function idError(id) {
	return `审阅规则包 id 不合法：${JSON.stringify(id)}（只允许 Unicode 字母、数字、下划线与连字符，最长 64 个字符，不能包含路径分隔符或点号）`;
}

function reviewRulesetsDir(cwd) {
	return join(cwd, ".zerowork", "review-rules");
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
		return failStore(REVIEW_RULESET_STORE_REASONS.IO_ERROR, `无法检查 ${label}：${path}（${errorText(probe.error)}）`);
	}
	if (probe.stat === undefined) return { ok: true, exists: false, real: undefined };
	if (probe.stat.isSymbolicLink()) {
		return failStore(REVIEW_RULESET_STORE_REASONS.SYMLINK, `${label} 是符号链接，已拒绝（不跟随）：${path}`);
	}
	let real;
	try {
		real = realpathSync(path);
	} catch (error) {
		return failStore(
			REVIEW_RULESET_STORE_REASONS.OUTSIDE_WORKSPACE,
			`${label} 无法解析到工作区内：${path}（${errorText(error)}）`,
		);
	}
	if (!isPathInside(rootReal, real)) {
		return failStore(
			REVIEW_RULESET_STORE_REASONS.OUTSIDE_WORKSPACE,
			`${label} 不在工作区之内（可能是指向别处的符号链接）：${real}`,
		);
	}
	let targetStat;
	try {
		targetStat = statSync(real);
	} catch (error) {
		return failStore(REVIEW_RULESET_STORE_REASONS.IO_ERROR, `无法访问 ${label}：${real}（${errorText(error)}）`);
	}
	if (!targetStat.isDirectory()) {
		return failStore(REVIEW_RULESET_STORE_REASONS.INVALID_DIRECTORY, `${label} 不是目录：${path}`);
	}
	return { ok: true, exists: true, real };
}

function inspectStore(cwd) {
	if (typeof cwd !== "string" || cwd.trim() === "") {
		return failStore(REVIEW_RULESET_STORE_REASONS.INVALID_WORKSPACE, "工作区路径不能为空");
	}
	const absolute = resolve(cwd);
	let rootStat;
	try {
		rootStat = statSync(absolute);
	} catch (error) {
		return failStore(
			REVIEW_RULESET_STORE_REASONS.INVALID_WORKSPACE,
			`工作区目录不存在或不可访问：${cwd}（${errorText(error)}）`,
		);
	}
	if (!rootStat.isDirectory()) {
		return failStore(REVIEW_RULESET_STORE_REASONS.INVALID_WORKSPACE, `工作区路径不是目录：${cwd}`);
	}
	let rootReal;
	try {
		rootReal = realpathSync(absolute);
	} catch (error) {
		return failStore(
			REVIEW_RULESET_STORE_REASONS.INVALID_WORKSPACE,
			`无法解析工作区真实路径：${cwd}（${errorText(error)}）`,
		);
	}
	const configPath = join(rootReal, ".zerowork");
	const dirPath = join(configPath, "review-rules");
	const config = checkContainerDir(rootReal, configPath, ".zerowork");
	if (!config.ok) return config;
	const dir = checkContainerDir(rootReal, dirPath, ".zerowork/review-rules");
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
				REVIEW_RULESET_STORE_REASONS.IO_ERROR,
				`创建审阅规则包目录失败：${before.dirPath}（${errorText(error)}）`,
			);
		}
	}
	const after = inspectStore(cwd);
	if (!after.ok) return after;
	if (!after.exists) {
		return failStore(REVIEW_RULESET_STORE_REASONS.IO_ERROR, `审阅规则包目录创建后仍不存在：${before.dirPath}`);
	}
	return after;
}

function existingRulesetIds(store) {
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

function deriveReviewRulesetId(name, existing = new Set()) {
	let base = String(name ?? "")
		.trim()
		.replace(/\s+/g, "-")
		.replace(/[^\p{L}\p{N}_-]/gu, "")
		.replace(/-+/g, "-")
		.replace(/^-+|-+$/g, "");
	if (base === "") base = "审阅规则包";
	if (base.length > REVIEW_RULESET_ID_MAX) base = base.slice(0, REVIEW_RULESET_ID_MAX);
	if (!existing.has(base)) return base;
	let index = 2;
	while (index < 1000) {
		const suffix = `-${index}`;
		const candidate = `${base.slice(0, REVIEW_RULESET_ID_MAX - suffix.length)}${suffix}`;
		if (!existing.has(candidate)) return candidate;
		index += 1;
	}
	return `${base.slice(0, REVIEW_RULESET_ID_MAX - 5)}-${Date.now().toString(36).slice(-4)}`;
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

function inspectRulesetPath(store, id) {
	const path = join(store.dirReal, `${id}.json`);
	if (!isPathInside(store.rootReal, path)) {
		return failStore(
			REVIEW_RULESET_STORE_REASONS.OUTSIDE_WORKSPACE,
			`审阅规则包文件不在工作区之内：${id}.json`,
		);
	}
	const probe = tryLstat(path);
	if (!probe.ok) {
		return failStore(
			REVIEW_RULESET_STORE_REASONS.IO_ERROR,
			`无法检查审阅规则包 ${id}.json：${errorText(probe.error)}`,
		);
	}
	if (probe.stat === undefined) return { ok: true, exists: false, path };
	if (probe.stat.isSymbolicLink()) {
		return failStore(
			REVIEW_RULESET_STORE_REASONS.SYMLINK,
			`审阅规则包 ${id}.json 是符号链接，已拒绝（不跟随）`,
		);
	}
	if (!probe.stat.isFile()) {
		return failStore(REVIEW_RULESET_STORE_REASONS.IO_ERROR, `审阅规则包路径不是普通文件：${id}.json`);
	}
	let real;
	try {
		real = realpathSync(path);
	} catch (error) {
		return failStore(
			REVIEW_RULESET_STORE_REASONS.IO_ERROR,
			`无法解析审阅规则包真实路径：${errorText(error)}`,
		);
	}
	if (!isPathInside(store.rootReal, real)) {
		return failStore(
			REVIEW_RULESET_STORE_REASONS.OUTSIDE_WORKSPACE,
			`审阅规则包真实路径不在工作区内：${id}.json`,
		);
	}
	if (probe.stat.size > RULESET_FILE_MAX_BYTES) {
		return failStore(
			REVIEW_RULESET_STORE_REASONS.TOO_LARGE,
			`审阅规则包 ${id}.json 超过 ${RULESET_FILE_MAX_BYTES} 字节上限`,
		);
	}
	return { ok: true, exists: true, path, stat: probe.stat };
}

function parseRulesetFile(id, text) {
	let raw;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		return failStore("invalid-ruleset", `${id}.json 不是合法 JSON：${errorText(error)}`);
	}
	const normalized = normalizeReviewRuleset(raw);
	if (!normalized.ok) {
		return { ok: false, reason: normalized.reason, message: `${id}.json：${normalized.message}` };
	}
	return { ok: true, ruleset: { id, ...normalized.ruleset } };
}

/** 列出工作区里的审阅规则包；目录不存在返回空列表（不创建目录）。 */
function listReviewRulesets(input = {}) {
	if (!isPlainObject(input)) {
		return failStore(REVIEW_RULESET_STORE_REASONS.INVALID_REQUEST, "列出审阅规则包需要传入 { cwd } 对象");
	}
	const store = inspectStore(input.cwd);
	if (!store.ok) return store;
	if (!store.exists) return { ok: true, rulesets: [], unloaded: [] };
	let names;
	try {
		names = readdirSync(store.dirReal);
	} catch (error) {
		return failStore(REVIEW_RULESET_STORE_REASONS.IO_ERROR, `读取审阅规则包目录失败：${errorText(error)}`);
	}
	names.sort();
	const rulesets = [];
	const unloaded = [];
	for (const fileName of names) {
		if (!fileName.endsWith(".json")) continue;
		const id = fileName.slice(0, -5);
		if (!isValidReviewRulesetId(id)) {
			unloaded.push({ fileName, reason: REVIEW_RULESET_STORE_REASONS.INVALID_ID, message: idError(id) });
			continue;
		}
		const probe = inspectRulesetPath(store, id);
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
				reason: REVIEW_RULESET_STORE_REASONS.IO_ERROR,
				message: `读取失败：${errorText(error)}`,
			});
			continue;
		}
		const parsed = parseRulesetFile(id, text);
		if (!parsed.ok) {
			unloaded.push({ fileName, reason: parsed.reason, message: parsed.message });
			continue;
		}
		rulesets.push({ ...parsed.ruleset, updatedAt: Math.trunc(probe.stat.mtimeMs) });
	}
	return { ok: true, rulesets, unloaded };
}

/** 读取一份审阅规则包。 */
function readReviewRuleset(input = {}) {
	if (!isPlainObject(input)) {
		return failStore(REVIEW_RULESET_STORE_REASONS.INVALID_REQUEST, "读取审阅规则包需要传入 { cwd, id } 对象");
	}
	const { cwd, id } = input;
	if (!isValidReviewRulesetId(id)) return failStore(REVIEW_RULESET_STORE_REASONS.INVALID_ID, idError(id));
	const store = inspectStore(cwd);
	if (!store.ok) return store;
	if (!store.exists) return failStore(REVIEW_RULESET_STORE_REASONS.NOT_FOUND, `找不到审阅规则包：${id}`);
	const probe = inspectRulesetPath(store, id);
	if (!probe.ok) return probe;
	if (!probe.exists) return failStore(REVIEW_RULESET_STORE_REASONS.NOT_FOUND, `找不到审阅规则包：${id}`);
	let text;
	try {
		text = readFileSync(probe.path, "utf8");
	} catch (error) {
		return failStore(REVIEW_RULESET_STORE_REASONS.IO_ERROR, `读取审阅规则包失败：${errorText(error)}`);
	}
	const parsed = parseRulesetFile(id, text);
	if (!parsed.ok) return parsed;
	return { ok: true, ruleset: { ...parsed.ruleset, updatedAt: Math.trunc(probe.stat.mtimeMs) } };
}

/** 新建或编辑审阅规则包。 */
function saveReviewRuleset(input = {}, options = {}) {
	if (!isPlainObject(input)) {
		return failStore(REVIEW_RULESET_STORE_REASONS.INVALID_REQUEST, "保存审阅规则包需要传入对象");
	}
	const inspected = inspectStore(input.cwd);
	if (!inspected.ok) return inspected;
	if (typeof input.id === "string" && input.id !== "" && !isValidReviewRulesetId(input.id)) {
		return failStore(REVIEW_RULESET_STORE_REASONS.INVALID_ID, idError(input.id));
	}
	const normalized = normalizeReviewRuleset({
		name: input.name,
		description: input.description,
		instruction: input.instruction,
		rules: input.rules,
	});
	if (!normalized.ok) return normalized;
	const store = ensureStore(input.cwd);
	if (!store.ok) return store;

	let id;
	let editing = false;
	if (typeof input.id === "string" && input.id !== "") {
		const probe = inspectRulesetPath(store, input.id);
		if (!probe.ok) return probe;
		editing = probe.exists;
		id = input.id;
	} else {
		id = deriveReviewRulesetId(normalized.ruleset.name, existingRulesetIds(store));
	}
	const target = inspectRulesetPath(store, id);
	if (!target.ok) return target;
	const tmp = join(store.dirReal, `.${id}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
	const text = `${JSON.stringify({ version: 1, ...normalized.ruleset }, null, 2)}\n`;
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
			REVIEW_RULESET_STORE_REASONS.IO_ERROR,
			`写入审阅规则包 ${id}.json 失败：${errorText(error)}`,
		);
	}
	let updatedAt = Date.now();
	try {
		updatedAt = Math.trunc(statSync(target.path).mtimeMs);
	} catch {
		/* 取不到 mtime 时退回当前时间 */
	}
	audit(options, `审阅规则包保存：${id}.json${editing ? "（更新）" : ""}`);
	return { ok: true, updated: editing, ruleset: { id, ...normalized.ruleset, updatedAt } };
}

/** 删除一份审阅规则包（只删 JSON 文件，不影响已导出的报告）。 */
function deleteReviewRuleset(input = {}, options = {}) {
	if (!isPlainObject(input)) {
		return failStore(REVIEW_RULESET_STORE_REASONS.INVALID_REQUEST, "删除审阅规则包需要传入 { cwd, id } 对象");
	}
	const { cwd, id } = input;
	if (!isValidReviewRulesetId(id)) return failStore(REVIEW_RULESET_STORE_REASONS.INVALID_ID, idError(id));
	const store = inspectStore(cwd);
	if (!store.ok) return store;
	if (!store.exists) return failStore(REVIEW_RULESET_STORE_REASONS.NOT_FOUND, `找不到审阅规则包：${id}`);
	const probe = inspectRulesetPath(store, id);
	if (!probe.ok) return probe;
	if (!probe.exists) return failStore(REVIEW_RULESET_STORE_REASONS.NOT_FOUND, `找不到审阅规则包：${id}`);
	try {
		unlinkSync(probe.path);
	} catch (error) {
		return failStore(
			REVIEW_RULESET_STORE_REASONS.IO_ERROR,
			`删除审阅规则包 ${id}.json 失败：${errorText(error)}`,
		);
	}
	audit(options, `审阅规则包删除：${id}.json`);
	return { ok: true, id };
}

/** 内置示例：只读返回深拷贝，不自动写盘。 */
function sampleReviewRulesets() {
	const samples = [
		{
			key: "contract",
			name: "合同风险审阅",
			description: "检查付款、违约、解除、争议与必备条款",
			instruction: "只报告合同中确实存在的风险；引文必须逐字摘自原文。",
			rules: [
				{ id: "payment_terms", title: "付款条款", severity: "high", instruction: "检查付款节点、比例、账期与逾期责任是否明确、合理" },
				{ id: "liability", title: "违约责任", severity: "high", instruction: "检查违约责任是否对等、是否有明确的赔偿方式" },
				{ id: "termination", title: "解除条件", severity: "medium", instruction: "检查单方解除与提前通知条件是否公平、明确" },
				{ id: "dispute", title: "争议管辖", severity: "medium", instruction: "检查争议解决方式与管辖地是否明确" },
				{ id: "missing_clause", title: "必备条款缺失", severity: "high", instruction: "检查标的、金额、期限、双方主体等必备条款是否缺失" },
			],
		},
		{
			key: "official",
			name: "公文规范审阅",
			description: "检查错别字、日期数字、称谓抬头与公文要素",
			instruction: "只报告能从原文确认的规范问题；不要改写事实。",
			rules: [
				{ id: "typo", title: "错别字与标点", severity: "medium", instruction: "检查明显错别字、重复字与标点误用" },
				{ id: "date_number", title: "日期与数字格式", severity: "low", instruction: "检查日期、金额与编号格式是否前后一致" },
				{ id: "appellation", title: "称谓与抬头", severity: "medium", instruction: "检查收文单位、抬头与落款称谓是否准确" },
				{ id: "elements", title: "公文要素", severity: "high", instruction: "检查标题、主送机关、正文、落款与日期等必备要素是否齐全" },
			],
		},
	];
	return JSON.parse(JSON.stringify(samples));
}

export {
	REVIEW_RULESET_STORE_REASONS,
	RULESET_FILE_MAX_BYTES,
	deleteReviewRuleset,
	deriveReviewRulesetId,
	inspectStore,
	isValidReviewRulesetId,
	listReviewRulesets,
	readReviewRuleset,
	reviewRulesetsDir,
	sampleReviewRulesets,
	saveReviewRuleset,
};
