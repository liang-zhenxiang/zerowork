/**
 * 双语对照翻译台的纯逻辑层（#816）：语言与术语表校验、段落拆分、提示词、
 * 译文解析、双语 Markdown 渲染与双语文档文件名。
 *
 * 本模块**只做题面计算**：不 import Electron、不读工作区、不调模型。术语表存储、
 * 作业执行与导出在 `translation-glossaries.js` / `translation-runner.js`。
 *
 * ## 缺失译文不伪造
 *
 * 模型漏掉某个段落、返回空文本或用错 id 时一律标 `missing`，由界面明示「未翻译」，
 * 交给用户重译或手动编辑——绝不拿原文冒充译文，也不悄悄删段。
 */
import { errorMessage } from "./extract-core.js";

const TRANSLATION_TARGET_LANGUAGES = Object.freeze([
	Object.freeze({ code: "zh-CN", label: "简体中文" }),
	Object.freeze({ code: "en", label: "English" }),
	Object.freeze({ code: "ja", label: "日本語" }),
	Object.freeze({ code: "ko", label: "한국어" }),
	Object.freeze({ code: "fr", label: "Français" }),
	Object.freeze({ code: "de", label: "Deutsch" }),
	Object.freeze({ code: "es", label: "Español" }),
]);

const TRANSLATION_LANGUAGE_LABELS = Object.freeze(
	Object.fromEntries(TRANSLATION_TARGET_LANGUAGES.map((item) => [item.code, item.label])),
);

const TRANSLATION_SOURCE_LANGUAGES = Object.freeze([
	Object.freeze({ code: "auto", label: "自动识别" }),
	...TRANSLATION_TARGET_LANGUAGES,
]);

const TRANSLATION_MIN_FILES = 1;

const TRANSLATION_MAX_FILES = 10;

const TRANSLATION_MAX_FILE_BYTES = 20 * 1024 * 1024;

const TRANSLATION_MAX_TEXT_CHARS = 24_000;

const TRANSLATION_MAX_PARAGRAPHS = 300;

const TRANSLATION_MAX_GLOSSARY_ENTRIES = 100;

const TRANSLATION_MIN_GLOSSARY_ENTRIES = 1;

const TRANSLATION_MAX_TERM_SOURCE_LENGTH = 60;

const TRANSLATION_MAX_TERM_TARGET_LENGTH = 60;

const TRANSLATION_MAX_GLOSSARY_NAME = 60;

const TRANSLATION_MAX_GLOSSARY_DESCRIPTION = 200;

const TRANSLATION_MAX_INSTRUCTION = 1000;

const TRANSLATION_MAX_FILE_NAME_CHARS = 100;

const TRANSLATION_REASONS = Object.freeze([
	"invalid-language",
	"invalid-glossary",
	"invalid-term",
	"duplicate-term",
	"too-few-terms",
	"too-many-terms",
	"empty-paragraphs",
	"invalid-request",
	"invalid-output",
	"invalid-export",
]);

function isPlainObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(reason, message, extra = {}) {
	return { ok: false, reason, message, ...extra };
}

function stringValue(value, fallback = "") {
	return typeof value === "string" ? value : fallback;
}

function truncateChars(value, max) {
	const chars = Array.from(String(value ?? ""));
	if (chars.length <= max) return { text: chars.join(""), truncated: false };
	return { text: chars.slice(0, max).join(""), truncated: true };
}

/** 是否带控制字符（含换行）；术语表的原文 / 译文不允许出现。 */
function hasControlChar(text) {
	return /[\u0000-\u001f\u007f]/.test(text);
}

/** 校验目标 / 源语言代码；`allowAuto` 时才接受 `auto`。 */
function normalizeTranslationLanguage(code, options = {}) {
	const allowAuto = isPlainObject(options) && options.allowAuto === true;
	const allowed = allowAuto ? TRANSLATION_SOURCE_LANGUAGES : TRANSLATION_TARGET_LANGUAGES;
	if (typeof code !== "string" || !allowed.some((item) => item.code === code)) {
		const choices = allowed.map((item) => item.code).join(" / ");
		return fail("invalid-language", `不支持的语言：${JSON.stringify(code ?? "")}（可选：${choices}）`);
	}
	return { ok: true, code };
}

