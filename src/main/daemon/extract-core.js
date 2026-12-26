/**
 * 资料抽取台的纯逻辑层（#770）：字段方案、提示词、结果规范化与引文核验、
 * CSV/XLSX 渲染与导出文件名。
 *
 * 本模块**只做题面计算**：不 import Electron、不读工作区、不调模型。存储与
 * 作业执行在 `extract-schemas.js` / `extract-runner.js`。
 *
 * ## 三种状态，一眼看清哪些值可信
 *
 * 模型给出的每个字段会被规整成 `{ value, status, evidence, message? }`：
 *  - `ok`：类型有效且引文在原文中逐字命中（空白压缩后子串匹配）；
 *  - `unverified`：值看起来有效，但缺少引文或引文在原文中找不到 —— 保留值，
 *    但**不假装核对过**；
 *  - `invalid`：值无法按字段类型解析，或文本超过上限被截断；
 *  - `missing`：模型没给值（或显式 null / 空串）。
 * 优先级 missing > invalid > unverified > ok；用户在表格改过的格子由 daemon
 * 记为 `edited`。
 *
 * ## 为什么 XLSX 全部按 inlineStr 写
 *
 * Excel 会把 `00123`、`2026-01-15` 自动转成数字/日期格式，导出的合同编号或日期
 * 可能被改写显示。表格导出是给人看与再处理的，宁可保持文本原样。
 */

import JSZip from "jszip";

const EXTRACT_FIELD_TYPES = Object.freeze(["text", "number", "date", "boolean"]);

const EXTRACT_MIN_FIELDS = 1;

const EXTRACT_MAX_FIELDS = 30;

const EXTRACT_MAX_FILES = 30;

const EXTRACT_MAX_FILE_BYTES = 20 * 1024 * 1024;

const EXTRACT_MAX_KEY_LENGTH = 24;

const EXTRACT_MAX_LABEL = 40;

const EXTRACT_MAX_FIELD_DESCRIPTION = 120;

const EXTRACT_MAX_SCHEMA_NAME = 60;

const EXTRACT_MAX_SCHEMA_DESCRIPTION = 200;

const EXTRACT_MAX_INSTRUCTION = 2000;

const EXTRACT_MAX_VALUE_CHARS = 2000;

const EXTRACT_MAX_EVIDENCE_CHARS = 500;

const EXTRACT_MAX_PROMPT_TEXT_CHARS = 24_000;

const EXTRACT_MAX_FILE_NAME_CHARS = 100;

const EXTRACT_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const EXTRACT_REASONS = Object.freeze([
	"invalid-schema",
	"invalid-field",
	"duplicate-field",
	"too-few-fields",
	"too-many-fields",
	"invalid-output",
	"invalid-export",
]);

function isPlainObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(reason, message) {
	return { ok: false, reason, message };
}

function errorMessage(error) {
	return error instanceof Error ? error.message : String(error);
}

function normalizeWhitespace(text) {
	return String(text ?? "")
		.replace(/\s+/g, " ")
		.trim();
}

/** 字段显示标签：空标签回落 key。 */
function fieldLabel(field) {
	if (!isPlainObject(field)) return "";
	const label = typeof field.label === "string" ? field.label.trim() : "";
	return label !== "" ? label : typeof field.key === "string" ? field.key : "";
}

function isValidFieldKey(key) {
	if (typeof key !== "string" || key.length === 0 || key.length > EXTRACT_MAX_KEY_LENGTH) return false;
	return EXTRACT_KEY_RE.test(key);
}

