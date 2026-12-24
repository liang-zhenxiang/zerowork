/**
 * 文档模板工坊的界面侧纯逻辑（#756）：模板筛选、字段草稿、CSV 预览、草稿校验
 * 与输出文件名预览。
 *
 * 与 `batch-docs-core.js` / `playbook-core.js` 同一分工：判断放在这里，
 * `TemplateStudioView` 只负责摆位置与接线。规则与 daemon 的 `doc-template-core.js`
 * 同口径（`{{key}}` 占位符、必填与默认值、CSV 引号/换行、输出文件名清理与重名编号），
 * 这样按钮该不该亮、错误提示对不对、预览文件名长什么样都能在纯函数单测里钉死。
 */

const TEMPLATE_STUDIO_STEPS = Object.freeze([
	{ id: 1, label: "选模板" },
	{ id: 2, label: "填数据" },
	{ id: 3, label: "预览与生成" },
]);

const TEMPLATE_EXTENSIONS = Object.freeze([".docx", ".md", ".markdown", ".txt"]);

const TEMPLATE_MAX_FIELDS = 40;

const TEMPLATE_MAX_KEY_LENGTH = 24;

const TEMPLATE_MAX_VALUE_CHARS = 4000;

const TEMPLATE_MAX_ROWS = 100;

const TEMPLATE_MAX_CSV_BYTES = 2 * 1024 * 1024;

const TEMPLATE_MAX_NAME = 60;

const TEMPLATE_MAX_DESCRIPTION = 200;

const TEMPLATE_MAX_LABEL = 40;

const TEMPLATE_MAX_PLACEHOLDER = 120;

const TEMPLATE_MAX_PATTERN = 200;

const TEMPLATE_MAX_FILE_NAME = 100;

const RESERVED_KEYS = new Set(["_index", "_template"]);

const PLACEHOLDER_RE = /\{\{([^{}]*)\}\}/g;

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** 内置示例：只在界面列出，点「从示例创建」才写入工作区。 */
const TEMPLATE_STUDIO_SAMPLES = Object.freeze([
	{
		key: "notice",
		name: "会议通知",
		description: "通知参会人、时间、地点与议题",
		ext: ".md",
		body: "# 会议通知\n\n各位同事：\n\n定于 {{time}} 在 {{place}} 召开 {{meeting}}，请准时参加。\n\n议题：{{agenda}}\n\n{{host}}\n",
		fields: [
			{ key: "time", label: "时间", required: true },
			{ key: "place", label: "地点", required: true },
			{ key: "meeting", label: "会议名称", required: true },
			{ key: "agenda", label: "议题", required: true },
			{ key: "host", label: "发起人", required: false },
		],
	},
	{
		key: "handover",
		name: "工作交接单",
		description: "把事项、进度与风险交接给同事",
		ext: ".md",
		body: "# 工作交接单\n\n接手人：{{receiver}}\n移交人：{{sender}}\n\n## 在办事项\n\n{{tasks}}\n\n## 风险与待办\n\n{{risks}}\n",
		fields: [
			{ key: "receiver", label: "接手人", required: true },
			{ key: "sender", label: "移交人", required: true },
			{ key: "tasks", label: "在办事项", required: true },
			{ key: "risks", label: "风险与待办", required: false },
		],
	},
]);

function isPlainObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value, fallback = "") {
	return typeof value === "string" ? value : fallback;
}

function normalizeExtension(ext) {
	if (typeof ext !== "string" || ext.trim() === "") return "";
	const lower = ext.trim().toLowerCase();
	return lower.startsWith(".") ? lower : `.${lower}`;
}

function templateTypeKind(ext) {
	const normalized = normalizeExtension(ext);
	if (normalized === ".docx") return "word";
	if (normalized === ".md" || normalized === ".markdown") return "markdown";
	if (normalized === ".txt") return "text";
	return "other";
}

function templateTypeLabel(ext) {
	const kind = templateTypeKind(ext);
	if (kind === "word") return "Word";
	if (kind === "markdown") return "Markdown";
	if (kind === "text") return "文本";
	return "文档";
}