/** 语言代码转显示标签；未知代码原样返回。 */
function translationLanguageLabel(code) {
	if (typeof code !== "string") return "";
	if (code === "auto") return "自动识别";
	return TRANSLATION_LANGUAGE_LABELS[code] ?? code;
}

/** 规整术语表：name 必填 ≤60、description ≤200、1–100 条 `{source,target}`。 */
function normalizeTranslationGlossary(input) {
	if (!isPlainObject(input)) {
		return fail("invalid-glossary", "术语表必须是对象");
	}
	if (typeof input.name !== "string" || input.name.trim() === "") {
		return fail("invalid-glossary", "请填写术语表名称");
	}
	const name = input.name.trim();
	if (name.length > TRANSLATION_MAX_GLOSSARY_NAME) {
		return fail("invalid-glossary", `术语表名称超过 ${TRANSLATION_MAX_GLOSSARY_NAME} 字符`);
	}
	if (input.description !== undefined && typeof input.description !== "string") {
		return fail("invalid-glossary", "术语表描述必须是字符串");
	}
	const description = stringValue(input.description).trim();
	if (description.length > TRANSLATION_MAX_GLOSSARY_DESCRIPTION) {
		return fail("invalid-glossary", `术语表描述超过 ${TRANSLATION_MAX_GLOSSARY_DESCRIPTION} 字符`);
	}
	const entriesInput = input.entries;
	if (!Array.isArray(entriesInput)) {
		return fail("invalid-term", "术语表条目必须是数组");
	}
	if (entriesInput.length < TRANSLATION_MIN_GLOSSARY_ENTRIES) {
		return fail("too-few-terms", `术语表至少需要 ${TRANSLATION_MIN_GLOSSARY_ENTRIES} 条术语`);
	}
	if (entriesInput.length > TRANSLATION_MAX_GLOSSARY_ENTRIES) {
		return fail(
			"too-many-terms",
			`术语表最多 ${TRANSLATION_MAX_GLOSSARY_ENTRIES} 条术语（当前 ${entriesInput.length} 条）`,
		);
	}
	const entries = [];
	const seen = new Map();
	for (let index = 0; index < entriesInput.length; index += 1) {
		const item = entriesInput[index];
		if (!isPlainObject(item)) {
			return fail("invalid-term", `第 ${index + 1} 条术语必须是对象`, { entryIndex: index });
		}
		if (typeof item.source !== "string" || item.source.trim() === "") {
			return fail("invalid-term", `第 ${index + 1} 条术语缺少原文词`, { entryIndex: index });
		}
		const source = item.source.trim();
		if (source.length > TRANSLATION_MAX_TERM_SOURCE_LENGTH) {
			return fail(
				"invalid-term",
				`第 ${index + 1} 条术语的原文词超过 ${TRANSLATION_MAX_TERM_SOURCE_LENGTH} 字符`,
				{ entryIndex: index },
			);
		}
		if (hasControlChar(source)) {
			return fail("invalid-term", `第 ${index + 1} 条术语的原文词不能包含换行或控制字符`, {
				entryIndex: index,
			});
		}
		if (typeof item.target !== "string" || item.target.trim() === "") {
			return fail("invalid-term", `第 ${index + 1} 条术语缺少译文词`, { entryIndex: index });
		}
		const target = item.target.trim();
		if (target.length > TRANSLATION_MAX_TERM_TARGET_LENGTH) {
			return fail(
				"invalid-term",
				`第 ${index + 1} 条术语的译文词超过 ${TRANSLATION_MAX_TERM_TARGET_LENGTH} 字符`,
				{ entryIndex: index },
			);
		}
		if (hasControlChar(target)) {
			return fail("invalid-term", `第 ${index + 1} 条术语的译文词不能包含换行或控制字符`, {
				entryIndex: index,
			});
		}
		const key = source.toLowerCase();
		if (seen.has(key)) {
			return fail(
				"duplicate-term",
				`术语「${source}」重复（第 ${seen.get(key) + 1} 条与第 ${index + 1} 条）`,
				{ entryIndex: index },
			);
		}
		seen.set(key, index);
		entries.push({ source, target });
	}
	return { ok: true, glossary: { name, description, entries } };
}