function normalizeExtractField(input, index) {
	if (!isPlainObject(input)) {
		return fail("invalid-field", `第 ${index + 1} 个字段必须是对象`);
	}
	const key = typeof input.key === "string" ? input.key.trim() : "";
	if (!isValidFieldKey(key)) {
		return fail(
			"invalid-field",
			`第 ${index + 1} 个字段的 key 不合法（收到 ${JSON.stringify(input.key ?? "")}）：只能由英文字母、数字与下划线组成，不能以数字开头，最长 ${EXTRACT_MAX_KEY_LENGTH} 字符`,
		);
	}
	const labelInput = input.label;
	if (labelInput !== undefined && typeof labelInput !== "string") {
		return fail("invalid-field", `字段「${key}」的 label 必须是字符串`);
	}
	const label = typeof labelInput === "string" ? labelInput.trim() : "";
	if (label.length > EXTRACT_MAX_LABEL) {
		return fail("invalid-field", `字段「${key}」的 label 超过 ${EXTRACT_MAX_LABEL} 字符`);
	}
	const typeInput = input.type;
	if (typeInput !== undefined && typeof typeInput !== "string") {
		return fail("invalid-field", `字段「${key}」的 type 必须是字符串`);
	}
	const type = typeof typeInput === "string" && typeInput.trim() !== "" ? typeInput.trim() : "text";
	if (!EXTRACT_FIELD_TYPES.includes(type)) {
		return fail(
			"invalid-field",
			`字段「${key}」的类型不支持：${JSON.stringify(type)}（可选：${EXTRACT_FIELD_TYPES.join(" / ")}）`,
		);
	}
	const descriptionInput = input.description;
	if (descriptionInput !== undefined && typeof descriptionInput !== "string") {
		return fail("invalid-field", `字段「${key}」的 description 必须是字符串`);
	}
	const description = typeof descriptionInput === "string" ? descriptionInput.trim() : "";
	if (description.length > EXTRACT_MAX_FIELD_DESCRIPTION) {
		return fail("invalid-field", `字段「${key}」的 description 超过 ${EXTRACT_MAX_FIELD_DESCRIPTION} 字符`);
	}
	const requiredInput = input.required;
	if (requiredInput !== undefined && typeof requiredInput !== "boolean") {
		return fail("invalid-field", `字段「${key}」的 required 必须是布尔值`);
	}
	return {
		ok: true,
		field: {
			key,
			label,
			type,
			description,
			required: requiredInput === undefined ? true : requiredInput,
		},
	};
}

/** 规整抽取方案（名称 / 描述 / 补充说明 / 字段定义）。 */
function normalizeExtractSchema(input) {
	if (!isPlainObject(input)) {
		return fail("invalid-schema", "抽取方案必须是对象");
	}
	const nameInput = input.name;
	if (typeof nameInput !== "string" || nameInput.trim() === "") {
		return fail("invalid-schema", "请填写方案名称");
	}
	const name = nameInput.trim();
	if (name.length > EXTRACT_MAX_SCHEMA_NAME) {
		return fail("invalid-schema", `方案名称超过 ${EXTRACT_MAX_SCHEMA_NAME} 字符`);
	}
	const descriptionInput = input.description;
	if (descriptionInput !== undefined && typeof descriptionInput !== "string") {
		return fail("invalid-schema", "方案描述必须是字符串");
	}
	const description = typeof descriptionInput === "string" ? descriptionInput.trim() : "";
	if (description.length > EXTRACT_MAX_SCHEMA_DESCRIPTION) {
		return fail("invalid-schema", `方案描述超过 ${EXTRACT_MAX_SCHEMA_DESCRIPTION} 字符`);
	}
	const instructionInput = input.instruction;
	if (instructionInput !== undefined && typeof instructionInput !== "string") {
		return fail("invalid-schema", "补充说明必须是字符串");
	}
	const instruction = typeof instructionInput === "string" ? instructionInput.trim() : "";
	if (instruction.length > EXTRACT_MAX_INSTRUCTION) {
		return fail("invalid-schema", `补充说明超过 ${EXTRACT_MAX_INSTRUCTION} 字符`);
	}
	const fieldsInput = input.fields;
	if (!Array.isArray(fieldsInput)) {
		return fail("invalid-field", "字段定义必须是数组");
	}
	if (fieldsInput.length < EXTRACT_MIN_FIELDS) {
		return fail("too-few-fields", `至少需要 ${EXTRACT_MIN_FIELDS} 个抽取字段`);
	}
	if (fieldsInput.length > EXTRACT_MAX_FIELDS) {
		return fail("too-many-fields", `抽取字段最多 ${EXTRACT_MAX_FIELDS} 个（当前 ${fieldsInput.length} 个）`);
	}
	const fields = [];
	const seen = new Set();
	for (const [index, item] of fieldsInput.entries()) {
		const normalized = normalizeExtractField(item, index);
		if (!normalized.ok) return normalized;
		if (seen.has(normalized.field.key)) {
			return fail("duplicate-field", `字段 key「${normalized.field.key}」重复声明`);
		}
		seen.add(normalized.field.key);
		fields.push(normalized.field);
	}
	return { ok: true, schema: { name, description, instruction, fields } };
}

