/**
 * 脱敏工作台的纯逻辑层（#797）：脱敏方案校验、类别检测与校验、重叠合并、
 * 脱敏替换、命中上下文与脱敏副本文件名。
 *
 * 本模块**只做题面计算**：不 import Electron、不读文件、不调模型、不联网。
 * 方案存储、文档扫描与副本导出在 `redaction-profiles.js` / `redaction-runner.js`。
 *
 * ## 为什么是「确定性规则 + 逐条复核」而不是模型识别
 *
 * 外发前的脱敏要求可解释、可复现，而且不能因为没配模型就静默降级。这里只做
 * 确定性规则：邮箱 / 手机号 / 身份证（校验码）/ 银行卡（Luhn）/ IPv4 / 网址，
 * 外加用户自己的字面敏感词；每条命中都给出位置与原文片段，由用户在界面逐条确认
 * 「脱敏 / 保留」。不做模糊猜测的姓名、地址实体识别——需要时请写进自定义词。
 */
import { normalizeWhitespace } from "./extract-core.js";

const REDACTION_CATEGORIES = Object.freeze([
	Object.freeze({ id: "email", label: "邮箱", token: "[邮箱]", description: "邮箱地址" }),
	Object.freeze({ id: "phone", label: "手机号", token: "[手机号]", description: "中国大陆 11 位手机号" }),
	Object.freeze({ id: "id_card", label: "身份证号", token: "[身份证号]", description: "18 位居民身份证号（校验码验证）" }),
	Object.freeze({ id: "bank_card", label: "银行卡号", token: "[银行卡号]", description: "16–19 位银行卡号（Luhn 校验）" }),
	Object.freeze({ id: "ip", label: "IP 地址", token: "[IP地址]", description: "IPv4 地址" }),
	Object.freeze({ id: "url", label: "网址", token: "[网址]", description: "http / https 网址" }),
]);

const REDACTION_CATEGORY_IDS = Object.freeze(REDACTION_CATEGORIES.map((item) => item.id));

const REDACTION_CATEGORY_META = Object.freeze(
	Object.fromEntries(REDACTION_CATEGORIES.map((item, index) => [item.id, { ...item, priority: index }])),
);

const REDACTION_CUSTOM_CATEGORY = Object.freeze({
	id: "custom",
	label: "自定义词",
	token: "[自定义词]",
	description: "用户添加的字面敏感词",
	priority: REDACTION_CATEGORIES.length,
});

const REDACTION_MIN_FILES = 1;

const REDACTION_MAX_FILES = 20;

const REDACTION_MAX_FILE_BYTES = 20 * 1024 * 1024;

const REDACTION_MAX_TEXT_CHARS = 500_000;

const REDACTION_MAX_HITS_PER_FILE = 500;

const REDACTION_MAX_CUSTOM_TERMS = 50;

const REDACTION_MIN_CUSTOM_TERM_CHARS = 2;

const REDACTION_MAX_CUSTOM_TERM_CHARS = 50;

const REDACTION_MAX_PROFILE_NAME = 60;

const REDACTION_MAX_PROFILE_DESCRIPTION = 200;

const REDACTION_MAX_FILE_NAME_CHARS = 100;

const REDACTION_REASONS = Object.freeze([
	"invalid-profile",
	"invalid-category",
	"too-many-categories",
	"invalid-custom-term",
	"too-many-custom-terms",
	"empty-profile",
	"invalid-export",
]);

const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

const SUPPORTED_REDACTION_EXTENSIONS = Object.freeze([".docx", ".md", ".markdown", ".txt"]);

function isPlainObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(reason, message) {
	return { ok: false, reason, message };
}

function stringValue(value, fallback = "") {
	return typeof value === "string" ? value : fallback;
}

function isValidRedactionCategory(id) {
	return typeof id === "string" && Object.prototype.hasOwnProperty.call(REDACTION_CATEGORY_META, id);
}

