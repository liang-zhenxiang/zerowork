/**
 * 文档审阅规则台的纯逻辑层（#782）：规则包校验、提示词、发现解析与引文核验、
 * Markdown 审阅报告渲染与报告文件名。
 *
 * 本模块**只做题面计算**：不 import Electron、不读工作区、不调模型。规则包存储与
 * 作业执行在 `review-rulesets.js` / `review-runner.js`。
 *
 * ## 为什么是「规则包 + 引文核验」
 *
 * 模型自由回复审阅意见时，最容易出现的是「听着有道理但原文没这句」。这里让规则包
 * 声明规则 id / 标题 / 严重级别 / 审阅口径，模型只能按规则返回 `findings`，每条带
 * `quote` 原文引文；应用把引文空白压缩后与原文做字面子串核验——命中才是「已核对」，
 * 缺引文或没命中都标「待核对」并保留原因，**不假装核对过**。严重级别取规则定义，
 * 不让模型自行升降级。
 *
 * ## 报告只列已采纳发现
 *
 * 用户在界面逐条「采纳 / 忽略」；导出报告（Markdown）只输出已采纳的发现正文，
 * 被忽略的只在计数中出现——既不丢失审阅痕迹，也不把被否定的意见写进交付物。
 */
import { errorMessage, normalizeWhitespace } from "./extract-core.js";

const REVIEW_SEVERITIES = Object.freeze(["high", "medium", "low"]);

const REVIEW_SEVERITY_LABELS = Object.freeze({
	high: "高",
	medium: "中",
	low: "低",
});

const REVIEW_MAX_FILES = 20;

const REVIEW_MAX_FILE_BYTES = 20 * 1024 * 1024;

const REVIEW_MIN_FILES = 1;

const REVIEW_MAX_RULES = 30;

const REVIEW_MIN_RULES = 1;

const REVIEW_MAX_RULE_ID_LENGTH = 24;

const REVIEW_MAX_RULE_TITLE = 60;

const REVIEW_MAX_RULE_INSTRUCTION = 500;

const REVIEW_MAX_RULESET_NAME = 60;

const REVIEW_MAX_RULESET_DESCRIPTION = 200;

const REVIEW_MAX_INSTRUCTION = 2000;

const REVIEW_MAX_FINDINGS = 50;

const REVIEW_MAX_QUOTE_CHARS = 500;

const REVIEW_MAX_COMMENT_CHARS = 500;

const REVIEW_MAX_SUGGESTION_CHARS = 1000;

const REVIEW_MAX_PROMPT_TEXT_CHARS = 24_000;

const REVIEW_MAX_FILE_NAME_CHARS = 100;

const REVIEW_RULE_ID_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const REVIEW_REASONS = Object.freeze([
	"invalid-ruleset",
	"invalid-rule",
	"duplicate-rule",
	"too-few-rules",
	"too-many-rules",
	"invalid-output",
	"invalid-export",
]);

const STATUS_LABELS = Object.freeze({
	queued: "排队中",
	running: "审阅中",
	done: "完成",
	failed: "失败",
	cancelled: "已取消",
});

function isPlainObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(reason, message) {
	return { ok: false, reason, message };
}

function stringValue(value, fallback = "") {
	return typeof value === "string" ? value : fallback;
}

function isValidReviewRuleId(id) {
	if (typeof id !== "string" || id.length === 0 || id.length > REVIEW_MAX_RULE_ID_LENGTH) return false;
	return REVIEW_RULE_ID_RE.test(id);
}

/** 规则显示标题：空标题回落 id。 */
function ruleLabel(rule) {
	if (!isPlainObject(rule)) return "";
	const title = stringValue(rule.title).trim();
	return title !== "" ? title : stringValue(rule.id);
}

function truncateText(value, max) {
	const text = String(value ?? "");
	const chars = Array.from(text);
	if (chars.length <= max) return { text, truncated: false };
	return { text: chars.slice(0, max).join(""), truncated: true };
}

