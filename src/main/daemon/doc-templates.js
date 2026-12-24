/**
 * 文档模板工坊的工作区存储与读取（#755）：`<工作区>/.zerowork/templates/`。
 *
 * ## 目录与文件
 *
 * - 模板正文：`<id>.docx` / `<id>.md` / `<id>.markdown` / `<id>.txt`
 * - 可选的元数据侧车：`<id>.meta.json`（name / description / fields / outputPattern）
 * - 模板 id 即文件名 stem；同一目录下不允许两个不同扩展名共用同一个 id
 *
 * ## 与剧本存储同口径的防线
 *
 * `.zerowork`、`templates` 目录与目标文件在读写前都做 realpath 与 lstat 检查：
 * 越界或任何一段是符号链接一律拒绝（不跟随）；单个坏模板进 `unloaded` 并
 * 附上原因，不拖垮整个列表。元数据侧车坏了只给 `warnings` 并回退默认值 ——
 * 正文仍然可用，不该因为一段坏 JSON 就把模板藏起来。
 *
 * ## 写盘
 *
 * 原子写（同目录临时文件 + rename）；编辑已有文本模板前先 `recordVersion` 留
 * 旧版，记不下就拒绝写（没有回滚兜底的编辑不该发生）。`.docx` 模板正文不
 * 在这里编辑（从工作区导入），只允许更新侧车元数据。审计只记文件名与字节数，
 * 不记模板正文或字段值。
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
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import JSZip from "jszip";
import { clipAuditDetail, writeAuditRecord } from "./audit.js";
import { isPathInside } from "./hooks.js";
import {
	TEMPLATE_EXTENSIONS,
	TEMPLATE_MAX_DESCRIPTION,
	TEMPLATE_MAX_FILE_BYTES,
	TEMPLATE_MAX_NAME,
	normalizeTemplateMeta,
	renderTextTemplate,
	resolveTemplateFields,
	scanPlaceholders,
	validateOutputPattern,
	validateTemplateValues,
} from "./doc-template-core.js";
import { recordVersion } from "./version-store.js";

const TEMPLATE_ID_MAX = 64;

/** id 允许 Unicode 字母、数字、下划线与连字符；不能包含路径分隔符或点号。 */
const TEMPLATE_ID_RE = /^[\p{L}\p{N}_-]{1,64}$/u;

const META_SUFFIX = ".meta.json";

const META_MAX_BYTES = 256 * 1024;

const TEXT_EXTENSIONS = new Set([".md", ".markdown", ".txt"]);

/** 存储层自己的失败 reason（核心的 reason 原样透出）。 */
const TEMPLATE_STORE_REASONS = Object.freeze({
	INVALID_REQUEST: "invalid-request",
	INVALID_WORKSPACE: "invalid-workspace",
	INVALID_ID: "invalid-id",
	INVALID_DIRECTORY: "invalid-directory",
	OUTSIDE_WORKSPACE: "outside-workspace",
	SYMLINK: "symlink",
	NOT_FOUND: "not-found",
	TOO_LARGE: "too-large",
	UNSUPPORTED_EXT: "unsupported-ext",
	INVALID_BODY: "invalid-body",
	INVALID_DOCX: "invalid-docx",
	VERSION_FAILED: "version-failed",
	MISSING: "missing",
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

/** id 是否合法。 */
function isValidTemplateId(id) {
	if (typeof id !== "string" || id.length === 0 || id.length > TEMPLATE_ID_MAX) return false;
	return TEMPLATE_ID_RE.test(id);
}

function idError(id) {
	return `模板 id 不合法：${JSON.stringify(id)}（只允许 Unicode 字母、数字、下划线与连字符，最长 64 个字符，不能包含路径分隔符或点号）`;
}

function normalizeExtension(ext) {
	if (typeof ext !== "string" || ext.trim() === "") return "";
	const lower = ext.trim().toLowerCase();
	return lower.startsWith(".") ? lower : `.${lower}`;
}

function isTemplateFileName(name) {
	const ext = normalizeExtension(extname(name));
	return name === basename(name) && TEMPLATE_EXTENSIONS.includes(ext);
}

function stemOfTemplateFile(name) {
	const ext = normalizeExtension(extname(name));
	return TEMPLATE_EXTENSIONS.includes(ext) ? name.slice(0, -ext.length) : "";
}

function templatesDir(cwd) {
	return join(cwd, ".zerowork", "templates");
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
		return failStore(TEMPLATE_STORE_REASONS.IO_ERROR, `无法检查 ${label}：${path}（${errorText(probe.error)}）`);
	}
	if (probe.stat === undefined) return { ok: true, exists: false, real: undefined };
	if (probe.stat.isSymbolicLink()) {
		return failStore(
			TEMPLATE_STORE_REASONS.SYMLINK,
			`${label} 是符号链接，已拒绝（不跟随到工作区之外）：${path}`,
		);
	}
	let real;
	try {
		real = realpathSync(path);
	} catch (error) {
		return failStore(
			TEMPLATE_STORE_REASONS.OUTSIDE_WORKSPACE,
			`${label} 无法解析到工作区内：${path}（${errorText(error)}）`,
		);
	}
	if (!isPathInside(rootReal, real)) {
		return failStore(
			TEMPLATE_STORE_REASONS.OUTSIDE_WORKSPACE,
			`${label} 不在工作区之内（可能是指向别处的符号链接）：${real}`,
		);
	}
	let targetStat;
	try {
		targetStat = statSync(real);
	} catch (error) {
		return failStore(TEMPLATE_STORE_REASONS.IO_ERROR, `无法访问 ${label}：${real}（${errorText(error)}）`);
	}
	if (!targetStat.isDirectory()) {
		return failStore(TEMPLATE_STORE_REASONS.INVALID_DIRECTORY, `${label} 不是目录：${path}`);
	}
	return { ok: true, exists: true, real };
}

/** 只检查、不创建：返回工作区真实根与模板目录状态。 */
function inspectStore(cwd) {
	if (typeof cwd !== "string" || cwd.trim() === "") {
		return failStore(TEMPLATE_STORE_REASONS.INVALID_WORKSPACE, "工作区路径不能为空");
	}
	const absolute = resolve(cwd);
	let rootStat;
	try {
		rootStat = statSync(absolute);
	} catch (error) {
		return failStore(
			TEMPLATE_STORE_REASONS.INVALID_WORKSPACE,
			`工作区目录不存在或不可访问：${cwd}（${errorText(error)}）`,
		);
	}
	if (!rootStat.isDirectory()) {
		return failStore(TEMPLATE_STORE_REASONS.INVALID_WORKSPACE, `工作区路径不是目录：${cwd}`);
	}
	let rootReal;
	try {
		rootReal = realpathSync(absolute);
	} catch (error) {
		return failStore(
			TEMPLATE_STORE_REASONS.INVALID_WORKSPACE,
			`无法解析工作区真实路径：${cwd}（${errorText(error)}）`,
		);
	}
	const configPath = join(rootReal, ".zerowork");
	const dirPath = join(configPath, "templates");
	const config = checkContainerDir(rootReal, configPath, ".zerowork");
	if (!config.ok) return config;
	const dir = checkContainerDir(rootReal, dirPath, ".zerowork/templates");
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
			return failStore(TEMPLATE_STORE_REASONS.IO_ERROR, `创建模板目录失败：${before.dirPath}（${errorText(error)}）`);
		}
	}
	const after = inspectStore(cwd);
	if (!after.ok) return after;
	if (!after.exists) {
		return failStore(TEMPLATE_STORE_REASONS.IO_ERROR, `模板目录创建后仍不存在：${before.dirPath}`);
	}
	return after;
}