/** 规整脱敏方案（名称 / 描述 / 类别 / 自定义词）。 */
function normalizeRedactionProfile(input) {
	if (!isPlainObject(input)) return fail("invalid-profile", "脱敏方案必须是对象");
	const nameInput = input.name;
	if (typeof nameInput !== "string" || nameInput.trim() === "") {
		return fail("invalid-profile", "请填写方案名称");
	}
	const name = nameInput.trim();
	if (name.length > REDACTION_MAX_PROFILE_NAME) {
		return fail("invalid-profile", `方案名称超过 ${REDACTION_MAX_PROFILE_NAME} 字符`);
	}
	if (input.description !== undefined && typeof input.description !== "string") {
		return fail("invalid-profile", "方案描述必须是字符串");
	}
	const description = stringValue(input.description).trim();
	if (description.length > REDACTION_MAX_PROFILE_DESCRIPTION) {
		return fail("invalid-profile", `方案描述超过 ${REDACTION_MAX_PROFILE_DESCRIPTION} 字符`);
	}
	const categoriesInput = input.categories === undefined ? [] : input.categories;
	if (!Array.isArray(categoriesInput)) return fail("invalid-category", "类别清单必须是数组");
	if (categoriesInput.length > REDACTION_CATEGORY_IDS.length) {
		return fail("too-many-categories", `最多支持 ${REDACTION_CATEGORY_IDS.length} 个内置类别`);
	}
	const categories = [];
	for (const raw of categoriesInput) {
		if (!isValidRedactionCategory(raw)) {
			return fail("invalid-category", `不支持的脱敏类别：${JSON.stringify(raw ?? "")}（可选：${REDACTION_CATEGORY_IDS.join(" / ")}）`);
		}
		if (!categories.includes(raw)) categories.push(raw);
	}
	const termsInput = input.customTerms === undefined ? [] : input.customTerms;
	if (!Array.isArray(termsInput)) return fail("invalid-custom-term", "自定义词清单必须是数组");
	if (termsInput.length > REDACTION_MAX_CUSTOM_TERMS) {
		return fail(
			"too-many-custom-terms",
			`自定义词最多 ${REDACTION_MAX_CUSTOM_TERMS} 条（当前 ${termsInput.length} 条）`,
		);
	}
	const customTerms = [];
	const seenTerms = new Set();
	for (let index = 0; index < termsInput.length; index += 1) {
		const raw = termsInput[index];
		if (typeof raw !== "string") {
			return fail("invalid-custom-term", `第 ${index + 1} 个自定义词必须是字符串`);
		}
		if (/[\u0000-\u001f\u007f]/.test(raw)) {
			return fail("invalid-custom-term", `第 ${index + 1} 个自定义词不能包含控制字符或换行`);
		}
		const term = raw.trim();
		const chars = Array.from(term);
		if (chars.length < REDACTION_MIN_CUSTOM_TERM_CHARS) {
			return fail(
				"invalid-custom-term",
				`第 ${index + 1} 个自定义词至少需要 ${REDACTION_MIN_CUSTOM_TERM_CHARS} 个字符（收到 ${JSON.stringify(term)}）`,
			);
		}
		if (chars.length > REDACTION_MAX_CUSTOM_TERM_CHARS) {
			return fail(
				"invalid-custom-term",
				`第 ${index + 1} 个自定义词超过 ${REDACTION_MAX_CUSTOM_TERM_CHARS} 字符`,
			);
		}
		const key = term.toLowerCase();
		if (seenTerms.has(key)) continue;
		seenTerms.add(key);
		customTerms.push(term);
	}
	if (categories.length === 0 && customTerms.length === 0) {
		return fail("empty-profile", "至少选择 1 个内置类别或填写 1 个自定义词");
	}
	return { ok: true, profile: { name, description, categories, customTerms } };
}

/* ── 检测与校验 ───────────────────────────────────────────────────── */

const ID_CARD_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];

const ID_CARD_CHECK = "10X98765432";

function isValidIdCard(value) {
	const text = String(value ?? "").trim();
	if (!/^\d{17}[\dXx]$/.test(text)) return false;
	let sum = 0;
	for (let index = 0; index < 17; index += 1) sum += Number(text[index]) * ID_CARD_WEIGHTS[index];
	return ID_CARD_CHECK[sum % 11] === text[17].toUpperCase();
}

function isValidBankCard(value) {
	const digits = String(value ?? "").replace(/[\s-]/g, "");
	if (!/^\d{16,19}$/.test(digits)) return false;
	let sum = 0;
	let double = false;
	for (let index = digits.length - 1; index >= 0; index -= 1) {
		let digit = Number(digits[index]);
		if (double) {
			digit *= 2;
			if (digit > 9) digit -= 9;
		}
		sum += digit;
		double = !double;
	}
	return sum % 10 === 0;
}

function pushRegexCandidates(candidates, text, regex, category, validate, trimTrailingPunct = false) {
	regex.lastIndex = 0;
	let match;
	while ((match = regex.exec(text)) !== null) {
		let matched = match[0];
		if (matched === "") {
			regex.lastIndex += 1;
			continue;
		}
		let start = match.index;
		let end = start + matched.length;
		if (trimTrailingPunct) {
			const trimmed = matched.replace(/[.,;:!?\])}]+$/g, "");
			if (trimmed !== matched) {
				matched = trimmed;
				end = start + matched.length;
			}
			if (matched === "") continue;
		}
		if (typeof validate === "function" && !validate(matched)) continue;
		const meta = REDACTION_CATEGORY_META[category];
		candidates.push({
			category,
			label: meta.label,
			token: meta.token,
			start,
			end,
			text: text.slice(start, end),
			priority: meta.priority,
		});
	}
}