const TYPE_HINTS = Object.freeze({
	text: "简洁准确的值（原文关键片段或概括）",
	number: "纯数字，不带货币符号、千分位或单位",
	date: "日期，格式 YYYY-MM-DD",
	boolean: "是 / 否",
});

/**
 * 组装单份文档的抽取提示词。
 *
 * 截断时在原文前后明确标注；原文为空返回 `{ ok:false, reason:"invalid-output" }`。
 */
function buildExtractPrompt(options = {}) {
	const source = isPlainObject(options) ? options : {};
	const schema = source.schema;
	if (!isPlainObject(schema) || !Array.isArray(schema.fields) || schema.fields.length === 0) {
		return fail("invalid-schema", "抽取方案缺少字段定义");
	}
	const text = typeof source.text === "string" ? source.text : "";
	if (text.trim() === "") {
		return fail("invalid-output", "文档没有可抽取的文本内容");
	}
	const maxChars =
		Number.isInteger(source.maxChars) && source.maxChars > 0 ? source.maxChars : EXTRACT_MAX_PROMPT_TEXT_CHARS;
	const truncated = source.truncated === true || text.length > maxChars;
	const provided = text.length > maxChars ? text.slice(0, maxChars) : text;
	const docName = typeof source.docName === "string" && source.docName.trim() !== "" ? source.docName.trim() : "未命名文档";
	const ext = typeof source.ext === "string" && source.ext !== "" ? source.ext : "未知";
	const lines = [
		"你正在从工作区的一份文档中抽取结构化信息。只依据下面给出的文档内容作答，不要猜测或补写文档里没有的信息。",
		"",
		"## 抽取说明",
		typeof schema.instruction === "string" && schema.instruction.trim() !== "" ? schema.instruction.trim() : "（无额外说明）",
		"",
		"## 字段定义",
	];
	for (const field of schema.fields) {
		if (!isPlainObject(field) || typeof field.key !== "string") continue;
		const label = fieldLabel(field);
		const type = typeof field.type === "string" ? field.type : "text";
		const description = typeof field.description === "string" && field.description.trim() !== "" ? `：${field.description.trim()}` : "";
		const required = field.required === false ? "可选" : "必填";
		lines.push(`- ${field.key}（${label}）[${type}，${required}]${description}`);
	}
	lines.push(
		"",
		"## 输出要求",
		"只输出一个 JSON 对象，不要输出解释或 Markdown 代码围栏。对象的键必须是上面列出的字段 key；每个键的值是一个对象：",
		'{ "value": <抽取值>, "evidence": "<原文中逐字引用的一段，不超过 120 字；找不到则留空>" }',
		"",
		"规则：",
		"- 每个字段都必须出现；文档里没有相关信息时 value 为 null 且 evidence 为空字符串，不要编造。",
		"- 值类型：text 为简洁准确的值；number 为纯数字；date 为 YYYY-MM-DD；boolean 为「是」或「否」。",
		"- evidence 必须逐字摘自文档原文，用于核对；找不到原文依据时不要填值。",
		"- 只输出 JSON 对象本身，不要输出其它文字。",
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

/** 尝试把模型输出解析成 JSON 对象：先原样、再去外层围栏、再取首尾花括号之间。 */
function parseJsonObject(raw) {
	const attempts = [];
	const trimmed = raw.trim();
	attempts.push(trimmed);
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

function truncateText(value, max) {
	const text = String(value);
	const chars = Array.from(text);
	if (chars.length <= max) return { text, truncated: false };
	return { text: chars.slice(0, max).join(""), truncated: true };
}

function coerceNumber(raw) {
	const original = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : String(raw ?? "").trim();
	if (typeof raw === "number" && Number.isFinite(raw)) return { ok: true, value: String(raw) };
	let clean = original
		.replace(/[,，\s]/g, "")
		.replace(/^[¥￥$€£]/, "")
		.replace(/元$/, "");
	if (clean === "" || !/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(clean)) {
		return { ok: false, value: truncateText(original, EXTRACT_MAX_VALUE_CHARS).text, message: `不是有效数字：${original.slice(0, 60)}` };
	}
	const number = Number(clean);
	if (!Number.isFinite(number)) {
		return { ok: false, value: truncateText(original, EXTRACT_MAX_VALUE_CHARS).text, message: `不是有效数字：${original.slice(0, 60)}` };
	}
	clean = clean.startsWith("+") ? clean.slice(1) : clean;
	if (clean.startsWith("-0") && Number(clean) === 0) clean = "0";
	return { ok: true, value: String(number) };
}

function coerceDate(raw) {
	const original = typeof raw === "string" ? raw.trim() : String(raw ?? "").trim();
	const match = /^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})$/.exec(original) ??
		/^(\d{4})年(\d{1,2})月(\d{1,2})日$/.exec(original);
	if (match === null) return { ok: false, value: truncateText(original, EXTRACT_MAX_VALUE_CHARS).text, message: `不是有效日期：${original.slice(0, 60)}` };
	let year;
	let month;
	let day;
	if (match[0].includes("年")) {
		year = Number(match[1]);
		month = Number(match[2]);
		day = Number(match[3]);
	} else {
		year = Number(match[1]);
		month = Number(match[3]);
		day = Number(match[4]);
	}
	const date = new Date(Date.UTC(year, month - 1, day));
	if (
		date.getUTCFullYear() !== year ||
		date.getUTCMonth() !== month - 1 ||
		date.getUTCDate() !== day
	) {
		return { ok: false, value: truncateText(original, EXTRACT_MAX_VALUE_CHARS).text, message: `不是有效日期：${original.slice(0, 60)}` };
	}
	const pad = (n) => String(n).padStart(2, "0");
	return { ok: true, value: `${year}-${pad(month)}-${pad(day)}` };
}

function coerceBoolean(raw) {
	if (typeof raw === "boolean") return { ok: true, value: raw ? "是" : "否" };
	const text = String(raw ?? "").trim().toLowerCase();
	if (["true", "是", "yes", "y", "1"].includes(text)) return { ok: true, value: "是" };
	if (["false", "否", "no", "n", "0"].includes(text)) return { ok: true, value: "否" };
	return {
		ok: false,
		value: truncateText(String(raw ?? ""), EXTRACT_MAX_VALUE_CHARS).text,
		message: `不是有效的是/否值：${String(raw ?? "").slice(0, 60)}`,
	};
}

function coerceValue(type, raw) {
	if (type === "number") return coerceNumber(raw);
	if (type === "date") return coerceDate(raw);
	if (type === "boolean") return coerceBoolean(raw);
	const text = typeof raw === "string" ? raw : String(raw ?? "");
	const normalized = text.replace(/\r\n?/g, "\n").trim();
	const { text: kept, truncated } = truncateText(normalized, EXTRACT_MAX_VALUE_CHARS);
	if (truncated) {
		return {
			ok: false,
			value: kept,
			message: `超过 ${EXTRACT_MAX_VALUE_CHARS} 字符，已截断为前 ${EXTRACT_MAX_VALUE_CHARS} 字符`,
		};
	}
	return { ok: true, value: kept };
}

/**
 * 解析并规整模型对一份文档的抽取结果。
 *
 * 返回 `{ ok:true, cells, counts }` 或 `{ ok:false, reason:"invalid-output", message }`。
 */
function parseExtractOutput(raw, options = {}) {
	if (typeof raw !== "string" || raw.trim() === "") {
		return fail("invalid-output", "模型没有返回任何内容");
	}
	const source = isPlainObject(options) ? options : {};
	const schema = source.schema;
	if (!isPlainObject(schema) || !Array.isArray(schema.fields) || schema.fields.length === 0) {
		return fail("invalid-schema", "抽取方案缺少字段定义");
	}
	const parsed = parseJsonObject(raw);
	if (!parsed.ok) return parsed;
	const object = parsed.value;
	const sourceNormalized = normalizeWhitespace(typeof source.sourceText === "string" ? source.sourceText : "");
	const cells = {};
	const counts = { ok: 0, unverified: 0, invalid: 0, missing: 0 };

	for (const field of schema.fields) {
		if (!isPlainObject(field) || typeof field.key !== "string") continue;
		const key = field.key;
		const type = EXTRACT_FIELD_TYPES.includes(field.type) ? field.type : "text";
		const rawCell = Object.prototype.hasOwnProperty.call(object, key) ? object[key] : undefined;
		if (rawCell === undefined || rawCell === null) {
			cells[key] = { value: "", status: "missing", evidence: "", message: "文档中未找到该字段" };
			counts.missing += 1;
			continue;
		}
		let valueInput = rawCell;
		let evidenceInput = "";
		if (isPlainObject(rawCell)) {
			const hasValue = Object.prototype.hasOwnProperty.call(rawCell, "value");
			const hasEvidence = Object.prototype.hasOwnProperty.call(rawCell, "evidence");
			if (!hasValue && !hasEvidence) {
				cells[key] = {
					value: "",
					status: "invalid",
					evidence: "",
					message: "字段值格式不正确（应为 { value, evidence } 对象）",
				};
				counts.invalid += 1;
				continue;
			}
			valueInput = rawCell.value;
			evidenceInput = typeof rawCell.evidence === "string" ? rawCell.evidence : "";
		} else if (typeof rawCell === "string") {
			evidenceInput = "";
		}
		const evidenceRaw = evidenceInput.replace(/\r\n?/g, "\n").trim();
		const evidenceSlice = truncateText(evidenceRaw, EXTRACT_MAX_EVIDENCE_CHARS);
		const evidence = evidenceSlice.text;
		if (valueInput === undefined || valueInput === null || (typeof valueInput === "string" && valueInput.trim() === "")) {
			cells[key] = { value: "", status: "missing", evidence, message: "模型未给出该字段的值" };
			counts.missing += 1;
			continue;
		}
		const coerced = coerceValue(type, valueInput);
		const value = typeof coerced.value === "string" ? coerced.value : "";
		let status;
		let message = "";
		if (!coerced.ok) {
			status = "invalid";
			message = typeof coerced.message === "string" ? coerced.message : "值不符合字段类型";
		} else if (evidence === "") {
			status = "unverified";
			message = "缺少原文引文，未能核对";
		} else if (!sourceNormalized.includes(normalizeWhitespace(evidence))) {
			status = "unverified";
			message = "引文未在原文中找到";
		} else {
			status = "ok";
			if (evidenceSlice.truncated) message = `引文超过 ${EXTRACT_MAX_EVIDENCE_CHARS} 字符，已截断后核对`;
		}
		const cell = { value, status, evidence };
		if (message !== "") cell.message = message;
		cells[key] = cell;
		counts[status] += 1;
	}
	return { ok: true, cells, counts };
}

/* ── 导出：CSV / XLSX / 文件名 ─────────────────────────────────────── */

function normalizeRows(schema, rows) {
	const fields = Array.isArray(schema?.fields) ? schema.fields.filter((field) => isPlainObject(field) && typeof field.key === "string") : [];
	const list = Array.isArray(rows) ? rows.filter((row) => isPlainObject(row)) : [];
	const header = ["文档", ...fields.map((field) => fieldLabel(field))];
	const body = list.map((row) => {
		const values = isPlainObject(row.values) ? row.values : {};
		return [
			typeof row.fileName === "string" ? row.fileName : "",
			...fields.map((field) => {
				const value = values[field.key];
				return typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);
			}),
		];
	});
	return { header, body };
}