function isValidFieldKey(key, options = {}) {
	if (typeof key !== "string") return false;
	if (key.length === 0 || key.length > TEMPLATE_MAX_KEY_LENGTH) return false;
	if (!KEY_RE.test(key)) return false;
	if (options.allowReserved !== true && RESERVED_KEYS.has(key)) return false;
	return true;
}

/** 模板搜索：名称、id、描述与字段标签都参与，大小写不敏感。 */
function filterTemplates(templates, query) {
	const list = Array.isArray(templates) ? templates : [];
	const q = typeof query === "string" ? query.trim().toLowerCase() : "";
	if (q === "") return list.filter((item) => isPlainObject(item));
	return list.filter((item) => {
		if (!isPlainObject(item)) return false;
		const fields = Array.isArray(item.fields) ? item.fields : [];
		const haystack = [
			stringValue(item.name),
			stringValue(item.id),
			stringValue(item.description),
			...fields.map((field) => `${stringValue(field?.label)} ${stringValue(field?.key)}`),
		]
			.join(" ")
			.toLowerCase();
		return haystack.includes(q);
	});
}

/** 卡片上的字段芯片：最多显示 max 个，其余给「+N」。 */
function fieldChips(fields, max = 4) {
	const list = Array.isArray(fields) ? fields.filter((field) => isPlainObject(field)) : [];
	const limit = Number.isInteger(max) && max > 0 ? max : 4;
	const labels = list.slice(0, limit).map((field) => stringValue(field.label) || stringValue(field.key) || "未命名");
	return { labels, extra: Math.max(0, list.length - labels.length) };
}

/** 手动填写表单的初始值：默认值回填，保留上一次输入（字段还在时）。 */
function initialFieldValues(fields, previous) {
	const prev = isPlainObject(previous) ? previous : {};
	const values = {};
	for (const field of Array.isArray(fields) ? fields : []) {
		if (!isPlainObject(field) || typeof field.key !== "string" || field.key === "") continue;
		if (Object.prototype.hasOwnProperty.call(prev, field.key) && typeof prev[field.key] === "string") {
			values[field.key] = prev[field.key];
		} else {
			values[field.key] = stringValue(field.default);
		}
	}
	return values;
}

/** 扫描编辑器里的占位符；规则与 daemon 同口径，用于保存前即时提示。 */
function detectPlaceholderKeys(text) {
	if (typeof text !== "string") return { ok: false, message: "模板正文必须是文本" };
	const keys = [];
	const seen = new Set();
	const regex = new RegExp(PLACEHOLDER_RE.source, "g");
	let match = regex.exec(text);
	while (match !== null) {
		const raw = match[0];
		const key = match[1].trim();
		if (key === "") return { ok: false, message: `占位符 ${raw} 缺少字段名；请写成 {{字段名}}` };
		if (RESERVED_KEYS.has(key)) {
			return { ok: false, message: `占位符 ${raw} 使用了保留字段名「${key}」；该名字留给输出文件名模式` };
		}
		if (key.length > TEMPLATE_MAX_KEY_LENGTH) {
			return { ok: false, message: `占位符 ${raw} 的字段名太长（上限 ${TEMPLATE_MAX_KEY_LENGTH} 字符）` };
		}
		if (!KEY_RE.test(key)) {
			return { ok: false, message: `占位符 ${raw} 的字段名不合法：只能由英文字母、数字与下划线组成，且不能以数字开头` };
		}
		if (!seen.has(key)) {
			if (keys.length >= TEMPLATE_MAX_FIELDS) {
				return { ok: false, message: `模板里的字段过多（上限 ${TEMPLATE_MAX_FIELDS} 个）` };
			}
			seen.add(key);
			keys.push(key);
		}
		match = regex.exec(text);
	}
	return { ok: true, keys };
}