/** 列出模板目录里现有模板的 id 集合（任何受支持扩展名）。 */
function existingTemplateIds(store) {
	const ids = new Set();
	if (!store.exists) return ids;
	let names;
	try {
		names = readdirSync(store.dirReal);
	} catch {
		return ids;
	}
	for (const name of names) {
		if (!isTemplateFileName(name)) continue;
		const id = stemOfTemplateFile(name);
		if (id !== "") ids.add(id);
	}
	return ids;
}

/** 由名称派生一个未占用的模板 id（Unicode 字母 / 数字 / 下划线 / 连字符）。 */
function deriveTemplateId(name, existing = new Set()) {
	let base = String(name ?? "")
		.trim()
		.replace(/\s+/g, "-")
		.replace(/[^\p{L}\p{N}_-]/gu, "")
		.replace(/^-+|-+$/g, "");
	if (base === "") base = "模板";
	if (base.length > TEMPLATE_ID_MAX) base = base.slice(0, TEMPLATE_ID_MAX);
	if (!existing.has(base)) return base;
	let index = 2;
	while (index < 1000) {
		const suffix = `-${index}`;
		const room = TEMPLATE_ID_MAX - suffix.length;
		const candidate = `${base.slice(0, room)}${suffix}`;
		if (!existing.has(candidate)) return candidate;
		index += 1;
	}
	return `${base.slice(0, TEMPLATE_ID_MAX - 5)}-${Date.now().toString(36).slice(-4)}`;
}

/** 某 id 已存在的正文文件（任意受支持扩展名）。 */
function findTemplateFile(store, id) {
	if (!store.exists) return { ok: true, found: false };
	let names;
	try {
		names = readdirSync(store.dirReal);
	} catch (error) {
		return failStore(TEMPLATE_STORE_REASONS.IO_ERROR, `读取模板目录失败：${store.dirPath}（${errorText(error)}）`);
	}
	const matches = names.filter((name) => {
		if (!isTemplateFileName(name)) return false;
		return stemOfTemplateFile(name) === id;
	});
	if (matches.length === 0) return { ok: true, found: false };
	if (matches.length > 1) {
		return failStore(
			TEMPLATE_STORE_REASONS.INVALID_ID,
			`模板 id「${id}」同时存在多个不同扩展名的文件：${matches.join("、")}；请删掉多余的一个`,
		);
	}
	const fileName = matches[0];
	const ext = normalizeExtension(extname(fileName));
	return { ok: true, found: true, fileName, ext, path: join(store.dirReal, fileName) };
}

/** 校验目标正文文件是否安全（不存在也算 ok，供导入/新建检查）。 */
function inspectTemplateFile(store, path, fileName) {
	if (!isPathInside(store.rootReal, path)) {
		return failStore(TEMPLATE_STORE_REASONS.OUTSIDE_WORKSPACE, `模板文件不在工作区之内：${fileName}`);
	}
	const probe = tryLstat(path);
	if (!probe.ok) {
		return failStore(TEMPLATE_STORE_REASONS.IO_ERROR, `无法检查模板文件 ${fileName}：${errorText(probe.error)}`);
	}
	if (probe.stat === undefined) return { ok: true, stat: undefined };
	const stat = probe.stat;
	if (stat.isSymbolicLink()) {
		return failStore(TEMPLATE_STORE_REASONS.SYMLINK, `模板文件 ${fileName} 是符号链接，已拒绝（不跟随）`);
	}
	if (!stat.isFile()) {
		return failStore(TEMPLATE_STORE_REASONS.IO_ERROR, `模板路径不是普通文件：${fileName}`);
	}
	let real;
	try {
		real = realpathSync(path);
	} catch (error) {
		return failStore(TEMPLATE_STORE_REASONS.IO_ERROR, `无法解析模板真实路径 ${fileName}：${errorText(error)}`);
	}
	if (!isPathInside(store.rootReal, real)) {
		return failStore(
			TEMPLATE_STORE_REASONS.OUTSIDE_WORKSPACE,
			`模板文件 ${fileName} 的真实路径不在工作区之内：${real}`,
		);
	}
	if (stat.size > TEMPLATE_MAX_FILE_BYTES) {
		return failStore(
			TEMPLATE_STORE_REASONS.TOO_LARGE,
			`模板文件 ${fileName} 超过 ${TEMPLATE_MAX_FILE_BYTES} 字节上限（实际 ${stat.size} 字节）`,
		);
	}
	return { ok: true, stat, real };
}

