/**
 * 资料成稿工作台的**来源包**（#615）。
 *
 * 用户在工作台选 1–5 个工作区文件，这里负责：
 *
 * 1. 按 `resolveInsideWorkspace` 的口径校验路径（工作区内、非符号链接逃逸）；
 * 2. 用 `doc-extract.js` 的 `extractDocument` 提取文本（md / txt 直接读）；
 * 3. 截断到单文件 40k 字符，生成稳定的 `s1..s5`、sha256 与前 120 字摘要；
 * 4. 返回**不含全文**的来源包 —— 全文只在这一步短暂存在，不落草稿、不进日志。
 *
 * 为什么来源包不存全文：资料可能是合同、薪资表或客户名单。草稿要长期留在配置
 * 目录里供工作台读写，把正文副本塞进去等于多造一份不受版本与审计约束的敏感数据。
 * 模型需要正文时自己用 `read_document` 读；这里只提供「是哪份文件、多长、摘要」。
 *
 * 本模块不 import Electron，可直接单测；提取器可注入（测试不依赖 Python）。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { extractDocument } from "./doc-extract.js";
import { resolveInsideWorkspace, sha256Bytes } from "./doc-edits.js";

/** 一次成稿最多选几份资料。 */
const REPORT_MAX_SOURCES = 5;

/** 单份资料的体积上限（与 docx 写回同一口径）。 */
const REPORT_SOURCE_MAX_BYTES = 20 * 1024 * 1024;

/** 全部资料加起来的体积上限。 */
const REPORT_SOURCES_MAX_TOTAL_BYTES = 50 * 1024 * 1024;

/** 单份资料进入来源包的文本上限。 */
const REPORT_SOURCE_MAX_CHARS = 40_000;

/** 摘要长度（工作台识别用，不用于成稿）。 */
const REPORT_EXCERPT_CHARS = 120;

/** 工作台与模型都能处理的扩展名。 */
const REPORT_SOURCE_EXTENSIONS = new Set([".docx", ".xlsx", ".pptx", ".pdf", ".md", ".markdown", ".txt"]);

/** 纯文本类：不经过 doc-extract（那条路径只收 PDF / Office / ODF）。 */
const PLAIN_TEXT_EXTENSIONS = new Set([".md", ".markdown", ".txt"]);

class ReportSourceError extends Error {
	constructor(code, message) {
		super(message);
		this.name = "ReportSourceError";
		this.code = code;
	}
}

function normalizeText(text) {
	return text.replace(/\r\n?/g, "\n").replace(/\u0000/g, "");
}

function excerptOf(text) {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length <= REPORT_EXCERPT_CHARS ? flat : `${flat.slice(0, REPORT_EXCERPT_CHARS)}…`;
}

/**
 * 去掉提取器在截断时附加的续读提示行。
 *
 * `extractDocument` 的续读提示是给模型看的，混进来源统计会让「字符数」与
 * 「截断判断」都失真；这里只保留正文。
 */
function stripContinuation(text) {
	return text
		.replace(/\[已显示第 [\d-]+ 字符。继续读请用 offset=\d+\]\s*$/u, "")
		.replace(/\[共 \d+ 页，已显示第 [\d-]+ 页。继续读请用 offset=\d+\]\s*$/u, "");
}

/** 把一份文档读满 `cap` 字符（extractDocument 单次有 24k 上限，需要时翻页/续读）。 */
async function extractCapped(extract, path, cap) {
	let offset = 1;
	let out = "";
	for (let round = 0; round < 8 && out.length < cap; round += 1) {
		const result = await extract(path, offset, cap - out.length);
		const chunk = stripContinuation(result.text);
		out += chunk;
		if (result.truncated !== true || result.nextOffset === void 0) break;
		/* 防呆：提取器若没推进 offset，不能在同一页上死循环。 */
		if (result.nextOffset === offset) break;
		offset = result.nextOffset;
	}
	return out.slice(0, cap);
}

async function readPlainText(path, cap) {
	const text = normalizeText(readFileSync(path, "utf8"));
	return text.slice(0, cap);
}

/**
 * 读一份资料，返回来源包条目（不含全文）。
 *
 * @param {string} cwd 工作区根目录
 * @param {string} rawPath 用户/模型给的相对或绝对路径
 * @param {{ id: string, extract?: Function }} options
 */