/** 按检测到的 key 顺序组装字段配置：保留下来的字段沿用旧标签 / 必填 / 默认值。 */
function mergeDetectedFields(keys, existingFields) {
	const existing = new Map();
	for (const field of Array.isArray(existingFields) ? existingFields : []) {
		if (!isPlainObject(field) || typeof field.key !== "string") continue;
		if (!existing.has(field.key)) existing.set(field.key, field);
	}
	const result = [];
	for (const key of Array.isArray(keys) ? keys : []) {
		if (typeof key !== "string" || key === "") continue;
		const old = existing.get(key);
		if (old === undefined) {
			result.push({ key, label: key, required: true, default: "", placeholder: "" });
			continue;
		}
		result.push({
			key,
			label: stringValue(old.label),
			required: old.required !== false,
			default: stringValue(old.default),
			placeholder: stringValue(old.placeholder),
		});
	}
	return result;
}

/** 手动表单校验（与 daemon `validateTemplateValues` 同口径），错误消息可直接展示。 */
function validateFieldForm(fields, rawValues) {
	const list = Array.isArray(fields) ? fields : [];
	const raw = isPlainObject(rawValues) ? rawValues : {};
	const values = {};
	for (const field of list) {
		if (!isPlainObject(field) || typeof field.key !== "string" || field.key === "") continue;
		const label = stringValue(field.label).trim() || field.key;
		const provided = stringValue(raw[field.key]).replace(/\r\n?/g, "\n").trim();
		const defaultValue = stringValue(field.default).replace(/\r\n?/g, "\n").trim();
		let value = provided;
		if (value === "") {
			if (defaultValue !== "") value = defaultValue;
			else if (field.required !== false) {
				return { ok: false, message: `必填字段「${label}」（${field.key}）不能为空`, fieldKey: field.key };
			} else value = "";
		}
		if (value.length > TEMPLATE_MAX_VALUE_CHARS) {
			return {
				ok: false,
				message: `字段「${label}」（${field.key}）超过 ${TEMPLATE_MAX_VALUE_CHARS} 字符上限（当前 ${value.length} 字符）`,
				fieldKey: field.key,
			};
		}
		values[field.key] = value;
	}
	return { ok: true, values };
}

/** 把文本草稿里的占位符键与用户字段配置对齐成可保存的 fields 列表。 */
function alignDraftFields(keys, configuredFields) {
	const merged = mergeDetectedFields(keys, configuredFields);
	return merged.map((field) => ({
		key: field.key,
		label: stringValue(field.label).trim(),
		required: field.required !== false,
		default: stringValue(field.default),
		placeholder: stringValue(field.placeholder),
	}));
}

/**
 * 校验模板编辑器草稿（校验名称 / 描述 / 正文 / 占位符 / 字段元数据 / 输出文件名模式）。
 *
 * 返回 `{ ok:true, payload, keys }` 或 `{ ok:false, message }`；`payload` 可直接传给
 * `window.kami.templatesSave`（`.docx` 模板不带 body）。
 */