/* ── docx 文本提取（只读，不依赖 Python 运行时） ─────────────────── */

const XML_ENTITY_RE = /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g;

function decodeXmlEntities(value) {
	return value.replace(XML_ENTITY_RE, (whole, entity) => {
		if (entity === "amp") return "&";
		if (entity === "lt") return "<";
		if (entity === "gt") return ">";
		if (entity === "quot") return '"';
		if (entity === "apos") return "'";
		if (entity[1] === "x" || entity[1] === "X") {
			const code = Number.parseInt(entity.slice(2), 16);
			return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
		}
		const code = Number.parseInt(entity.slice(1), 10);
		return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
	});
}

/** 从一段 WordprocessingML XML 里按段落提取纯文本（跨 run 拼接）。 */
function extractParagraphsFromXml(xml) {
	const paragraphs = [];
	const paragraphRe = /<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g;
	let paragraphMatch = paragraphRe.exec(xml);
	while (paragraphMatch !== null) {
		const chunk = paragraphMatch[1] ?? "";
		let text = "";
		const textRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g;
		let textMatch = textRe.exec(chunk);
		while (textMatch !== null) {
			text += decodeXmlEntities(textMatch[1] ?? "");
			textMatch = textRe.exec(chunk);
		}
		paragraphs.push(text);
		paragraphMatch = paragraphRe.exec(xml);
	}
	return paragraphs;
}

/**
 * 用 JSZip 只读提取 `.docx` 模板的正文 / 页眉 / 页脚段落文本。
 *
 * 供列表识别占位符与文本预览使用（不依赖 Python 运行时）；实际生成仍走
 * `render_template.py`，那里对 XML 结构与跨 run 有严格校验。
 */
async function extractDocxTemplateText(buffer) {
	let zip;
	try {
		zip = await JSZip.loadAsync(buffer);
	} catch (error) {
		return failStore(TEMPLATE_STORE_REASONS.INVALID_DOCX, `模板不是有效的 .docx 压缩包：${errorText(error)}`);
	}
	const names = Object.keys(zip.files);
	if (!names.includes("word/document.xml")) {
		return failStore(TEMPLATE_STORE_REASONS.INVALID_DOCX, "模板缺少 word/document.xml，不是有效的 .docx");
	}
	const targets = [
		"word/document.xml",
		...names.filter((name) => /^word\/(?:header|footer)\d+\.xml$/u.test(name)).sort(),
	];
	const paragraphs = [];
	for (const name of targets) {
		const entry = zip.file(name);
		if (entry === null || entry === undefined) continue;
		let xml;
		try {
			xml = await entry.async("string");
		} catch (error) {
			return failStore(TEMPLATE_STORE_REASONS.INVALID_DOCX, `无法读取 ${name}：${errorText(error)}`);
		}
		paragraphs.push(...extractParagraphsFromXml(xml));
	}
	return { ok: true, text: paragraphs.join("\n") };
}

/* ── 元数据与审计 ─────────────────────────────────────────────────── */

function serializeMeta(meta) {
	const payload = {
		version: 1,
		name: typeof meta?.name === "string" ? meta.name : "",
		description: typeof meta?.description === "string" ? meta.description : "",
		fields: Array.isArray(meta?.fields) ? meta.fields : [],
		outputPattern: typeof meta?.outputPattern === "string" ? meta.outputPattern : "",
	};
	return `${JSON.stringify(payload, null, 2)}\n`;
}

function emptyMeta() {
	return { name: "", description: "", fields: [], outputPattern: "" };
}

/** 读取并规整侧车元数据；坏侧车只给 warning，不致命。 */
function readMetaSidecar(store, id) {
	if (!store.exists) return { ok: true, meta: emptyMeta(), warnings: [] };
	const metaPath = join(store.dirReal, `${id}${META_SUFFIX}`);
	const probe = tryLstat(metaPath);
	if (!probe.ok) {
		return {
			ok: true,
			meta: emptyMeta(),
			warnings: [`无法检查元数据文件 ${id}${META_SUFFIX}：${errorText(probe.error)}，已忽略元数据`],
		};
	}
	if (probe.stat === undefined) return { ok: true, meta: emptyMeta(), warnings: [] };
	if (probe.stat.isSymbolicLink() || !probe.stat.isFile()) {
		return { ok: true, meta: emptyMeta(), warnings: [`元数据文件 ${id}${META_SUFFIX} 不是普通文件，已忽略`] };
	}
	let real;
	try {
		real = realpathSync(metaPath);
	} catch {
		return { ok: true, meta: emptyMeta(), warnings: [`元数据文件 ${id}${META_SUFFIX} 无法解析，已忽略`] };
	}
	if (!isPathInside(store.rootReal, real)) {
		return { ok: true, meta: emptyMeta(), warnings: [`元数据文件 ${id}${META_SUFFIX} 不在工作区内，已忽略`] };
	}
	if (probe.stat.size > META_MAX_BYTES) {
		return { ok: true, meta: emptyMeta(), warnings: [`元数据文件 ${id}${META_SUFFIX} 过大，已忽略`] };
	}
	let raw;
	try {
		raw = JSON.parse(readFileSync(metaPath, "utf8"));
	} catch (error) {
		return {
			ok: true,
			meta: emptyMeta(),
			warnings: [`元数据文件 ${id}${META_SUFFIX} 不是合法 JSON：${errorText(error)}，已忽略元数据`],
		};
	}
	const normalized = normalizeTemplateMeta(raw);
	if (!normalized.ok) {
		return {
			ok: true,
			meta: emptyMeta(),
			warnings: [`元数据文件 ${id}${META_SUFFIX} 无效（${normalized.message}），已忽略元数据`],
		};
	}
	return { ok: true, meta: normalized.meta, warnings: [] };
}