/**
 * 找出文本中所有脱敏命中（确定性规则），合并重叠并最多保留 500 条。
 * 返回 `{ hits, truncated }`；每条命中 `{ index, category, label, token, start, end, text }`。
 */
function findRedactionHits(text, profile) {
	const source = typeof text === "string" ? text : "";
	const sourceProfile = isPlainObject(profile) ? profile : {};
	if (source === "") return { hits: [], truncated: false };
	const categories = Array.isArray(sourceProfile.categories)
		? sourceProfile.categories.filter((id) => isValidRedactionCategory(id))
		: [];
	const customTerms = Array.isArray(sourceProfile.customTerms)
		? sourceProfile.customTerms
				.filter((term) => typeof term === "string")
				.map((term) => term.trim())
				.filter((term) => term.length > 0)
		: [];

	const candidates = [];

	if (categories.includes("email")) {
		const re = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
		pushRegexCandidates(candidates, source, re, "email", null, true);
	}

	if (categories.includes("phone")) {
		const re = /(?<!\d)(?:\+?86[ -]?)?1[3-9]\d{9}(?!\d)/g;
		pushRegexCandidates(candidates, source, re, "phone", null);
	}

	if (categories.includes("id_card")) {
		const re = /(?<![0-9A-Za-z])\d{17}[\dXx](?![0-9A-Za-z])/g;
		pushRegexCandidates(candidates, source, re, "id_card", (value) => isValidIdCard(value));
	}

	if (categories.includes("bank_card")) {
		const re = /(?<!\d)\d(?:[ -]?\d){15,18}(?!\d)/g;
		pushRegexCandidates(candidates, source, re, "bank_card", (value) => isValidBankCard(value));
	}

	if (categories.includes("ip")) {
		const octet = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
		const re = new RegExp(`(?<![\\d.])${octet}(?:\\.${octet}){3}(?![\\d.])`, "g");
		pushRegexCandidates(candidates, source, re, "ip", null);
	}

	if (categories.includes("url")) {
		const re = /https?:\/\/[^\s<>"'`，。；：、！？（）【】《》]+/gi;
		pushRegexCandidates(candidates, source, re, "url", null, true);
	}

	if (customTerms.length > 0) {
		const meta = REDACTION_CUSTOM_CATEGORY;
		for (const term of customTerms) {
			const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			const re = new RegExp(escaped, "gi");
			let match;
			while ((match = re.exec(source)) !== null) {
				if (match[0] === "") {
					re.lastIndex += 1;
					continue;
				}
				const start = match.index;
				const end = start + match[0].length;
				candidates.push({
					category: "custom",
					label: meta.label,
					token: meta.token,
					start,
					end,
					text: source.slice(start, end),
					priority: meta.priority,
				});
			}
		}
	}

	candidates.sort((a, b) => {
		if (a.start !== b.start) return a.start - b.start;
		const lenDiff = b.end - b.start - (a.end - a.start);
		if (lenDiff !== 0) return lenDiff;
		if (a.priority !== b.priority) return a.priority - b.priority;
		return a.end - b.end;
	});

	const merged = [];
	let lastEnd = -1;
	for (const candidate of candidates) {
		if (candidate.start < lastEnd) continue;
		merged.push(candidate);
		lastEnd = candidate.end;
	}
	const truncated = merged.length > REDACTION_MAX_HITS_PER_FILE;
	const selected = merged.slice(0, REDACTION_MAX_HITS_PER_FILE).map((hit, index) => ({ index, ...hit }));
	return { hits: selected, truncated };
}

/**
 * 按命中顺序应用脱敏：`resolveAction(hit)` 返回 `"redact"` / `"keep"`；
 * 缺省时读取 `hit.action`，没有则默认脱敏。返回替换后文本与计数。
 */
function applyRedaction(text, hits, resolveAction) {
	const source = typeof text === "string" ? text : "";
	const list = Array.isArray(hits) ? hits : [];
	let output = "";
	let cursor = 0;
	let redactedCount = 0;
	let keptCount = 0;
	const ordered = list
		.filter((hit) => isPlainObject(hit))
		.slice()
		.sort((a, b) => a.start - b.start || a.end - b.end);
	for (const hit of ordered) {
		const start = Number.isInteger(hit.start) ? hit.start : -1;
		const end = Number.isInteger(hit.end) ? hit.end : -1;
		if (start < 0 || end <= start || end > source.length || start < cursor) continue;
		output += source.slice(cursor, start);
		let action = typeof resolveAction === "function" ? resolveAction(hit) : hit.action === "keep" ? "keep" : "redact";
		if (action !== "keep") action = "redact";
		if (action === "redact") {
			output += stringValue(hit.token, "[已脱敏]");
			redactedCount += 1;
		} else {
			output += source.slice(start, end);
			keptCount += 1;
		}
		cursor = end;
	}
	output += source.slice(cursor);
	return { text: output, redactedCount, keptCount };
}

/** 命中前后上下文片段（空白折叠、越界裁剪），用于界面展示。 */
function buildHitContext(text, hit, radius = 24) {
	const source = typeof text === "string" ? text : "";
	if (!isPlainObject(hit) || !Number.isInteger(hit.start) || !Number.isInteger(hit.end)) {
		return { before: "", match: "", after: "" };
	}
	const safeRadius = Number.isInteger(radius) && radius >= 0 ? radius : 24;
	const start = Math.max(0, hit.start);
	const end = Math.min(source.length, Math.max(start, hit.end));
	const before = normalizeWhitespace(source.slice(Math.max(0, start - safeRadius), start));
	const after = normalizeWhitespace(source.slice(end, Math.min(source.length, end + safeRadius)));
	const match = typeof hit.text === "string" ? hit.text : source.slice(start, end);
	return { before, match, after };
}

/* ── 文件名 ───────────────────────────────────────────────────────── */

function resolveNowValue(value) {
	if (typeof value === "function") return resolveNowValue(value());
	if (value instanceof Date) return value.getTime();
	if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
	return Date.now();
}

function pad2(value) {
	return String(value).padStart(2, "0");
}

function formatStamp(ms) {
	const date = new Date(ms);
	return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}-${pad2(date.getHours())}${pad2(date.getMinutes())}`;
}

function sanitizeStem(input, maxLength) {
	let stem = String(input)
		.replace(/[\\/:*?"<>|]/g, "")
		.replace(/[\u0000-\u001f\u007f]/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/^[.\s]+|[.\s]+$/g, "");
	const chars = Array.from(stem);
	if (chars.length > maxLength) stem = chars.slice(0, maxLength).join("").replace(/[.\s]+$/g, "");
	if (stem === "") stem = "文件";
	if (WIN_RESERVED_RE.test(stem)) stem = `_${stem}`;
	return stem;
}

function splitExtension(input) {
	const name = String(input ?? "").split(/[\\/]/).pop() ?? "";
	const dot = name.lastIndexOf(".");
	if (dot <= 0) return { stem: name, ext: ".txt" };
	const ext = name.slice(dot).toLowerCase();
	if (!SUPPORTED_REDACTION_EXTENSIONS.includes(ext)) return { stem: name.slice(0, dot), ext: ".txt" };
	return { stem: name.slice(0, dot), ext };
}

/**
 * 脱敏副本文件名：`脱敏-<原主名>-YYYYMMDD-HHmm.<ext>`；
 * 清理非法字符、Windows 保留名、空主名回落「文件」、重名追加 `（2）`、总长 ≤100。
 */
function buildRedactionFileName(options = {}) {
	const source = isPlainObject(options) ? options : {};
	const { stem: rawStem, ext } = splitExtension(source.originalName ?? "");
	const stem = sanitizeStem(rawStem, 40);
	const base = `脱敏-${stem}-${formatStamp(resolveNowValue(source.now))}`;
	const maxStem = Math.max(1, REDACTION_MAX_FILE_NAME_CHARS - ext.length);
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
	let candidate = `${sanitizeStem(base, maxStem)}${ext}`;
	let index = 2;
	while (isTaken(candidate) && index < 1000) {
		const suffix = `（${index}）`;
		const room = Math.max(1, maxStem - Array.from(suffix).length);
		candidate = `${sanitizeStem(base, room)}${suffix}${ext}`;
		index += 1;
	}
	if (isTaken(candidate)) {
		const suffix = `-${Date.now().toString(36)}`;
		const room = Math.max(1, maxStem - Array.from(suffix).length);
		candidate = `${sanitizeStem(`${base}${suffix}`, room)}${ext}`;
	}
	return candidate;
}

export {
	REDACTION_CATEGORIES,
	REDACTION_CATEGORY_IDS,
	REDACTION_CATEGORY_META,
	REDACTION_MAX_CUSTOM_TERMS,
	REDACTION_MAX_CUSTOM_TERM_CHARS,
	REDACTION_MAX_FILE_BYTES,
	REDACTION_MAX_FILE_NAME_CHARS,
	REDACTION_MAX_FILES,
	REDACTION_MAX_HITS_PER_FILE,
	REDACTION_MAX_PROFILE_DESCRIPTION,
	REDACTION_MAX_PROFILE_NAME,
	REDACTION_MAX_TEXT_CHARS,
	REDACTION_MIN_CUSTOM_TERM_CHARS,
	REDACTION_MIN_FILES,
	REDACTION_REASONS,
	SUPPORTED_REDACTION_EXTENSIONS,
	applyRedaction,
	buildHitContext,
	buildRedactionFileName,
	findRedactionHits,
	isValidRedactionCategory,
	normalizeRedactionProfile,
};