function validateTemplateDraft(draft) {
	const source = isPlainObject(draft) ? draft : {};
	const isDocx = normalizeExtension(source.ext) === ".docx";
	const name = stringValue(source.name).trim();
	if (name === "") return { ok: false, message: "请填写模板名称" };
	if (name.length > TEMPLATE_MAX_NAME) return { ok: false, message: `模板名称超过 ${TEMPLATE_MAX_NAME} 字符` };
	const description = stringValue(source.description).trim();
	if (description.length > TEMPLATE_MAX_DESCRIPTION) {
		return { ok: false, message: `模板描述超过 ${TEMPLATE_MAX_DESCRIPTION} 字符` };
	}
	const outputPattern = stringValue(source.outputPattern).trim();
	if (outputPattern.length > TEMPLATE_MAX_PATTERN) {
		return { ok: false, message: `输出文件名模式超过 ${TEMPLATE_MAX_PATTERN} 字符` };
	}
	if (/[/\\\0\r\n]/.test(outputPattern)) {
		return { ok: false, message: "输出文件名模式不能包含路径分隔符、换行或 NUL；输出目录请单独设置" };
	}
	let keys;
	if (isDocx) {
		const configured = Array.isArray(source.fields) ? source.fields : [];
		keys = configured.map((field) => stringValue(field?.key)).filter((key) => key !== "");
	} else {
		const body = stringValue(source.body);
		if (body.trim() === "") return { ok: false, message: "模板正文不能为空" };
		const detected = detectPlaceholderKeys(body);
		if (!detected.ok) return { ok: false, message: detected.message };
		keys = detected.keys;
	}
	if (outputPattern !== "") {
		const regex = new RegExp(PLACEHOLDER_RE.source, "g");
		const available = new Set(keys);
		let match = regex.exec(outputPattern);
		while (match !== null) {
			const raw = match[0];
			const key = match[1].trim();
			if (key === "" || key.length > TEMPLATE_MAX_KEY_LENGTH || !KEY_RE.test(key)) {
				return { ok: false, message: `输出文件名模式里的占位符 ${raw} 不合法` };
			}
			if (!RESERVED_KEYS.has(key) && !available.has(key)) {
				return { ok: false, message: `输出文件名模式引用了模板里不存在的字段：{{${key}}}` };
			}
			match = regex.exec(outputPattern);
		}
	}
	const fields = alignDraftFields(keys, source.fields);
	for (const field of fields) {
		if (field.label.length > TEMPLATE_MAX_LABEL) {
			return { ok: false, message: `字段「${field.key}」的标签超过 ${TEMPLATE_MAX_LABEL} 字符` };
		}
		if (field.default.length > TEMPLATE_MAX_VALUE_CHARS) {
			return { ok: false, message: `字段「${field.key}」的默认值超过 ${TEMPLATE_MAX_VALUE_CHARS} 字符` };
		}
		if (field.placeholder.length > TEMPLATE_MAX_PLACEHOLDER) {
			return { ok: false, message: `字段「${field.key}」的提示超过 ${TEMPLATE_MAX_PLACEHOLDER} 字符` };
		}
	}
	const payload = {
		...(typeof source.id === "string" && source.id !== "" ? { id: source.id } : {}),
		name,
		description,
		outputPattern,
		fields,
	};
	if (!isDocx) {
		payload.ext = normalizeExtension(source.ext) || ".md";
		payload.body = stringValue(source.body);
	}
	if (source.fields !== undefined && isDocx) payload.fields = fields;
	return { ok: true, payload, keys };
}

/** 把一份模板（readTemplate 的返回）转成编辑器草稿。 */
function templateToDraft(template) {
	const source = isPlainObject(template) ? template : {};
	const fields = Array.isArray(source.fields)
		? source.fields.map((field) => ({
				key: stringValue(field?.key),
				label: stringValue(field?.label),
				required: field?.required !== false,
				default: stringValue(field?.default),
				placeholder: stringValue(field?.placeholder),
			}))
		: [];
	return {
		mode: "edit",
		id: stringValue(source.id),
		ext: normalizeExtension(source.ext) || ".md",
		name: stringValue(source.name),
		description: stringValue(source.description),
		body: stringValue(source.body),
		outputPattern: stringValue(source.outputPattern),
		fields,
	};
}

function newTemplateDraft() {
	return {
		mode: "new",
		ext: ".md",
		name: "",
		description: "",
		body: "",
		outputPattern: "",
		fields: [],
	};
}

/**
 * 轻量 CSV 解析（用于第 2 步即时预览）：RFC 4180 引号/换行、BOM、空行忽略。
 * 返回 `{ ok:true, headers, rows }`（rows 为原始字符串数组）或 `{ ok:false, message }`。
 */