function audit(options, record) {
	const entry = { category: "file", outcome: "allowed", detail: clipAuditDetail(record.detail) };
	try {
		if (typeof options.audit === "function") options.audit(entry);
		else writeAuditRecord(entry);
	} catch {
		/* 审计失败不掩盖主操作结果 */
	}
}

function writeAtomic(dir, targetPath, data) {
	const tmp = join(dir, `.${basename(targetPath)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
	try {
		writeFileSync(tmp, data, { encoding: "utf8", flag: "wx" });
		renameSync(tmp, targetPath);
	} catch (error) {
		try {
			rmSync(tmp, { force: true });
		} catch {
			/* 残留的是隐藏 .tmp，不会被列表当成模板 */
		}
		throw error;
	}
}

async function loadTemplateFromFile(store, id, fileName, ext, size, mtime) {
	const path = join(store.dirReal, fileName);
	const fileCheck = inspectTemplateFile(store, path, fileName);
	if (!fileCheck.ok) return fileCheck;
	if (fileCheck.stat === undefined) {
		return failStore(TEMPLATE_STORE_REASONS.MISSING, `模板文件不存在：${fileName}`);
	}
	const metaRead = readMetaSidecar(store, id);
	const warnings = [...metaRead.warnings];
	let buffer;
	try {
		buffer = readFileSync(path);
	} catch (error) {
		return failStore(TEMPLATE_STORE_REASONS.IO_ERROR, `读取模板文件 ${fileName} 失败：${errorText(error)}`);
	}
	let templateText;
	if (ext === ".docx") {
		const extracted = await extractDocxTemplateText(buffer);
		if (!extracted.ok) return extracted;
		templateText = extracted.text;
	} else if (TEXT_EXTENSIONS.has(ext)) {
		try {
			templateText = buffer.toString("utf8").replace(/^\uFEFF/, "");
		} catch (error) {
			return failStore(TEMPLATE_STORE_REASONS.IO_ERROR, `读取模板文件 ${fileName} 失败：${errorText(error)}`);
		}
	} else {
		return failStore(TEMPLATE_STORE_REASONS.UNSUPPORTED_EXT, `不支持的模板格式：${ext}（${fileName}）`);
	}
	const scanned = scanPlaceholders(templateText);
	if (!scanned.ok) return scanned;
	const resolved = resolveTemplateFields({ placeholderKeys: scanned.keys, metaFields: metaRead.meta.fields });
	warnings.push(...resolved.warnings);
	return {
		ok: true,
		template: {
			id,
			fileName,
			ext,
			name: metaRead.meta.name || id,
			description: metaRead.meta.description,
			outputPattern: metaRead.meta.outputPattern,
			fields: resolved.fields,
			warnings,
			size: size ?? fileCheck.stat.size,
			mtime: mtime ?? Math.trunc(fileCheck.stat.mtimeMs),
		},
		text: templateText,
		body: ext === ".docx" ? undefined : templateText,
	};
}

/**
 * 列出当前工作区的模板。
 *
 * 返回 `{ ok:true, templates, unloaded, warnings }`；目录不存在时返回空列表
 * （不创建目录）。坏模板进 `unloaded` 带原因，坏元数据只进 `warnings`。
 */
async function listTemplates(input = {}) {
	if (!isPlainObject(input)) {
		return failStore(TEMPLATE_STORE_REASONS.INVALID_REQUEST, "列出模板需要传入 { cwd } 对象");
	}
	const store = inspectStore(input.cwd);
	if (!store.ok) return store;
	if (!store.exists) return { ok: true, templates: [], unloaded: [], warnings: [] };

	let names;
	try {
		names = readdirSync(store.dirReal);
	} catch (error) {
		return failStore(TEMPLATE_STORE_REASONS.IO_ERROR, `读取模板目录失败：${store.dirPath}（${errorText(error)}）`);
	}
	names.sort();
	const templates = [];
	const unloaded = [];
	const warnings = [];
	const seenIds = new Set();

	for (const fileName of names) {
		if (!isTemplateFileName(fileName)) continue;
		const ext = normalizeExtension(extname(fileName));
		const id = stemOfTemplateFile(fileName);
		if (!isValidTemplateId(id)) {
			unloaded.push({
				fileName,
				reason: TEMPLATE_STORE_REASONS.INVALID_ID,
				message: idError(id),
			});
			continue;
		}
		if (seenIds.has(id)) {
			unloaded.push({
				fileName,
				reason: TEMPLATE_STORE_REASONS.INVALID_ID,
				message: `模板 id「${id}」与另一个扩展名的文件重复，已跳过`,
			});
			continue;
		}
		seenIds.add(id);
		const path = join(store.dirReal, fileName);
		const probe = tryLstat(path);
		if (!probe.ok) {
			unloaded.push({ fileName, reason: TEMPLATE_STORE_REASONS.IO_ERROR, message: `无法检查文件：${errorText(probe.error)}` });
			continue;
		}
		if (probe.stat === undefined) continue;
		if (probe.stat.isSymbolicLink()) {
			unloaded.push({ fileName, reason: TEMPLATE_STORE_REASONS.SYMLINK, message: "是符号链接，已跳过（不跟随）" });
			continue;
		}
		if (!probe.stat.isFile()) {
			unloaded.push({ fileName, reason: TEMPLATE_STORE_REASONS.IO_ERROR, message: "不是普通文件，已跳过" });
			continue;
		}
		if (probe.stat.size > TEMPLATE_MAX_FILE_BYTES) {
			unloaded.push({
				fileName,
				reason: TEMPLATE_STORE_REASONS.TOO_LARGE,
				message: `文件超过 ${TEMPLATE_MAX_FILE_BYTES} 字节上限（实际 ${probe.stat.size} 字节），已跳过`,
			});
			continue;
		}
		const loaded = await loadTemplateFromFile(
			store,
			id,
			fileName,
			ext,
			probe.stat.size,
			Math.trunc(probe.stat.mtimeMs),
		);
		if (!loaded.ok) {
			unloaded.push({
				fileName,
				reason: loaded.reason ?? TEMPLATE_STORE_REASONS.IO_ERROR,
				message: loaded.message ?? "无法读取模板",
			});
			continue;
		}
		templates.push(loaded.template);
		for (const warning of loaded.template.warnings) warnings.push(`${fileName}：${warning}`);
	}
	return { ok: true, templates, unloaded, warnings };
}

/** 读取一份模板（含正文/提取文本与字段），供编辑与预览使用。 */
async function readTemplate(input = {}) {
	if (!isPlainObject(input)) {
		return failStore(TEMPLATE_STORE_REASONS.INVALID_REQUEST, "读取模板需要传入 { cwd, id } 对象");
	}
	const { cwd, id } = input;
	if (!isValidTemplateId(id)) return failStore(TEMPLATE_STORE_REASONS.INVALID_ID, idError(id));
	const store = inspectStore(cwd);
	if (!store.ok) return store;
	if (!store.exists) {
		return failStore(TEMPLATE_STORE_REASONS.NOT_FOUND, `找不到模板：${id}（模板目录尚未创建）`);
	}
	const found = findTemplateFile(store, id);
	if (!found.ok) return found;
	if (!found.found) return failStore(TEMPLATE_STORE_REASONS.NOT_FOUND, `找不到模板：${id}`);
	const loaded = await loadTemplateFromFile(store, id, found.fileName, found.ext, undefined, undefined);
	if (!loaded.ok) return loaded;
	const template = { ...loaded.template, text: loaded.text };
	if (loaded.body !== undefined) template.body = loaded.body;
	return { ok: true, template };
}

/** 用给定值渲染纯文本预览（docx 预览为提取文本预览，不是版式预览）。 */
async function previewTemplate(input = {}) {
	if (!isPlainObject(input)) {
		return failStore(TEMPLATE_STORE_REASONS.INVALID_REQUEST, "预览模板需要传入 { cwd, id, values } 对象");
	}
	const read = await readTemplate({ cwd: input.cwd, id: input.id });
	if (!read.ok) return read;
	const template = read.template;
	const checked = validateTemplateValues(template.fields, isPlainObject(input.values) ? input.values : {});
	if (!checked.ok) return checked;
	const rendered = renderTextTemplate(template.text, checked.values);
	if (!rendered.ok) return rendered;
	return { ok: true, text: rendered.text, fields: template.fields, templateId: template.id };
}

/** 校验一个相对于工作区的路径（直接文件或某级父目录），逐段拒绝符号链接。 */
function resolveWorkspaceFile(rootReal, rawPath) {
	if (typeof rawPath !== "string" || rawPath.trim() === "") {
		return failStore(TEMPLATE_STORE_REASONS.INVALID_REQUEST, "文件路径不能为空");
	}
	if (rawPath.includes("\0")) return failStore(TEMPLATE_STORE_REASONS.INVALID_REQUEST, "文件路径含 NUL 字符");
	const abs = isAbsolute(rawPath) ? resolve(rawPath) : resolve(rootReal, rawPath);
	const rel = relative(rootReal, abs);
	if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
		return failStore(TEMPLATE_STORE_REASONS.OUTSIDE_WORKSPACE, `文件不在工作区内：${rawPath}`);
	}
	const segments = rel.split(sep).filter((segment) => segment !== "");
	let current = rootReal;
	for (const segment of segments) {
		current = join(current, segment);
		const probe = tryLstat(current);
		if (!probe.ok) {
			return failStore(TEMPLATE_STORE_REASONS.IO_ERROR, `无法检查路径 ${rawPath}：${errorText(probe.error)}`);
		}
		if (probe.stat === undefined) {
			return failStore(TEMPLATE_STORE_REASONS.MISSING, `找不到文件：${rawPath}`);
		}
		if (probe.stat.isSymbolicLink()) {
			return failStore(
				TEMPLATE_STORE_REASONS.SYMLINK,
				`路径中的「${segment}」是符号链接，已拒绝（不跟随）：${rawPath}`,
			);
		}
		if (current !== abs && !probe.stat.isDirectory()) {
			return failStore(TEMPLATE_STORE_REASONS.INVALID_REQUEST, `路径中间项不是目录：${rawPath}`);
		}
	}
	const stat = lstatSync(abs);
	if (!stat.isFile()) {
		return failStore(TEMPLATE_STORE_REASONS.INVALID_REQUEST, `不是普通文件：${rawPath}`);
	}
	if (stat.size > TEMPLATE_MAX_FILE_BYTES) {
		return failStore(
			TEMPLATE_STORE_REASONS.TOO_LARGE,
			`文件超过 ${TEMPLATE_MAX_FILE_BYTES} 字节上限（实际 ${stat.size} 字节）：${rawPath}`,
		);
	}
	let real;
	try {
		real = realpathSync(abs);
	} catch (error) {
		return failStore(TEMPLATE_STORE_REASONS.IO_ERROR, `无法解析真实路径：${rawPath}（${errorText(error)}）`);
	}
	if (!isPathInside(rootReal, real)) {
		return failStore(TEMPLATE_STORE_REASONS.OUTSIDE_WORKSPACE, `文件真实路径不在工作区内：${rawPath}`);
	}
	return { ok: true, absPath: real, stat };
}

/** 写侧车元数据（先校验，再原子写）。 */
function writeMetaSidecar(store, id, meta) {
	const metaPath = join(store.dirReal, `${id}${META_SUFFIX}`);
	const probe = tryLstat(metaPath);
	if (!probe.ok) {
		return failStore(TEMPLATE_STORE_REASONS.IO_ERROR, `无法检查元数据文件：${errorText(probe.error)}`);
	}
	if (probe.stat !== undefined && (probe.stat.isSymbolicLink() || !probe.stat.isFile())) {
		return failStore(TEMPLATE_STORE_REASONS.SYMLINK, `元数据文件不是普通文件，无法写入：${id}${META_SUFFIX}`);
	}
	try {
		writeAtomic(store.dirReal, metaPath, serializeMeta(meta));
	} catch (error) {
		return failStore(TEMPLATE_STORE_REASONS.IO_ERROR, `写入模板元数据失败：${errorText(error)}`);
	}
	return { ok: true };
}

/**
 * 新建或编辑文本模板（`.md` / `.markdown` / `.txt`）；编辑 `.docx` 只更新元数据。
 *
 * 入参 `{ cwd, id?, name, description?, outputPattern?, fields?, ext?, body? }`。
 * 带已存在的 `id` 视为编辑；编辑文本正文前先 `recordVersion` 留旧版。
 */
async function saveTemplate(input = {}, options = {}) {
	if (!isPlainObject(input)) {
		return failStore(TEMPLATE_STORE_REASONS.INVALID_REQUEST, "保存模板需要传入对象");
	}
	const inspected = inspectStore(input.cwd);
	if (!inspected.ok) return inspected;
	const existing = inspected.exists ? findTemplateFile(inspected, input.id) : { ok: true, found: false };
	if (!existing.ok) return existing;
	const editing = typeof input.id === "string" && input.id !== "" && existing.found;
	if (typeof input.id === "string" && input.id !== "" && !existing.found && !isValidTemplateId(input.id)) {
		return failStore(TEMPLATE_STORE_REASONS.INVALID_ID, idError(input.id));
	}

	const existingMeta = editing ? readMetaSidecar(inspected, input.id).meta : emptyMeta();
	const metaInput = {
		name: input.name !== undefined ? input.name : existingMeta.name,
		description: input.description !== undefined ? input.description : existingMeta.description,
		outputPattern: input.outputPattern !== undefined ? input.outputPattern : existingMeta.outputPattern,
		fields: input.fields !== undefined ? input.fields : existingMeta.fields,
	};
	const normalizedMeta = normalizeTemplateMeta(metaInput);
	if (!normalizedMeta.ok) return normalizedMeta;
	const meta = normalizedMeta.meta;

	let targetId;
	let targetExt;
	let bodyText;
	let oldBodyText;
	let editingBody = false;

	if (editing) {
		targetId = input.id;
		targetExt = existing.ext;
		const fileCheck = inspectTemplateFile(inspected, existing.path, existing.fileName);
		if (!fileCheck.ok) return fileCheck;
		if (targetExt === ".docx") {
			if (input.body !== undefined) {
				return failStore(
					TEMPLATE_STORE_REASONS.UNSUPPORTED_EXT,
					".docx 模板的正文不能在这里编辑；只允许修改名称、描述与输出文件名模式",
				);
			}
			const read = await readTemplate({ cwd: input.cwd, id: targetId });
			if (!read.ok) return read;
			const patternCheck = validateOutputPattern(
				meta.outputPattern,
				read.template.fields.map((field) => field.key),
			);
			if (!patternCheck.ok) return patternCheck;
		} else {
			try {
				oldBodyText = readFileSync(existing.path, "utf8").replace(/^\uFEFF/, "");
			} catch (error) {
				return failStore(TEMPLATE_STORE_REASONS.IO_ERROR, `读取原模板失败：${errorText(error)}`);
			}
			if (input.body !== undefined) {
				if (typeof input.body !== "string") {
					return failStore(TEMPLATE_STORE_REASONS.INVALID_BODY, "模板正文必须是文本");
				}
				bodyText = input.body;
				editingBody = true;
			} else {
				bodyText = oldBodyText;
			}
		}
	} else {
		targetExt = normalizeExtension(input.ext ?? ".md") || ".md";
		if (targetExt === ".docx") {
			return failStore(
				TEMPLATE_STORE_REASONS.UNSUPPORTED_EXT,
				"不能直接新建 .docx 模板；请先用 Word 写好 .docx 文件放进工作区，再「从工作区导入」",
			);
		}
		if (!TEXT_EXTENSIONS.has(targetExt)) {
			return failStore(
				TEMPLATE_STORE_REASONS.UNSUPPORTED_EXT,
				`不支持的模板格式：${targetExt}。文本模板支持 .md / .markdown / .txt；.docx 请从工作区导入`,
			);
		}
		if (typeof input.body !== "string" || input.body.trim() === "") {
			return failStore(TEMPLATE_STORE_REASONS.INVALID_BODY, "模板正文不能为空");
		}
		bodyText = input.body;
		if (typeof input.id === "string" && input.id !== "") {
			if (!isValidTemplateId(input.id)) return failStore(TEMPLATE_STORE_REASONS.INVALID_ID, idError(input.id));
			if (existingTemplateIds(inspected).has(input.id)) {
				return failStore(TEMPLATE_STORE_REASONS.INVALID_ID, `模板 id「${input.id}」已被占用`);
			}
			targetId = input.id;
		} else {
			targetId = deriveTemplateId(meta.name || "模板", existingTemplateIds(inspected));
		}
	}

	if (meta.name.trim() === "") meta.name = targetId;
	if (meta.name.length > TEMPLATE_MAX_NAME || meta.description.length > TEMPLATE_MAX_DESCRIPTION) {
		return failStore(TEMPLATE_STORE_REASONS.INVALID_REQUEST, "模板名称或描述过长");
	}

	if (bodyText !== undefined) {
		const scanned = scanPlaceholders(bodyText);
		if (!scanned.ok) return scanned;
		const patternCheck = validateOutputPattern(meta.outputPattern, scanned.keys);
		if (!patternCheck.ok) return patternCheck;
	}

	const store = ensureStore(input.cwd);
	if (!store.ok) return store;

	const fileName = `${targetId}${targetExt}`;
	const bodyPath = join(store.dirReal, fileName);

	if (editing && editingBody) {
		const fileCheck = inspectTemplateFile(store, bodyPath, fileName);
		if (!fileCheck.ok) return fileCheck;
		const record = typeof options.recordVersion === "function" ? options.recordVersion : recordVersion;
		let recorded;
		try {
			recorded = await record({
				path: bodyPath,
				content: oldBodyText ?? "",
				at: typeof options.now === "number" ? options.now : Date.now(),
			});
		} catch (error) {
			return failStore(
				TEMPLATE_STORE_REASONS.VERSION_FAILED,
				`无法保存模板旧版本：${errorText(error)}。为避免无法回滚，已拒绝写入，原模板未改动。`,
			);
		}
		if (recorded?.recorded !== true) {
			const detail = typeof recorded?.reason === "string" && recorded.reason !== "" ? recorded.reason : "未知原因";
			return failStore(
				TEMPLATE_STORE_REASONS.VERSION_FAILED,
				`无法保存模板旧版本（${detail}）。为避免无法回滚，已拒绝写入，原模板未改动。`,
			);
		}
	}

	if (!editing || editingBody) {
		const probe = tryLstat(bodyPath);
		if (!probe.ok) {
			return failStore(TEMPLATE_STORE_REASONS.IO_ERROR, `无法检查模板文件：${errorText(probe.error)}`);
		}
		if (probe.stat !== undefined && (probe.stat.isSymbolicLink() || !probe.stat.isFile())) {
			return failStore(TEMPLATE_STORE_REASONS.SYMLINK, `模板路径不是普通文件，无法写入：${fileName}`);
		}
		try {
			writeAtomic(store.dirReal, bodyPath, bodyText);
		} catch (error) {
			return failStore(TEMPLATE_STORE_REASONS.IO_ERROR, `写入模板 ${fileName} 失败：${errorText(error)}`);
		}
	}
	const wroteMeta = writeMetaSidecar(store, targetId, meta);
	if (!wroteMeta.ok) return wroteMeta;

	const read = await readTemplate({ cwd: input.cwd, id: targetId });
	if (!read.ok) return read;
	audit(options, {
		detail: `模板保存：${fileName}，${Buffer.byteLength(bodyText ?? "", "utf8")} 字节`,
	});
	return { ok: true, updated: editing, template: read.template };
}

/**
 * 从工作区导入一份 `.docx` / `.md` / `.markdown` / `.txt` 作为模板（复制，不改源文件）。
 */
async function importTemplate(input = {}, options = {}) {
	if (!isPlainObject(input)) {
		return failStore(TEMPLATE_STORE_REASONS.INVALID_REQUEST, "导入模板需要传入对象");
	}
	const inspected = inspectStore(input.cwd);
	if (!inspected.ok) return inspected;
	const source = resolveWorkspaceFile(inspected.rootReal, input.sourcePath);
	if (!source.ok) return source;
	const ext = normalizeExtension(extname(source.absPath));
	if (!TEMPLATE_EXTENSIONS.includes(ext)) {
		return failStore(
			TEMPLATE_STORE_REASONS.UNSUPPORTED_EXT,
			`不支持的模板格式：${ext === "" ? "无扩展名" : ext}。支持：${TEMPLATE_EXTENSIONS.join(" / ")}`,
		);
	}
	let buffer;
	try {
		buffer = readFileSync(source.absPath);
	} catch (error) {
		return failStore(TEMPLATE_STORE_REASONS.IO_ERROR, `读取源文件失败：${errorText(error)}`);
	}
	let templateText;
	if (ext === ".docx") {
		const extracted = await extractDocxTemplateText(buffer);
		if (!extracted.ok) return extracted;
		templateText = extracted.text;
	} else {
		templateText = buffer.toString("utf8").replace(/^\uFEFF/, "");
	}
	const scanned = scanPlaceholders(templateText);
	if (!scanned.ok) {
		return { ok: false, reason: scanned.reason, message: `${basename(source.absPath)}：${scanned.message}` };
	}
	const sourceStem = basename(source.absPath, extname(source.absPath));
	const metaInput = {
		name: input.name ?? sourceStem,
		description: input.description ?? "",
		outputPattern: input.outputPattern ?? "",
		fields: input.fields,
	};
	const normalizedMeta = normalizeTemplateMeta(metaInput);
	if (!normalizedMeta.ok) return normalizedMeta;
	const meta = normalizedMeta.meta;
	if (meta.name.trim() === "") meta.name = sourceStem;
	const patternCheck = validateOutputPattern(meta.outputPattern, scanned.keys);
	if (!patternCheck.ok) return patternCheck;

	const store = ensureStore(input.cwd);
	if (!store.ok) return store;
	const id = deriveTemplateId(meta.name || sourceStem, existingTemplateIds(store));
	const fileName = `${id}${ext}`;
	const bodyPath = join(store.dirReal, fileName);
	const probe = tryLstat(bodyPath);
	if (!probe.ok) {
		return failStore(TEMPLATE_STORE_REASONS.IO_ERROR, `无法检查目标文件：${errorText(probe.error)}`);
	}
	if (probe.stat !== undefined) {
		return failStore(TEMPLATE_STORE_REASONS.INVALID_ID, `模板文件名已被占用：${fileName}`);
	}
	try {
		writeAtomic(store.dirReal, bodyPath, buffer);
	} catch (error) {
		return failStore(TEMPLATE_STORE_REASONS.IO_ERROR, `写入模板 ${fileName} 失败：${errorText(error)}`);
	}
	const wroteMeta = writeMetaSidecar(store, id, meta);
	if (!wroteMeta.ok) {
		try {
			unlinkSync(bodyPath);
		} catch {
			/* 回滚失败不掩盖元数据写失败 */
		}
		return wroteMeta;
	}
	const read = await readTemplate({ cwd: input.cwd, id });
	if (!read.ok) return read;
	audit(options, {
		detail: `模板导入：${basename(source.absPath)} → ${fileName}，${buffer.length} 字节`,
	});
	return { ok: true, template: read.template };
}

/** 删除模板正文与侧车元数据（不动已生成文件与版本历史）。 */
async function deleteTemplate(input = {}, options = {}) {
	if (!isPlainObject(input)) {
		return failStore(TEMPLATE_STORE_REASONS.INVALID_REQUEST, "删除模板需要传入 { cwd, id } 对象");
	}
	const { cwd, id } = input;
	if (!isValidTemplateId(id)) return failStore(TEMPLATE_STORE_REASONS.INVALID_ID, idError(id));
	const store = inspectStore(cwd);
	if (!store.ok) return store;
	if (!store.exists) {
		return failStore(TEMPLATE_STORE_REASONS.NOT_FOUND, `找不到模板：${id}（模板目录尚未创建）`);
	}
	const found = findTemplateFile(store, id);
	if (!found.ok) return found;
	if (!found.found) return failStore(TEMPLATE_STORE_REASONS.NOT_FOUND, `找不到模板：${id}`);
	const fileCheck = inspectTemplateFile(store, found.path, found.fileName);
	if (!fileCheck.ok) return fileCheck;
	if (fileCheck.stat === undefined) return failStore(TEMPLATE_STORE_REASONS.NOT_FOUND, `找不到模板：${id}`);
	try {
		unlinkSync(found.path);
	} catch (error) {
		return failStore(TEMPLATE_STORE_REASONS.IO_ERROR, `删除模板 ${found.fileName} 失败：${errorText(error)}`);
	}
	const metaPath = join(store.dirReal, `${id}${META_SUFFIX}`);
	const metaProbe = tryLstat(metaPath);
	if (metaProbe.ok && metaProbe.stat !== undefined && metaProbe.stat.isFile() && !metaProbe.stat.isSymbolicLink()) {
		let real;
		try {
			real = realpathSync(metaPath);
		} catch {
			real = "";
		}
		if (real !== "" && isPathInside(store.rootReal, real)) {
			try {
				unlinkSync(metaPath);
			} catch {
				/* 侧车删不掉不影响正文已删除这一事实 */
			}
		}
	}
	audit(options, { detail: `模板删除：${found.fileName}` });
	return { ok: true, id };
}

/** 供生成器定位模板源文件（绝对路径，不暴露给渲染层）。 */
function templateSourcePath(input = {}) {
	if (!isPlainObject(input)) {
		return failStore(TEMPLATE_STORE_REASONS.INVALID_REQUEST, "需要传入 { cwd, id } 对象");
	}
	const { cwd, id } = input;
	if (!isValidTemplateId(id)) return failStore(TEMPLATE_STORE_REASONS.INVALID_ID, idError(id));
	const store = inspectStore(cwd);
	if (!store.ok) return store;
	if (!store.exists) return failStore(TEMPLATE_STORE_REASONS.NOT_FOUND, `找不到模板：${id}`);
	const found = findTemplateFile(store, id);
	if (!found.ok) return found;
	if (!found.found) return failStore(TEMPLATE_STORE_REASONS.NOT_FOUND, `找不到模板：${id}`);
	const fileCheck = inspectTemplateFile(store, found.path, found.fileName);
	if (!fileCheck.ok) return fileCheck;
	if (fileCheck.stat === undefined) return failStore(TEMPLATE_STORE_REASONS.NOT_FOUND, `找不到模板：${id}`);
	return { ok: true, absPath: fileCheck.real, ext: found.ext, fileName: found.fileName };
}

export {
	TEMPLATE_STORE_REASONS,
	deleteTemplate,
	deriveTemplateId,
	extractDocxTemplateText,
	importTemplate,
	inspectStore,
	isValidTemplateId,
	listTemplates,
	previewTemplate,
	readTemplate,
	saveTemplate,
	templateSourcePath,
	templatesDir,
};