function normalizeReviewRule(input, index) {
	if (!isPlainObject(input)) {
		return fail("invalid-rule", `第 ${index + 1} 条规则必须是对象`);
	}
	const id = stringValue(input.id).trim();
	if (!isValidReviewRuleId(id)) {
		return fail(
			"invalid-rule",
			`第 ${index + 1} 条规则的 id 不合法（收到 ${JSON.stringify(input.id ?? "")}）：只能由英文字母、数字与下划线组成，不能以数字开头，最长 ${REVIEW_MAX_RULE_ID_LENGTH} 字符`,
		);
	}
	if (input.title !== undefined && typeof input.title !== "string") {
		return fail("invalid-rule", `规则「${id}」的标题必须是字符串`);
	}
	const title = stringValue(input.title).trim();
	if (title.length > REVIEW_MAX_RULE_TITLE) {
		return fail("invalid-rule", `规则「${id}」的标题超过 ${REVIEW_MAX_RULE_TITLE} 字符`);
	}
	if (input.severity !== undefined && typeof input.severity !== "string") {
		return fail("invalid-rule", `规则「${id}」的严重级别必须是字符串`);
	}
	const severity = stringValue(input.severity).trim() || "medium";
	if (!REVIEW_SEVERITIES.includes(severity)) {
		return fail(
			"invalid-rule",
			`规则「${id}」的严重级别不支持：${JSON.stringify(severity)}（可选：${REVIEW_SEVERITIES.join(" / ")}）`,
		);
	}
	if (input.instruction !== undefined && typeof input.instruction !== "string") {
		return fail("invalid-rule", `规则「${id}」的审阅口径必须是字符串`);
	}
	const instruction = stringValue(input.instruction).trim();
	if (instruction === "") {
		return fail("invalid-rule", `第 ${index + 1} 条规则「${id}」需要填写审阅口径`);
	}
	if (instruction.length > REVIEW_MAX_RULE_INSTRUCTION) {
		return fail("invalid-rule", `规则「${id}」的审阅口径超过 ${REVIEW_MAX_RULE_INSTRUCTION} 字符`);
	}
	return { ok: true, rule: { id, title, severity, instruction } };
}

/** 规整审阅规则包（名称 / 描述 / 补充说明 / 1–30 条规则）。 */
function normalizeReviewRuleset(input) {
	if (!isPlainObject(input)) {
		return fail("invalid-ruleset", "审阅规则包必须是对象");
	}
	const nameInput = input.name;
	if (typeof nameInput !== "string" || nameInput.trim() === "") {
		return fail("invalid-ruleset", "请填写规则包名称");
	}
	const name = nameInput.trim();
	if (name.length > REVIEW_MAX_RULESET_NAME) {
		return fail("invalid-ruleset", `规则包名称超过 ${REVIEW_MAX_RULESET_NAME} 字符`);
	}
	if (input.description !== undefined && typeof input.description !== "string") {
		return fail("invalid-ruleset", "规则包描述必须是字符串");
	}
	const description = stringValue(input.description).trim();
	if (description.length > REVIEW_MAX_RULESET_DESCRIPTION) {
		return fail("invalid-ruleset", `规则包描述超过 ${REVIEW_MAX_RULESET_DESCRIPTION} 字符`);
	}
	if (input.instruction !== undefined && typeof input.instruction !== "string") {
		return fail("invalid-ruleset", "补充说明必须是字符串");
	}
	const instruction = stringValue(input.instruction).trim();
	if (instruction.length > REVIEW_MAX_INSTRUCTION) {
		return fail("invalid-ruleset", `补充说明超过 ${REVIEW_MAX_INSTRUCTION} 字符`);
	}
	const rulesInput = input.rules;
	if (!Array.isArray(rulesInput)) {
		return fail("invalid-rule", "规则清单必须是数组");
	}
	if (rulesInput.length < REVIEW_MIN_RULES) {
		return fail("too-few-rules", `至少需要 ${REVIEW_MIN_RULES} 条审阅规则`);
	}
	if (rulesInput.length > REVIEW_MAX_RULES) {
		return fail("too-many-rules", `审阅规则最多 ${REVIEW_MAX_RULES} 条（当前 ${rulesInput.length} 条）`);
	}
	const rules = [];
	const seen = new Set();
	for (let index = 0; index < rulesInput.length; index += 1) {
		const normalized = normalizeReviewRule(rulesInput[index], index);
		if (!normalized.ok) {
			return { ...normalized, ruleIndex: index };
		}
		if (seen.has(normalized.rule.id)) {
			return {
				ok: false,
				reason: "duplicate-rule",
				message: `规则 id「${normalized.rule.id}」重复声明（第 ${index + 1} 条）`,
				ruleIndex: index,
			};
		}
		seen.add(normalized.rule.id);
		rules.push(normalized.rule);
	}
	return { ok: true, ruleset: { name, description, instruction, rules } };
}