function parseCsvPreview(text) {
	if (typeof text !== "string") return { ok: false, message: "CSV 内容必须是文本" };
	const content = text.replace(/^\uFEFF/, "");
	if (content.trim() === "") return { ok: false, message: "CSV 内容为空" };
	if (new TextEncoder().encode(content).length > TEMPLATE_MAX_CSV_BYTES) {
		return { ok: false, message: `CSV 超过 ${TEMPLATE_MAX_CSV_BYTES} 字节上限` };
	}
	const records = [];
	let row = [];
	let field = "";
	let inQuotes = false;
	let rowHasContent = false;
	const pushRow = () => {
		row.push(field);
		field = "";
		if (rowHasContent || row.length > 1 || row[0] !== "") records.push(row);
		row = [];
		rowHasContent = false;
	};
	for (let index = 0; index < content.length; index += 1) {
		const ch = content[index];
		if (inQuotes) {
			if (ch === '"') {
				if (content[index + 1] === '"') {
					field += '"';
					index += 1;
				} else inQuotes = false;
			} else field += ch;
			continue;
		}
		if (ch === '"' && field === "") {
			inQuotes = true;
			rowHasContent = true;
			continue;
		}
		if (ch === ",") {
			row.push(field);
			field = "";
			rowHasContent = true;
			continue;
		}
		if (ch === "\r" || ch === "\n") {
			if (ch === "\r" && content[index + 1] === "\n") index += 1;
			pushRow();
			continue;
		}
		field += ch;
		if (ch.trim() !== "") rowHasContent = true;
	}
	if (inQuotes) return { ok: false, message: "CSV 里有未闭合的引号；请检查引号是否成对" };
	if (field !== "" || row.length > 0 || rowHasContent) pushRow();
	const nonEmpty = records.filter((cells) => cells.some((cell) => cell.trim() !== ""));
	if (nonEmpty.length === 0) return { ok: false, message: "CSV 内容为空" };
	const headers = nonEmpty[0].map((cell) => cell.trim());
	const seen = new Set();
	for (const [index, header] of headers.entries()) {
		if (header === "") return { ok: false, message: `CSV 第 ${index + 1} 列表头为空；请在第一行写出字段名` };
		if (!KEY_RE.test(header) || header.length > TEMPLATE_MAX_KEY_LENGTH) {
			return { ok: false, message: `CSV 表头「${header}」不是合法字段名：只能由英文字母、数字与下划线组成，且不能以数字开头` };
		}
		if (seen.has(header)) return { ok: false, message: `CSV 表头「${header}」重复出现` };
		seen.add(header);
	}
	return { ok: true, headers, rows: nonEmpty.slice(1) };
}

/**
 * 第 2 步 CSV 预览：解析 + 列映射 + 前 5 行预览 + 逐行校验。
 *
 * 返回 `{ ok:true, headers, rowCount, rows:[{rowNumber, values}], previewRows }`
 * 或 `{ ok:false, message }`；与 daemon `mapCsvRows` 的错误口径一致。
 */
function previewCsvData({ csvText, fields } = {}) {
	const parsed = parseCsvPreview(csvText);
	if (!parsed.ok) return parsed;
	const list = Array.isArray(fields) ? fields : [];
	const { headers, rows } = parsed;
	if (rows.length === 0) return { ok: false, message: "CSV 只有表头、没有数据行；请至少填一行数据" };
	if (rows.length > TEMPLATE_MAX_ROWS) {
		return { ok: false, message: `CSV 最多支持 ${TEMPLATE_MAX_ROWS} 行数据（当前 ${rows.length} 行）` };
	}
	const headerIndex = new Map(headers.map((header, index) => [header, index]));
	for (const field of list) {
		if (!isPlainObject(field) || typeof field.key !== "string") continue;
		if (!headerIndex.has(field.key)) {
			const label = stringValue(field.label).trim() || field.key;
			return { ok: false, message: `CSV 缺少列「${label}」（${field.key}）；请在第一行表头里补上该列` };
		}
	}
	const mapped = [];
	for (const [index, cells] of rows.entries()) {
		const rawValues = {};
		for (const field of list) {
			if (!isPlainObject(field) || typeof field.key !== "string") continue;
			const position = headerIndex.get(field.key);
			rawValues[field.key] = position !== undefined && position < cells.length ? cells[position] : "";
		}
		const checked = validateFieldForm(list, rawValues);
		if (!checked.ok) return { ok: false, message: `第 ${index + 1} 行：${checked.message}` };
		mapped.push({ rowNumber: index + 1, values: checked.values });
	}
	const previewRows = rows.slice(0, 5).map((cells) => cells.map((cell) => stringValue(cell)));
	return { ok: true, headers, rowCount: mapped.length, rows: mapped, previewRows };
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
	if (stem === "") stem = "文档";
	if (WIN_RESERVED_RE.test(stem)) stem = `_${stem}`;
	return stem;
}