/**
 * 把文本拆成翻译段落：Markdown 按空行分块，纯文本按非空行；
 * 每段 trim 后过滤空段。
 */
function splitTextParagraphs(text, ext) {
	if (typeof text !== "string") return [];
	const normalized = text.replace(/\r\n?/g, "\n");
	const extension = typeof ext === "string" ? ext.toLowerCase() : "";
	let chunks;
	if (extension === ".md" || extension === ".markdown") {
		chunks = normalized.split(/\n[ \t]*\n+/);
	} else {
		chunks = normalized.split("\n");
	}
	const paragraphs = [];
	for (const chunk of chunks) {
		const trimmed = chunk.trim();
		if (trimmed !== "") paragraphs.push(trimmed);
	}
	return paragraphs;
}

/**
 * 组装单份文档的翻译提示词。
 *
 * 段落以 `[id] text` 编号列出；输出限定为 `{ "translations": [ { "id": 1, "text": "..." } ] }`，
 * 要求逐段翻译、保持 id 与顺序、不合并拆分、术语命中按映射、不输出解释。
 */
function buildTranslationPrompt(options = {}) {
	const source = isPlainObject(options) ? options : {};
	const paragraphsInput = source.paragraphs;
	if (!Array.isArray(paragraphsInput)) {
		return fail("empty-paragraphs", "没有可供翻译的段落");
	}
	const paragraphs = [];
	for (const item of paragraphsInput) {
		if (typeof item !== "string") continue;
		const trimmed = item.trim();
		if (trimmed !== "") paragraphs.push(trimmed);
	}
	if (paragraphs.length === 0) {
		return fail("empty-paragraphs", "没有可供翻译的段落");
	}
	const targetLanguage = normalizeTranslationLanguage(source.targetLanguage);
	if (!targetLanguage.ok) return targetLanguage;
	const sourceCode = source.sourceLanguage === undefined ? "auto" : source.sourceLanguage;
	const sourceLanguage = normalizeTranslationLanguage(sourceCode, { allowAuto: true });
	if (!sourceLanguage.ok) return sourceLanguage;
	let glossary = null;
	if (isPlainObject(source.glossary)) {
		const normalizedGlossary = normalizeTranslationGlossary(source.glossary);
		if (!normalizedGlossary.ok) return normalizedGlossary;
		glossary = normalizedGlossary.glossary;
	}
	if (source.instruction !== undefined && typeof source.instruction !== "string") {
		return fail("invalid-request", "补充要求必须是字符串");
	}
	const instruction = stringValue(source.instruction).trim();
	if (instruction.length > TRANSLATION_MAX_INSTRUCTION) {
		return fail("invalid-request", `补充要求超过 ${TRANSLATION_MAX_INSTRUCTION} 字符`);
	}
	const maxChars =
		Number.isInteger(source.maxChars) && source.maxChars > 0
			? source.maxChars
			: TRANSLATION_MAX_TEXT_CHARS;
	const docName =
		typeof source.docName === "string" && source.docName.trim() !== ""
			? source.docName.trim()
			: "未命名文档";
	const ext = typeof source.ext === "string" && source.ext !== "" ? source.ext : "未知";

	const blockLines = paragraphs.map((paragraph, index) => `[${index + 1}] ${paragraph}`);
	const block = blockLines.join("\n\n");
	const sliced = truncateChars(block, maxChars);
	const truncated = sliced.truncated;

	const lines = [
		`你是一名专业翻译。请把下面文档的每个段落翻译为${translationLanguageLabel(targetLanguage.code)}。`,
		"只翻译，不解释、不扩写、不删减；不要改动数字、专有名词与格式标记。",
		"",
		"## 语言",
		`- 源语言：${translationLanguageLabel(sourceLanguage.code)}`,
		`- 目标语言：${translationLanguageLabel(targetLanguage.code)}`,
		"",
		"## 术语表",
	];
	if (glossary !== null) {
		for (const entry of glossary.entries) {
			lines.push(`- ${entry.source} → ${entry.target}`);
		}
	} else {
		lines.push("（未使用术语表）");
	}
	lines.push(
		"",
		"## 补充要求",
		instruction === "" ? "（无额外要求）" : instruction,
		"",
		"## 输出要求",
		"只输出一个 JSON 对象，不要输出解释或 Markdown 代码围栏。对象的形状：",
		'{ "translations": [ { "id": 1, "text": "<翻译后的段落>" } ] }',
		"",
		"规则：",
		"- 逐段翻译：每个编号段落各输出一条，保持 id 与原文一致，顺序不变。",
		"- 不要合并或拆分段落；不要遗漏任何编号，也不要编造不存在的 id。",
		"- 术语表里出现的词，译法必须与映射一致。",
		"- text 只放译文本身，不要附带编号、原文或解释。",
		"",
		"## 文档信息",
		`- 名称：${docName}`,
		`- 格式：${ext}`,
		`- 段落数：${paragraphs.length}`,
	);
	if (truncated) {
		lines.push(`- 注意：段落内容过长，仅提供前 ${Array.from(sliced.text).length} 字符；未提供的部分不得凭猜测补写。`);
	}
	lines.push("", "## 待翻译段落");
	if (truncated) {
		lines.push(`（以下仅为待翻译段落的前 ${Array.from(sliced.text).length} 字符，内容过长已截断）`);
	}
	lines.push(sliced.text);
	if (truncated) {
		lines.push(`（以上仅为待翻译段落的前 ${Array.from(sliced.text).length} 字符，内容过长已截断）`);
	}
	return { ok: true, prompt: lines.join("\n"), truncated, paragraphCount: paragraphs.length };
}