async function collectOneSource(cwd, rawPath, { id, extract }) {
	const absPath = resolveInsideWorkspace(cwd, rawPath);
	if (absPath === undefined) {
		throw new ReportSourceError("outside-workspace", `来源文件必须在工作区内：${String(rawPath)}`);
	}
	if (!existsSync(absPath)) {
		throw new ReportSourceError("not-found", `来源文件不存在：${String(rawPath)}`);
	}
	const stats = statSync(absPath);
	if (!stats.isFile()) {
		throw new ReportSourceError("not-a-file", `来源不是普通文件：${String(rawPath)}`);
	}
	if (stats.size > REPORT_SOURCE_MAX_BYTES) {
		throw new ReportSourceError("too-large", `来源文件超过 20 MiB：${String(rawPath)}`);
	}
	const ext = extname(absPath).toLowerCase();
	if (!REPORT_SOURCE_EXTENSIONS.has(ext)) {
		throw new ReportSourceError(
			"unsupported",
			`不支持的资料格式 ${ext === "" ? "（无扩展名）" : ext}；支持 docx / xlsx / pptx / pdf / md / txt`,
		);
	}
	const bytes = readFileSync(absPath);
	let text;
	if (PLAIN_TEXT_EXTENSIONS.has(ext)) {
		text = await readPlainText(absPath, REPORT_SOURCE_MAX_CHARS);
	} else {
		text = await extractCapped(extract, absPath, REPORT_SOURCE_MAX_CHARS);
	}
	const normalized = normalizeText(text);
	return {
		source: {
			id,
			path: absPath,
			name: basename(absPath),
			ext,
			bytes: stats.size,
			chars: normalized.length,
			truncated: normalized.length >= REPORT_SOURCE_MAX_CHARS,
			sha256: sha256Bytes(bytes),
			excerpt: excerptOf(normalized),
		},
		text: normalized,
	};
}

/**
 * 收集 1–5 份资料。
 *
 * @param {object} input
 * @param {string} input.cwd
 * @param {string[]} input.paths
 * @param {Function} [input.extract] 测试注入，缺省 `extractDocument`
 * @returns {Promise<{sources: object[], texts: Record<string,string>, warnings: string[]}>}
 */
async function collectReportSources({ cwd, paths, extract = extractDocument } = {}) {
	if (typeof cwd !== "string" || cwd === "") {
		throw new ReportSourceError("bad-request", "缺少工作区目录");
	}
	if (!Array.isArray(paths) || paths.length === 0) {
		throw new ReportSourceError("bad-request", "至少选择一份资料");
	}
	if (paths.length > REPORT_MAX_SOURCES) {
		throw new ReportSourceError("too-many", `一次最多选择 ${REPORT_MAX_SOURCES} 份资料`);
	}
	const seen = new Set();
	const sources = [];
	const texts = {};
	const warnings = [];
	let totalBytes = 0;
	for (let index = 0; index < paths.length; index += 1) {
		const rawPath = paths[index];
		if (typeof rawPath !== "string" || rawPath.trim() === "") {
			throw new ReportSourceError("bad-request", `第 ${index + 1} 份资料的路径为空`);
		}
		const { source, text } = await collectOneSource(cwd, rawPath, {
			id: `s${index + 1}`,
			extract,
		});
		if (seen.has(source.sha256)) {
			throw new ReportSourceError("duplicate", `第 ${index + 1} 份资料与前面重复：${source.name}`);
		}
		seen.add(source.sha256);
		totalBytes += source.bytes;
		if (source.truncated) {
			warnings.push(`「${source.name}」内容较长，只读取了前 ${REPORT_SOURCE_MAX_CHARS} 字符`);
		}
		sources.push(source);
		texts[source.id] = text;
	}
	if (totalBytes > REPORT_SOURCES_MAX_TOTAL_BYTES) {
		throw new ReportSourceError("too-large", "所选资料总大小超过 50 MiB，请减少文件或拆分任务");
	}
	return { sources, texts, warnings };
}

/** 给草稿用的来源字段（去掉全文，只留可展示元数据）。 */
function publicSource(source) {
	return {
		id: source.id,
		path: source.path,
		name: source.name,
		ext: source.ext,
		bytes: source.bytes,
		chars: source.chars,
		truncated: source.truncated,
		sha256: source.sha256,
		excerpt: source.excerpt,
	};
}

export {
	PLAIN_TEXT_EXTENSIONS,
	REPORT_EXCERPT_CHARS,
	REPORT_MAX_SOURCES,
	REPORT_SOURCE_EXTENSIONS,
	REPORT_SOURCE_MAX_BYTES,
	REPORT_SOURCE_MAX_CHARS,
	REPORT_SOURCES_MAX_TOTAL_BYTES,
	ReportSourceError,
	collectOneSource,
	collectReportSources,
	excerptOf,
	publicSource,
	stripContinuation,
};