/**
 * 组装单份文档的审阅提示词。
 *
 * 规则以 id / 标题 / 严重级别 / 口径列出；输出限定为 `{ "findings": [...] }`，
 * 要求引文逐字摘自原文、没有发现就返回空数组。
 */
function buildReviewPrompt(options = {}) {
	const source = isPlainObject(options) ? options : {};
	const ruleset = source.ruleset;
	if (!isPlainObject(ruleset) || !Array.isArray(ruleset.rules) || ruleset.rules.length === 0) {
		return fail("invalid-ruleset", "审阅规则包缺少规则定义");
	}
	const text = typeof source.text === "string" ? source.text : "";
	if (text.trim() === "") {
		return fail("invalid-output", "文档没有可供审阅的文本内容");
	}
	const maxChars =
		Number.isInteger(source.maxChars) && source.maxChars > 0 ? source.maxChars : REVIEW_MAX_PROMPT_TEXT_CHARS;
	const truncated = source.truncated === true || text.length > maxChars;
	const provided = text.length > maxChars ? text.slice(0, maxChars) : text;
	const docName = typeof source.docName === "string" && source.docName.trim() !== "" ? source.docName.trim() : "未命名文档";
	const ext = typeof source.ext === "string" && source.ext !== "" ? source.ext : "未知";
	const lines = [
		"你正在按一组审阅规则检查工作区的一份文档。只依据下面给出的文档内容作答，不要猜测或补写文档里没有的信息。",
		"",
		"## 审阅说明",
		typeof ruleset.instruction === "string" && ruleset.instruction.trim() !== "" ? ruleset.instruction.trim() : "（无额外说明）",
		"",
		"## 审阅规则",
	];
	for (const rule of ruleset.rules) {
		if (!isPlainObject(rule) || typeof rule.id !== "string") continue;
		const severity = REVIEW_SEVERITIES.includes(rule.severity) ? rule.severity : "medium";
		const title = ruleLabel(rule);
		lines.push(`- ${rule.id}（${title}）[严重级别：${REVIEW_SEVERITY_LABELS[severity] || "中"}]：${stringValue(rule.instruction).trim()}`);
	}
	lines.push(
		"",
		"## 输出要求",
		"只输出一个 JSON 对象，不要输出解释或 Markdown 代码围栏。对象的形状：",
		'{ "findings": [ { "rule_id": "<规则 id>", "quote": "<原文逐字引文，不超过 120 字>", "comment": "<问题说明>", "suggestion": "<建议改法>" } ] }',
		"",
		"规则：",
		"- 只报告确实存在的问题；完全没有问题时输出 {\"findings\": []}，不要为了凑数编造发现。",
		"- rule_id 必须是上面列出的规则 id；每条发现只对应一条规则。",
		"- quote 必须逐字摘自文档原文，用于本地核对；找不到原文依据时不要输出该条发现。",
		"- comment 说明问题；suggestion 给出可执行的修改建议（不直接修改文档）。",
		"- 同一规则下的同一处问题只报告一次。",
		"",
		"## 文档信息",
		`- 名称：${docName}`,
		`- 格式：${ext}`,
	);
	if (Number.isInteger(source.totalPages) && source.totalPages > 0) {
		lines.push(`- 页数：共 ${source.totalPages} 页`);
	}
	if (truncated) {
		lines.push(`- 注意：原文过长，仅提供前 ${provided.length} 字；未提供的部分不得凭猜测补写。`);
	}
	lines.push("", "## 文档原文");
	if (truncated) lines.push(`（以下仅为原文的前 ${provided.length} 字，原文过长已截断）`);
	lines.push(provided);
	if (truncated) lines.push(`（以上仅为原文的前 ${provided.length} 字，原文过长已截断）`);
	return { ok: true, prompt: lines.join("\n") };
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
 * 解析并规整模型对一份文档的审阅输出。
 *
 * 返回 `{ ok:true, findings, counts }` 或 `{ ok:false, reason, message }`。
 * 每条发现：`{ ruleId, ruleTitle, severity, quote, comment, suggestion, status, message? }`；
 * `status` 为 `verified`（引文在原文命中）或 `unverified`（缺引文 / 未命中）。
 */
function parseReviewOutput(raw, options = {}) {
	if (typeof raw !== "string" || raw.trim() === "") {
		return fail("invalid-output", "模型没有返回任何内容");
	}
	const source = isPlainObject(options) ? options : {};
	const ruleset = source.ruleset;
	if (!isPlainObject(ruleset) || !Array.isArray(ruleset.rules) || ruleset.rules.length === 0) {
		return fail("invalid-ruleset", "审阅规则包缺少规则定义");
	}
	const parsed = parseJsonObject(raw);
	if (!parsed.ok) return parsed;
	const object = parsed.value;
	if (!Array.isArray(object.findings)) {
		return fail("invalid-output", '模型输出缺少 findings 数组（应以 {"findings": [...]} 返回）');
	}
	const rulesById = new Map();
	for (const rule of ruleset.rules) {
		if (!isPlainObject(rule) || typeof rule.id !== "string" || rule.id === "") continue;
		if (!rulesById.has(rule.id)) rulesById.set(rule.id, rule);
	}
	const sourceNormalized = normalizeWhitespace(typeof source.sourceText === "string" ? source.sourceText : "");
	const findings = [];
	const seen = new Set();
	for (const item of object.findings) {
		if (!isPlainObject(item)) continue;
		const rawRuleId =
			typeof item.rule_id === "string"
				? item.rule_id
				: typeof item.ruleId === "string"
					? item.ruleId
					: "";
		const ruleId = rawRuleId.trim();
		const rule = rulesById.get(ruleId);
		if (rule === undefined) continue;

		const quoteRaw = typeof item.quote === "string" ? item.quote.replace(/\r\n?/g, "\n").trim() : "";
		const quoteSlice = truncateText(quoteRaw, REVIEW_MAX_QUOTE_CHARS);
		const quote = quoteSlice.text;
		const commentSlice = truncateText(typeof item.comment === "string" ? item.comment.trim() : "", REVIEW_MAX_COMMENT_CHARS);
		const suggestionSlice = truncateText(
			typeof item.suggestion === "string" ? item.suggestion.trim() : "",
			REVIEW_MAX_SUGGESTION_CHARS,
		);
		const notes = [];
		if (quoteSlice.truncated) notes.push(`引文超过 ${REVIEW_MAX_QUOTE_CHARS} 字符，已截断后核对`);
		if (commentSlice.truncated) notes.push(`问题说明超过 ${REVIEW_MAX_COMMENT_CHARS} 字符，已截断`);
		if (suggestionSlice.truncated) notes.push(`建议改法超过 ${REVIEW_MAX_SUGGESTION_CHARS} 字符，已截断`);

		const dedupeKey = `${ruleId}\u0000${normalizeWhitespace(quote) || normalizeWhitespace(commentSlice.text) || normalizeWhitespace(suggestionSlice.text)}`;
		if (seen.has(dedupeKey)) continue;
		seen.add(dedupeKey);

		let status;
		const messages = [];
		if (quote === "") {
			status = "unverified";
			messages.push("缺少原文引文，未能核对");
		} else if (!sourceNormalized.includes(normalizeWhitespace(quote))) {
			status = "unverified";
			messages.push("引文未在原文中找到");
		} else {
			status = "verified";
		}
		messages.push(...notes);

		const severity = REVIEW_SEVERITIES.includes(rule.severity) ? rule.severity : "medium";
		const finding = {
			ruleId,
			ruleTitle: ruleLabel(rule),
			severity,
			quote,
			comment: commentSlice.text,
			suggestion: suggestionSlice.text,
			status,
		};
		if (messages.length > 0) finding.message = messages.join("；");
		findings.push(finding);
		if (findings.length >= REVIEW_MAX_FINDINGS) break;
	}
	const counts = {
		total: findings.length,
		verified: findings.filter((item) => item.status === "verified").length,
		unverified: findings.filter((item) => item.status === "unverified").length,
	};
	return { ok: true, findings, counts };
}

/* ── 报告渲染与文件名 ────────────────────────────────────────────── */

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

function quoteBlock(quote) {
	const text = stringValue(quote).replace(/\r\n?/g, "\n").trim();
	if (text === "") return "> （无原文引文）";
	return text
		.split("\n")
		.map((line) => `> ${line}`)
		.join("\n");
}

/**
 * 渲染 Markdown 审阅报告。
 *
 * `files` 可为公开文件视图形状：`{ name, relPath, status, error?, findings? }`；
 * 只输出 `included !== false` 的已采纳发现正文；被忽略的发现只计入数量。
 */
function renderReviewReport(options = {}) {
	const source = isPlainObject(options) ? options : {};
	const ruleset = isPlainObject(source.ruleset) ? source.ruleset : {};
	const files = Array.isArray(source.files) ? source.files.filter((file) => isPlainObject(file)) : [];
	const rulesetName = stringValue(ruleset.name).trim() || "未命名规则包";
	const now = resolveNowValue(source.now);

	let acceptedTotal = 0;
	let acceptedVerified = 0;
	let acceptedUnverified = 0;
	let ignoredTotal = 0;
	const fileCounts = { done: 0, failed: 0, cancelled: 0, other: 0 };
	for (const file of files) {
		const status = stringValue(file.status);
		if (status === "done") fileCounts.done += 1;
		else if (status === "failed") fileCounts.failed += 1;
		else if (status === "cancelled") fileCounts.cancelled += 1;
		else fileCounts.other += 1;
		const list = Array.isArray(file.findings) ? file.findings.filter((item) => isPlainObject(item)) : [];
		for (const finding of list) {
			if (finding.included === false) {
				ignoredTotal += 1;
				continue;
			}
			acceptedTotal += 1;
			if (finding.status === "verified") acceptedVerified += 1;
			else acceptedUnverified += 1;
		}
	}

	const lines = [
		`# 审阅报告 · ${rulesetName}`,
		"",
		`- 规则包：${rulesetName}`,
		`- 生成时间：${formatReadableTime(now)}`,
	];
	if (typeof ruleset.description === "string" && ruleset.description.trim() !== "") {
		lines.push(`- 规则包说明：${ruleset.description.trim()}`);
	}
	lines.push(
		`- 文档：共 ${files.length} 份（完成 ${fileCounts.done} · 失败 ${fileCounts.failed} · 已取消 ${fileCounts.cancelled}${fileCounts.other > 0 ? ` · 其它 ${fileCounts.other}` : ""}）`,
		`- 发现：已采纳 ${acceptedTotal} 条（已核对 ${acceptedVerified} · 待核对 ${acceptedUnverified}） · 已忽略 ${ignoredTotal} 条`,
	);

	for (let index = 0; index < files.length; index += 1) {
		const file = files[index];
		const name = stringValue(file.name) || stringValue(file.relPath) || `文档 ${index + 1}`;
		const status = stringValue(file.status) || "queued";
		const allFindings = Array.isArray(file.findings) ? file.findings.filter((item) => isPlainObject(item)) : [];
		const accepted = allFindings.filter((item) => item.included !== false);
		const ignored = allFindings.length - accepted.length;
		lines.push("", `## ${index + 1}. ${name}`, "", `- 状态：${STATUS_LABELS[status] || status}`);
		if (status === "failed") {
			const error = stringValue(file.error).trim();
			lines.push(`- 审阅失败：${error === "" ? "未提供原因" : error}`);
			continue;
		}
		if (status !== "done") {
			lines.push(`- ${status === "cancelled" ? "已取消，未完成审阅" : "尚未完成审阅"}`);
			continue;
		}
		if (accepted.length === 0) {
			lines.push(
				`- 未发现需要纳入报告的问题${ignored > 0 ? `（已忽略 ${ignored} 条）` : ""}`,
			);
			continue;
		}
		lines.push(`- 已采纳 ${accepted.length} 条 · 已忽略 ${ignored} 条`);
		for (const finding of accepted) {
			const severity = REVIEW_SEVERITIES.includes(finding.severity) ? finding.severity : "medium";
			const ruleId = stringValue(finding.ruleId) || "unknown_rule";
			const ruleTitle = stringValue(finding.ruleTitle).trim() || ruleId;
			const verified = finding.status === "verified";
			const message = stringValue(finding.message).trim();
			const comment = stringValue(finding.comment).trim();
			const suggestion = stringValue(finding.suggestion).trim();
			lines.push(
				"",
				`### [${REVIEW_SEVERITY_LABELS[severity] || "中"}] ${ruleTitle}（${ruleId}）`,
				"",
				`- 引文核对：${verified ? "已核对" : "待核对"}${message === "" ? "" : `（${message}）`}`,
				"",
				quoteBlock(finding.quote),
				"",
				`**问题**：${comment === "" ? "（未填写）" : comment}`,
				"",
				`**建议**：${suggestion === "" ? "（未填写）" : suggestion}`,
			);
		}
	}
	return `${lines.join("\n")}\n`;
}

const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function sanitizeStem(input, maxLength) {
	let stem = String(input)
		.replace(/[\\/:*?"<>|]/g, "")
		.replace(/[\u0000-\u001f\u007f]/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/^[.\s]+|[.\s]+$/g, "");
	const chars = Array.from(stem);
	if (chars.length > maxLength) stem = chars.slice(0, maxLength).join("").replace(/[.\s]+$/g, "");
	if (stem === "") stem = "审阅结果";
	if (WIN_RESERVED_RE.test(stem)) stem = `_${stem}`;
	return stem;
}

/**
 * 报告文件名：`审阅报告-<规则包名>-YYYYMMDD-HHmm.md`；
 * 清理非法字符、空名回落、重名大小写不敏感追加 `（2）`，总长 ≤ 100。
 */
function buildReviewReportFileName(options = {}) {
	const source = isPlainObject(options) ? options : {};
	const rawName = typeof source.rulesetName === "string" ? source.rulesetName.trim() : "";
	const name = sanitizeStem(rawName, 40);
	const base = `审阅报告-${name}-${formatStamp(resolveNowValue(source.now))}`;
	const ext = ".md";
	const maxStem = Math.max(1, REVIEW_MAX_FILE_NAME_CHARS - ext.length);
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
	let stem = sanitizeStem(base, maxStem);
	let candidate = `${stem}${ext}`;
	let index = 2;
	while (isTaken(candidate) && index < 1000) {
		const suffix = `（${index}）`;
		const room = Math.max(1, maxStem - Array.from(suffix).length);
		stem = sanitizeStem(base, room);
		candidate = `${stem}${suffix}${ext}`;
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
	REVIEW_MAX_COMMENT_CHARS,
	REVIEW_MAX_FILE_BYTES,
	REVIEW_MAX_FILE_NAME_CHARS,
	REVIEW_MAX_FILES,
	REVIEW_MAX_FINDINGS,
	REVIEW_MAX_INSTRUCTION,
	REVIEW_MAX_PROMPT_TEXT_CHARS,
	REVIEW_MAX_QUOTE_CHARS,
	REVIEW_MAX_RULE_ID_LENGTH,
	REVIEW_MAX_RULE_INSTRUCTION,
	REVIEW_MAX_RULE_TITLE,
	REVIEW_MAX_RULES,
	REVIEW_MAX_RULESET_DESCRIPTION,
	REVIEW_MAX_RULESET_NAME,
	REVIEW_MAX_SUGGESTION_CHARS,
	REVIEW_MIN_FILES,
	REVIEW_MIN_RULES,
	REVIEW_REASONS,
	REVIEW_RULE_ID_RE,
	REVIEW_SEVERITIES,
	REVIEW_SEVERITY_LABELS,
	buildReviewPrompt,
	buildReviewReportFileName,
	errorMessage,
	isValidReviewRuleId,
	normalizeReviewRuleset,
	parseReviewOutput,
	renderReviewReport,
	ruleLabel,
};