function stripOuterFence(text) {
	const match = /^```[^\n]*\n([\s\S]*?)\n?```$/.exec(text);
	return match === null ? text : match[1];
}

function parseJsonObject(raw) {
	const trimmed = raw.trim();
	const attempts = [trimmed];
	const unfenced = stripOuterFence(trimmed).trim();
	if (unfenced !== trimmed) attempts.push(unfenced);
	const first = trimmed.indexOf("{");
	const last = trimmed.lastIndexOf("}");
	if (first !== -1 && last > first) attempts.push(trimmed.slice(first, last + 1));
	for (const candidate of attempts) {
		try {
			const parsed = JSON.parse(candidate);
			if (isPlainObject(parsed)) return { ok: true, value: parsed };
		} catch {
			/* 尝试下一种 */
		}
	}
	return fail("invalid-output", `模型输出不是合法的 JSON 对象（前 120 字：${trimmed.slice(0, 120)}）`);
}

/**
 * 解析并规整模型对一份文档的译文输出。
 *
 * 返回 `{ ok:true, paragraphs:[{id,source,translation,status}], counts }`；
 * 模型漏掉或返回空文本的段落标 `status:"missing"` 且 `translation:""`。
 */
function parseTranslationOutput(raw, options = {}) {
	if (typeof raw !== "string" || raw.trim() === "") {
		return fail("invalid-output", "模型没有返回任何内容");
	}
	const source = isPlainObject(options) ? options : {};
	const rawParagraphs = Array.isArray(source.paragraphs) ? source.paragraphs : [];
	const sources = rawParagraphs.map((item) => (typeof item === "string" ? item : ""));
	if (sources.length === 0) {
		return { ok: true, paragraphs: [], counts: { total: 0, translated: 0, missing: 0 } };
	}
	const parsed = parseJsonObject(raw);
	if (!parsed.ok) return parsed;
	const object = parsed.value;
	if (!Array.isArray(object.translations)) {
		return fail("invalid-output", '模型输出缺少 translations 数组（应以 {"translations": [...]} 返回）');
	}
	const byId = new Map();
	for (const item of object.translations) {
		if (!isPlainObject(item)) continue;
		const id = item.id;
		if (!Number.isInteger(id) || id < 1 || id > sources.length) continue;
		if (typeof item.text !== "string") continue;
		const text = item.text.trim();
		if (text === "") continue;
		if (!byId.has(id)) byId.set(id, text);
	}
	const paragraphs = [];
	let translated = 0;
	for (let index = 0; index < sources.length; index += 1) {
		const id = index + 1;
		const text = byId.get(id);
		if (typeof text === "string") {
			translated += 1;
			paragraphs.push({ id, source: sources[index], translation: text, status: "done" });
		} else {
			paragraphs.push({ id, source: sources[index], translation: "", status: "missing" });
		}
	}
	return {
		ok: true,
		paragraphs,
		counts: { total: sources.length, translated, missing: sources.length - translated },
	};
}