/**
 * 预测将生成的文件名（第 3 步清单）：与 daemon `buildOutputFileName` 同口径
 * （模式插值、清理非法字符、截断保留扩展名、批内重名追加编号）。磁盘上已有
 * 同名文件由 daemon 在提交时再唯一化，这里不做文件系统访问。
 */
function predictOutputNames({ templateName, ext, rows, pattern, batch } = {}) {
	const normalizedExt = normalizeExtension(ext) || ".md";
	const name = sanitizeStem(stringValue(templateName).trim() || "文档", TEMPLATE_MAX_NAME);
	const list = Array.isArray(rows) ? rows : [];
	const taken = new Set();
	const names = [];
	for (const [position, row] of list.entries()) {
		const index = Number.isInteger(row?.rowNumber) && row.rowNumber > 0 ? row.rowNumber : position + 1;
		const values = isPlainObject(row?.values) ? row.values : {};
		const rawPattern = stringValue(pattern).trim() || (batch ? "{{_template}}-{{_index}}" : "{{_template}}");
		const available = { ...values, _index: String(index), _template: name };
		const rendered = rawPattern.replace(PLACEHOLDER_RE, (whole, inner) => {
			const key = typeof inner === "string" ? inner.trim() : "";
			const value = Object.prototype.hasOwnProperty.call(available, key) ? available[key] : "";
			return typeof value === "string" ? value : String(value ?? "");
		});
		const maxStem = Math.max(1, TEMPLATE_MAX_FILE_NAME - normalizedExt.length);
		const base = rendered.toLowerCase().endsWith(normalizedExt)
			? rendered.slice(0, rendered.length - normalizedExt.length)
			: rendered;
		let stem = sanitizeStem(base, maxStem);
		let candidate = `${stem}${normalizedExt}`;
		let suffix = 2;
		while (taken.has(candidate.toLowerCase())) {
			const text = `（${suffix}）`;
			const room = Math.max(1, maxStem - Array.from(text).length);
			stem = sanitizeStem(base, room);
			candidate = `${stem}${text}${normalizedExt}`;
			suffix += 1;
		}
		taken.add(candidate.toLowerCase());
		names.push(candidate);
	}
	return names;
}

function formatBytes(bytes) {
	if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "—";
	if (bytes < 1024) return `${Math.round(bytes)} B`;
	const kb = bytes / 1024;
	if (kb < 100) return `${kb.toFixed(1)} KB`;
	if (kb < 1024) return `${Math.round(kb)} KB`;
	const mb = kb / 1024;
	if (mb < 100) return `${mb.toFixed(1)} MB`;
	return `${Math.round(mb)} MB`;
}

/** 生成结果的摘要文案（成功路径）。 */
function templateResultSummary(result) {
	if (!isPlainObject(result) || result.ok !== true) return "";
	const count = Number.isInteger(result.count) && result.count >= 0 ? result.count : 0;
	const total = typeof result.totalBytes === "number" ? result.totalBytes : 0;
	const dir = typeof result.outputDir === "string" && result.outputDir !== "" ? result.outputDir : "生成";
	return `已生成 ${count} 份文档（共 ${formatBytes(total)}）到 ${dir}/`;
}

export {
	TEMPLATE_EXTENSIONS,
	TEMPLATE_MAX_CSV_BYTES,
	TEMPLATE_MAX_DESCRIPTION,
	TEMPLATE_MAX_FIELDS,
	TEMPLATE_MAX_FILE_NAME,
	TEMPLATE_MAX_LABEL,
	TEMPLATE_MAX_NAME,
	TEMPLATE_MAX_PATTERN,
	TEMPLATE_MAX_ROWS,
	TEMPLATE_MAX_VALUE_CHARS,
	TEMPLATE_STUDIO_SAMPLES,
	TEMPLATE_STUDIO_STEPS,
	alignDraftFields,
	detectPlaceholderKeys,
	fieldChips,
	filterTemplates,
	formatBytes,
	initialFieldValues,
	isValidFieldKey,
	mergeDetectedFields,
	newTemplateDraft,
	parseCsvPreview,
	predictOutputNames,
	previewCsvData,
	templateResultSummary,
	templateToDraft,
	templateTypeKind,
	templateTypeLabel,
	validateFieldForm,
	validateTemplateDraft,
};