function csvEscape(value) {
	const text = String(value ?? "");
	if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
	return text;
}

/** 渲染 CSV 文本：UTF-8 BOM + 表头 + 行；RFC 4180 转义。 */
function renderExtractCsv(options = {}) {
	const source = isPlainObject(options) ? options : {};
	const { header, body } = normalizeRows(source.schema, source.rows);
	const lines = [header, ...body].map((cells) => cells.map(csvEscape).join(","));
	return `\uFEFF${lines.join("\n")}\n`;
}

function xmlEscape(value) {
	return String(value ?? "")
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

function columnName(index) {
	let n = index + 1;
	let name = "";
	while (n > 0) {
		const remainder = (n - 1) % 26;
		name = String.fromCharCode(65 + remainder) + name;
		n = Math.floor((n - 1) / 26);
	}
	return name;
}

function sheetNameFor(schema) {
	const raw = typeof schema?.name === "string" && schema.name.trim() !== "" ? schema.name.trim() : "抽取结果";
	const cleaned = raw.replace(/[\\/?*\[\]:]/g, "").slice(0, 31);
	return cleaned === "" ? "抽取结果" : cleaned;
}

/**
 * 用 JSZip 生成最小合法 XLSX（单工作表、表头加粗、冻结首行、所有值按 inlineStr）。
 *
 * @returns {Promise<Buffer>}
 */
async function renderExtractXlsx(options = {}) {
	const source = isPlainObject(options) ? options : {};
	const schema = isPlainObject(source.schema) ? source.schema : {};
	const { header, body } = normalizeRows(schema, source.rows);
	const allRows = [header, ...body];
	const sheetName = sheetNameFor(schema);
	const columnCount = header.length;
	const lastCell = `${columnName(Math.max(0, columnCount - 1))}${allRows.length}`;
	const rowsXml = allRows
		.map((cells, rowIndex) => {
			const rowNumber = rowIndex + 1;
			const cellXml = cells
				.map((value, cellIndex) => {
					const ref = `${columnName(cellIndex)}${rowNumber}`;
					const style = rowNumber === 1 ? ' s="1"' : "";
					const text = xmlEscape(value);
					return `<c r="${ref}" t="inlineStr"${style}><is><t xml:space="preserve">${text}</t></is></c>`;
				})
				.join("");
			return `<row r="${rowNumber}">${cellXml}</row>`;
		})
		.join("");
	const colsXml = `<cols><col min="1" max="1" width="28" customWidth="1"/>${
		columnCount > 1
			? `<col min="2" max="${columnCount}" width="22" customWidth="1"/>`
			: ""
	}</cols>`;
	const sheetXml =
		`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
		`<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
		`<dimension ref="A1:${lastCell}"/>` +
		`<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>` +
		`${colsXml}<sheetData>${rowsXml}</sheetData></worksheet>`;
	const workbookXml =
		`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
		`<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
		`<sheets><sheet name="${xmlEscape(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`;
	const stylesXml =
		`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
		`<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
		`<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>` +
		`<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>` +
		`<borders count="1"><border/></borders>` +
		`<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
		`<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>` +
		`<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
	const contentTypes =
		`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
		`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
		`<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
		`<Default Extension="xml" ContentType="application/xml"/>` +
		`<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
		`<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
		`<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`;
	const rootRels =
		`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
		`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
		`<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
	const workbookRels =
		`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
		`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
		`<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
		`<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;
	const zip = new JSZip();
	zip.file("[Content_Types].xml", contentTypes, { createFolders: false });
	zip.file("_rels/.rels", rootRels, { createFolders: false });
	zip.file("xl/workbook.xml", workbookXml, { createFolders: false });
	zip.file("xl/_rels/workbook.xml.rels", workbookRels, { createFolders: false });
	zip.file("xl/worksheets/sheet1.xml", sheetXml, { createFolders: false });
	zip.file("xl/styles.xml", stylesXml, { createFolders: false });
	return zip.generateAsync({ type: "nodebuffer" });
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
	if (stem === "") stem = "抽取结果";
	if (WIN_RESERVED_RE.test(stem)) stem = `_${stem}`;
	return stem;
}

function formatStamp(now) {
	const date = now instanceof Date ? now : typeof now === "number" && Number.isFinite(now) ? new Date(now) : new Date();
	const pad = (n) => String(n).padStart(2, "0");
	return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

/**
 * 导出文件名：`抽取-<方案名>-YYYYMMDD-HHmm.<ext>`；清理非法字符、重名追加 `（2）`。
 */
function buildExportFileName(options = {}) {
	const source = isPlainObject(options) ? options : {};
	const rawExt = typeof source.ext === "string" && source.ext.trim() !== "" ? source.ext.trim().toLowerCase() : ".csv";
	const ext = rawExt.startsWith(".") ? rawExt : `.${rawExt}`;
	if (ext !== ".csv" && ext !== ".xlsx") {
		throw new Error(`不支持的导出格式：${ext}（可选 .csv / .xlsx）`);
	}
	const schemaName = sanitizeStem(typeof source.schemaName === "string" ? source.schemaName.trim() || "结果" : "结果", 40);
	const base = `抽取-${schemaName}-${formatStamp(source.now)}`;
	const maxStem = Math.max(1, EXTRACT_MAX_FILE_NAME_CHARS - ext.length);
	const taken =
		typeof source.taken === "function"
			? source.taken
			: (() => {
					const set = new Set();
					if (source.taken instanceof Set) for (const item of source.taken) set.add(String(item).toLowerCase());
					else if (Array.isArray(source.taken)) for (const item of source.taken) set.add(String(item).toLowerCase());
					return (candidate) => set.has(candidate.toLowerCase());
				})();
	const isTaken = (name) => {
		try {
			return taken(name) === true;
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
		// 极端兜底：判定函数永远说占用时也不能死循环；用当前毫秒后缀避免覆盖。
		const suffix = `-${Date.now().toString(36)}`;
		const room = Math.max(1, maxStem - Array.from(suffix).length);
		candidate = `${sanitizeStem(base, room)}${suffix}${ext}`;
	}
	return candidate;
}

export {
	EXTRACT_FIELD_TYPES,
	EXTRACT_KEY_RE,
	EXTRACT_MAX_EVIDENCE_CHARS,
	EXTRACT_MAX_FIELD_DESCRIPTION,
	EXTRACT_MAX_FIELDS,
	EXTRACT_MAX_FILE_BYTES,
	EXTRACT_MAX_FILE_NAME_CHARS,
	EXTRACT_MAX_FILES,
	EXTRACT_MAX_INSTRUCTION,
	EXTRACT_MAX_KEY_LENGTH,
	EXTRACT_MAX_LABEL,
	EXTRACT_MAX_PROMPT_TEXT_CHARS,
	EXTRACT_MAX_SCHEMA_DESCRIPTION,
	EXTRACT_MAX_SCHEMA_NAME,
	EXTRACT_MAX_VALUE_CHARS,
	EXTRACT_MIN_FIELDS,
	EXTRACT_REASONS,
	buildExportFileName,
	buildExtractPrompt,
	errorMessage,
	fieldLabel,
	isValidFieldKey,
	normalizeExtractSchema,
	normalizeWhitespace,
	parseExtractOutput,
	renderExtractCsv,
	renderExtractXlsx,
};