/* ── 双语渲染与文件名 ────────────────────────────────────────────── */

function resolveNowValue(value) {
	if (typeof value === "function") return resolveNowValue(value());
	if (value instanceof Date) return value.getTime();
	if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
	return Date.now();
}

function pad2(value) {
	return String(value).padStart(2, "0");
}

function formatReadableTime(ms) {
	const date = new Date(ms);
	return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function formatStamp(ms) {
	const date = new Date(ms);
	return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}-${pad2(date.getHours())}${pad2(date.getMinutes())}`;
}

/**
 * 渲染双语 Markdown：标题、生成时间、段落计数，逐段给出原文与译文；
 * 没有译文的段落写「（未翻译）」，绝不省略。
 */
function renderBilingualMarkdown(options = {}) {
	const source = isPlainObject(options) ? options : {};
	const documentName =
		typeof source.documentName === "string" && source.documentName.trim() !== ""
			? source.documentName.trim()
			: "未命名文档";
	const targetLabel =
		typeof source.targetLanguage === "string" && source.targetLanguage !== ""
			? translationLanguageLabel(source.targetLanguage)
			: "未指定语言";
	const now = resolveNowValue(source.now);
	const paragraphs = Array.isArray(source.paragraphs)
		? source.paragraphs.filter((item) => isPlainObject(item))
		: [];
	let translated = 0;
	let missing = 0;
	for (const paragraph of paragraphs) {
		const text = stringValue(paragraph.translation).trim();
		if (text === "" || paragraph.status === "missing") missing += 1;
		else translated += 1;
	}
	const lines = [
		`# 双语对照 · ${documentName}（${targetLabel}）`,
		"",
		`- 生成时间：${formatReadableTime(now)}`,
		`- 段落：共 ${paragraphs.length} · 已翻译 ${translated} · 未翻译 ${missing}`,
	];
	for (let index = 0; index < paragraphs.length; index += 1) {
		const paragraph = paragraphs[index];
		const id = Number.isInteger(paragraph.id) && paragraph.id > 0 ? paragraph.id : index + 1;
		const original = stringValue(paragraph.source);
		const text = stringValue(paragraph.translation).trim();
		lines.push(
			"",
			`## ${id}`,
			"",
			"**原文**",
			"",
			original,
			"",
			"**译文**",
			"",
			text === "" || paragraph.status === "missing" ? "（未翻译）" : text,
		);
	}
	return `${lines.join("\n")}\n`;
}

const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function sanitizeStem(input, maxLength, fallback = "文件") {
	let stem = String(input)
		.replace(/[\\/:*?"<>|]/g, "")
		.replace(/[\u0000-\u001f\u007f]/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/^[.\s]+|[.\s]+$/g, "");
	const chars = Array.from(stem);
	if (chars.length > maxLength) stem = chars.slice(0, maxLength).join("").replace(/[.\s]+$/g, "");
	if (stem === "") stem = fallback;
	if (WIN_RESERVED_RE.test(stem)) stem = `_${stem}`;
	return stem;
}

/**
 * 双语文档文件名：`双语-<原主名>-YYYYMMDD-HHmm.<ext>`；
 * `.docx` 保持 `.docx`，其余输出 `.md`；重名大小写不敏感追加 `（2）`，总长 ≤ 100。
 */
function buildTranslationFileName(options = {}) {
	const source = isPlainObject(options) ? options : {};
	const rawName = typeof source.originalName === "string" ? source.originalName.trim() : "";
	const baseName = rawName.split(/[\\/]/).pop() ?? "";
	const dot = baseName.lastIndexOf(".");
	const originalExt = dot > 0 ? baseName.slice(dot).toLowerCase() : "";
	const rawStem = dot > 0 ? baseName.slice(0, dot) : baseName;
	const ext = originalExt === ".docx" ? ".docx" : ".md";
	const stem = sanitizeStem(rawStem, 40);
	const base = `双语-${stem}-${formatStamp(resolveNowValue(source.now))}`;
	const maxStem = Math.max(1, TRANSLATION_MAX_FILE_NAME_CHARS - ext.length);
	const taken =
		typeof source.taken === "function"
			? source.taken
			: (() => {
					const set = new Set();
					if (source.taken instanceof Set) for (const item of source.taken) set.add(String(item).toLowerCase());
					else if (Array.isArray(source.taken)) for (const item of source.taken) set.add(String(item).toLowerCase());
					return (candidate) => set.has(candidate.toLowerCase());
				})();
	const isTaken = (candidate) => {
		try {
			return taken(candidate) === true;
		} catch {
			return false;
		}
	};
	let candidateStem = sanitizeStem(base, maxStem);
	let candidate = `${candidateStem}${ext}`;
	let index = 2;
	while (isTaken(candidate) && index < 1000) {
		const suffix = `（${index}）`;
		const room = Math.max(1, maxStem - Array.from(suffix).length);
		candidateStem = sanitizeStem(base, room);
		candidate = `${candidateStem}${suffix}${ext}`;
		index += 1;
	}
	if (isTaken(candidate)) {
		const suffix = `-${Date.now().toString(36)}`;
		const room = Math.max(1, maxStem - Array.from(suffix).length);
		candidate = `${sanitizeStem(base, room)}${suffix}${ext}`;
	}
	return candidate;
}

export {
	TRANSLATION_LANGUAGE_LABELS,
	TRANSLATION_MAX_FILE_BYTES,
	TRANSLATION_MAX_FILE_NAME_CHARS,
	TRANSLATION_MAX_FILES,
	TRANSLATION_MAX_GLOSSARY_DESCRIPTION,
	TRANSLATION_MAX_GLOSSARY_ENTRIES,
	TRANSLATION_MAX_GLOSSARY_NAME,
	TRANSLATION_MAX_INSTRUCTION,
	TRANSLATION_MAX_PARAGRAPHS,
	TRANSLATION_MAX_TERM_SOURCE_LENGTH,
	TRANSLATION_MAX_TERM_TARGET_LENGTH,
	TRANSLATION_MAX_TEXT_CHARS,
	TRANSLATION_MIN_FILES,
	TRANSLATION_MIN_GLOSSARY_ENTRIES,
	TRANSLATION_REASONS,
	TRANSLATION_SOURCE_LANGUAGES,
	TRANSLATION_TARGET_LANGUAGES,
	buildTranslationFileName,
	buildTranslationPrompt,
	errorMessage,
	normalizeTranslationGlossary,
	normalizeTranslationLanguage,
	parseTranslationOutput,
	renderBilingualMarkdown,
	splitTextParagraphs,
	translationLanguageLabel,
};
