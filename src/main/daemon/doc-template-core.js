/**
 * 文档模板工坊的纯逻辑层（#754）：模板元数据、占位符扫描、字段合并、值校验、
 * 文本模板渲染、CSV 解析与输出文件名。
 *
 * 本模块**只做题面计算**，不 import Electron、不读写磁盘、不调模型：模板存储与
 * 路径边界在 `doc-templates.js`，docx 渲染与批量生成在 `template-runner.js` /
 * `docx-template.js`。拆分理由与 `playbook-core.js` / `batch-docs-core.js` 同族 ——
 * 占位符规则、CSV 映射与命名唯一化必须能在毫秒级单测里钉死。
 *
 * ## 与剧本同一口径的占位符
 *
 * `{{key}}`（允许 key 两侧空白），key 是 ASCII 标识符 `[A-Za-z_][A-Za-z0-9_]*`，
 * 最长 24 字符，单模板最多 40 个字段。插值是**单趟**的：替换进去的值里自带
 * `{{other}}` 不会被再次展开，避免用户输入把自己拼成另一个字段。
 *
 * ## 失败统一 `{ ok:false, reason, message }`
 *
 * `reason` 是闭集（`TEMPLATE_REASONS`），界面与 daemon 据此分支；`message` 是
 * 带字段标签 / 行号的中文说明，能直接展示给用户并给出下一步。
 *
 * ## 两条刻意语义
 *
 *  - **CSV 任一行不合规整批拒绝**：校验阶段就指明第几行、哪个字段，绝不静默
 *    少生成几份（「以为生成 100 份、实际 98 份」比直接报错更危险）。
 *  - **输出文件名永不覆盖**：清理路径分隔符与非法字符，重名追加 `（2）`、`（3）`…
 */

/** 允许作为模板正文的扩展名（小写）。 */
const TEMPLATE_EXTENSIONS = Object.freeze([".docx", ".md", ".markdown", ".txt"]);

const TEMPLATE_MAX_FIELDS = 40;

const TEMPLATE_MAX_KEY_LENGTH = 24;

const TEMPLATE_MAX_VALUE_CHARS = 4000;

const TEMPLATE_MAX_ROWS = 100;

const TEMPLATE_MAX_CSV_BYTES = 2 * 1024 * 1024;

const TEMPLATE_MAX_FILE_BYTES = 5 * 1024 * 1024;

const TEMPLATE_MAX_NAME = 60;

const TEMPLATE_MAX_DESCRIPTION = 200;

const TEMPLATE_MAX_LABEL = 40;

const TEMPLATE_MAX_PLACEHOLDER = 120;

const TEMPLATE_MAX_PATTERN = 200;

const TEMPLATE_MAX_FILE_NAME = 100;

/** 输出文件名模式里可用的内置键（不能作为模板字段）。 */
const TEMPLATE_RESERVED_KEYS = Object.freeze(["_index", "_template"]);

const RESERVED_KEY_SET = new Set(TEMPLATE_RESERVED_KEYS);

/** 输入项 key 的命名规则：ASCII 标识符，首字符不能是数字。 */
const TEMPLATE_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** 正文里的变量占位符：`{{key}}`（允许 key 两侧有空白）。 */
const TEMPLATE_PLACEHOLDER_RE = /\{\{([^{}]*)\}\}/g;

/** 失败 reason 闭集。新增必须同步界面与文档。 */
const TEMPLATE_REASONS = Object.freeze([
	"invalid-meta",
	"invalid-field",
	"duplicate-field",
	"invalid-placeholder",
	"invalid-pattern",
	"missing-value",
	"value-too-long",
	"csv-empty",
	"csv-too-large",
	"csv-rows-limit",
	"csv-unterminated-quote",
	"csv-missing-column",
	"csv-empty-header",
	"csv-duplicate-header",
	"row-invalid",
]);

function isPlainObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(reason, message) {
	return { ok: false, reason, message };
}

function withLabel(label, key, detail) {
	const shown = typeof label === "string" && label.trim() !== "" ? label.trim() : key;
	return `字段「${shown}」（${key}）${detail}`;
}

function normalizeNewlines(value) {
	return value.replace(/\r\n?/g, "\n");
}

function stringValue(value, fallback = "") {
	return typeof value === "string" ? value : fallback;
}

/** 模板扩展名是否受支持（大小写不敏感，允许带或不带点）。 */
function isTemplateExtension(ext) {
	if (typeof ext !== "string") return false;
	const trimmed = ext.trim();
	if (trimmed === "") return false;
	const normalized = trimmed.startsWith(".") ? trimmed.toLowerCase() : `.${trimmed.toLowerCase()}`;
	return TEMPLATE_EXTENSIONS.includes(normalized);
}

function normalizeExtension(ext, fallback = ".md") {
	if (typeof ext !== "string" || ext.trim() === "") return fallback;
	const normalized = ext.trim().toLowerCase();
	return normalized.startsWith(".") ? normalized : `.${normalized}`;
}

/**
 * 字段 key 是否合法（长度、字符集、非保留字）。
 *
 * `allowReserved` 只在输出文件名模式扫描时打开（内置 `_index` / `_template`）。
 */
function isValidTemplateKey(key, options = {}) {
	if (typeof key !== "string") return false;
	if (key.length === 0 || key.length > TEMPLATE_MAX_KEY_LENGTH) return false;
	if (!TEMPLATE_KEY_RE.test(key)) return false;
	const allowReserved = options.allowReserved === true;
	if (!allowReserved && RESERVED_KEY_SET.has(key)) return false;
	return true;
}

/** 扫描文本里的占位符，返回按首见顺序去重的 key 列表。 */
function collectPlaceholders(text, options = {}) {
	if (typeof text !== "string") {
		return fail("invalid-placeholder", "模板正文必须是文本");
	}
	const allowReserved = options.allowReserved === true;
	const maxFields = Number.isInteger(options.maxFields) && options.maxFields > 0 ? options.maxFields : TEMPLATE_MAX_FIELDS;
	const keys = [];
	const seen = new Set();
	const regex = new RegExp(TEMPLATE_PLACEHOLDER_RE.source, "g");
	let match = regex.exec(text);
	while (match !== null) {
		const raw = match[0];
		const key = match[1].trim();
		if (key === "") {
			return fail("invalid-placeholder", `占位符 ${raw} 缺少字段名；请写成 {{字段名}}`);
		}
		if (RESERVED_KEY_SET.has(key) && !allowReserved) {
			return fail(
				"invalid-placeholder",
				`占位符 ${raw} 使用了保留字段名「${key}」；该名字留给输出文件名模式里的内置变量`,
			);
		}
		if (key.length > TEMPLATE_MAX_KEY_LENGTH) {
			return fail(
				"invalid-placeholder",
				`占位符 ${raw} 的字段名太长（${key.length} 字符，上限 ${TEMPLATE_MAX_KEY_LENGTH}）`,
			);
		}
		if (!TEMPLATE_KEY_RE.test(key)) {
			return fail(
				"invalid-placeholder",
				`占位符 ${raw} 的字段名不合法：只能由英文字母、数字与下划线组成，且不能以数字开头`,
			);
		}
		if (!seen.has(key)) {
			if (keys.length >= maxFields) {
				return fail("invalid-placeholder", `模板里的字段过多（上限 ${maxFields} 个），请合并或拆分模板`);
			}
			seen.add(key);
			keys.push(key);
		}
		match = regex.exec(text);
	}
	return { ok: true, keys };
}

/** 扫描模板正文里的占位符（保留字不可作为模板字段）。 */
function scanPlaceholders(text) {
	return collectPlaceholders(text, { allowReserved: false });
}

/** 规整一个元数据字段。 */
function normalizeMetaField(input, index) {
	if (!isPlainObject(input)) {
		return fail("invalid-field", `第 ${index + 1} 个字段必须是对象`);
	}
	const key = typeof input.key === "string" ? input.key.trim() : "";
	if (!isValidTemplateKey(key)) {
		return fail(
			"invalid-field",
			`第 ${index + 1} 个字段的 key 不合法（收到 ${JSON.stringify(input.key ?? "")}）：只能由英文字母、数字与下划线组成，且不能以数字开头、不能用保留名`,
		);
	}
	const labelInput = input.label;
	if (labelInput !== undefined && typeof labelInput !== "string") {
		return fail("invalid-field", `字段「${key}」的 label 必须是字符串`);
	}
	const label = stringValue(labelInput).trim();
	if (label.length > TEMPLATE_MAX_LABEL) {
		return fail("invalid-field", `字段「${key}」的 label 超过 ${TEMPLATE_MAX_LABEL} 字符`);
	}
	const requiredInput = input.required;
	if (requiredInput !== undefined && typeof requiredInput !== "boolean") {
		return fail("invalid-field", `字段「${key}」的 required 必须是布尔值`);
	}
	const required = requiredInput === undefined ? true : requiredInput;
	const defaultInput = input.default;
	if (defaultInput !== undefined && typeof defaultInput !== "string") {
		return fail("invalid-field", `字段「${key}」的 default 必须是字符串`);
	}
	const defaultValue = normalizeNewlines(stringValue(defaultInput));
	if (defaultValue.length > TEMPLATE_MAX_VALUE_CHARS) {
		return fail("invalid-field", `字段「${key}」的 default 超过 ${TEMPLATE_MAX_VALUE_CHARS} 字符`);
	}
	const placeholderInput = input.placeholder;
	if (placeholderInput !== undefined && typeof placeholderInput !== "string") {
		return fail("invalid-field", `字段「${key}」的 placeholder 必须是字符串`);
	}
	const placeholder = stringValue(placeholderInput).trim();
	if (placeholder.length > TEMPLATE_MAX_PLACEHOLDER) {
		return fail("invalid-field", `字段「${key}」的 placeholder 超过 ${TEMPLATE_MAX_PLACEHOLDER} 字符`);
	}
	return {
		ok: true,
		field: { key, label, required, default: defaultValue, placeholder },
	};
}

/** 规整模板元数据（名称 / 描述 / 字段 / 输出文件名模式）。 */
function normalizeTemplateMeta(input) {
	const source = isPlainObject(input) ? input : {};
	const nameInput = source.name;
	if (nameInput !== undefined && typeof nameInput !== "string") {
		return fail("invalid-meta", "模板名称必须是字符串");
	}
	const name = stringValue(nameInput).trim();
	if (name.length > TEMPLATE_MAX_NAME) {
		return fail("invalid-meta", `模板名称超过 ${TEMPLATE_MAX_NAME} 字符`);
	}
	const descriptionInput = source.description;
	if (descriptionInput !== undefined && typeof descriptionInput !== "string") {
		return fail("invalid-meta", "模板描述必须是字符串");
	}
	const description = stringValue(descriptionInput).trim();
	if (description.length > TEMPLATE_MAX_DESCRIPTION) {
		return fail("invalid-meta", `模板描述超过 ${TEMPLATE_MAX_DESCRIPTION} 字符`);
	}

	const patternInput = source.outputPattern;
	if (patternInput !== undefined && typeof patternInput !== "string") {
		return fail("invalid-pattern", "输出文件名模式必须是字符串");
	}
	const outputPattern = stringValue(patternInput).trim();
	if (outputPattern.length > TEMPLATE_MAX_PATTERN) {
		return fail("invalid-pattern", `输出文件名模式超过 ${TEMPLATE_MAX_PATTERN} 字符`);
	}
	if (/[/\\\0\r\n]/.test(outputPattern)) {
		return fail("invalid-pattern", "输出文件名模式不能包含路径分隔符、换行或 NUL；输出目录请单独设置");
	}
	if (outputPattern !== "") {
		const scanned = collectPlaceholders(outputPattern, { allowReserved: true });
		if (!scanned.ok) {
			return fail("invalid-pattern", `输出文件名模式里的${scanned.message}`);
		}
	}

	const fieldsInput = source.fields;
	const fields = [];
	const seen = new Set();
	if (fieldsInput !== undefined && !Array.isArray(fieldsInput)) {
		return fail("invalid-field", "模板字段必须是数组");
	}
	for (const [index, item] of (Array.isArray(fieldsInput) ? fieldsInput : []).entries()) {
		const normalized = normalizeMetaField(item, index);
		if (!normalized.ok) return normalized;
		if (seen.has(normalized.field.key)) {
			return fail("duplicate-field", `字段「${normalized.field.key}」重复声明`);
		}
		seen.add(normalized.field.key);
		fields.push(normalized.field);
	}
	if (fields.length > TEMPLATE_MAX_FIELDS) {
		return fail("invalid-field", `模板字段超过 ${TEMPLATE_MAX_FIELDS} 个上限`);
	}
	return { ok: true, meta: { name, description, fields, outputPattern } };
}

/**
 * 以模板里实际出现的占位符为准，合并元数据里的字段说明。
 *
 * 元数据里多出的字段（模板正文里没有对应占位符）只产生 warning、不致命；
 * 占位符在元数据里缺失时取默认：label=key、required=true、default 空。
 */
function resolveTemplateFields(input = {}) {
	const source = isPlainObject(input) ? input : {};
	const placeholderKeys = Array.isArray(source.placeholderKeys) ? source.placeholderKeys : [];
	const metaFields = Array.isArray(source.metaFields) ? source.metaFields : [];
	const metaByKey = new Map();
	for (const item of metaFields) {
		if (!isPlainObject(item)) continue;
		const key = typeof item.key === "string" ? item.key.trim() : "";
		if (key !== "" && !metaByKey.has(key)) metaByKey.set(key, item);
	}
	const placeholderSet = new Set(placeholderKeys);
	const fields = placeholderKeys
		.filter((key, index) => typeof key === "string" && placeholderKeys.indexOf(key) === index)
		.map((key) => {
			const meta = metaByKey.get(key);
			if (meta === undefined) {
				return { key, label: key, required: true, default: "", placeholder: "" };
			}
			const label = typeof meta.label === "string" && meta.label.trim() !== "" ? meta.label.trim() : key;
			return {
				key,
				label,
				required: meta.required !== false,
				default: typeof meta.default === "string" ? meta.default : "",
				placeholder: typeof meta.placeholder === "string" ? meta.placeholder : "",
			};
		});
	const warnings = [];
	for (const item of metaFields) {
		if (!isPlainObject(item)) continue;
		const key = typeof item.key === "string" ? item.key.trim() : "";
		if (key !== "" && !placeholderSet.has(key)) {
			const label = typeof item.label === "string" && item.label.trim() !== "" ? `「${item.label.trim()}」` : "";
			warnings.push(`元数据字段 ${key}${label} 在模板里没有对应占位符，已忽略`);
		}
	}
	return { ok: true, fields, warnings };
}

/**
 * 校验并规整一行字段值：必填非空（去首尾空白）、默认值回填、长度上限。
 *
 * 返回值只 trim 两端、统一换行符；值内部换行保留。
 */
function validateTemplateValues(fields, rawValues) {
	const list = Array.isArray(fields) ? fields : [];
	const raw = isPlainObject(rawValues) ? rawValues : {};
	const values = {};
	for (const field of list) {
		if (!isPlainObject(field) || typeof field.key !== "string") continue;
		const key = field.key;
		const label = typeof field.label === "string" ? field.label : key;
		const providedInput = raw[key];
		const provided =
			typeof providedInput === "string" ? normalizeNewlines(providedInput).trim() : "";
		const defaultValue = typeof field.default === "string" ? normalizeNewlines(field.default).trim() : "";
		let value = provided;
		if (value === "") {
			if (defaultValue !== "") value = defaultValue;
			else if (field.required !== false) {
				return fail("missing-value", withLabel(label, key, "为必填项，不能为空"));
			} else value = "";
		}
		if (value.length > TEMPLATE_MAX_VALUE_CHARS) {
			return fail(
				"value-too-long",
				withLabel(label, key, `超过 ${TEMPLATE_MAX_VALUE_CHARS} 字符上限（当前 ${value.length} 字符）`),
			);
		}
		values[key] = value;
	}
	return { ok: true, values };
}

/**
 * 文本模板渲染（`.md` / `.markdown` / `.txt`）：单趟替换，不递归展开。
 *
 * 调用方负责先用 `validateTemplateValues` 校验必填；这里对缺失的 key 按空串处理。
 */
function renderTextTemplate(templateText, values) {
	if (typeof templateText !== "string") {
		return fail("invalid-placeholder", "模板正文必须是文本");
	}
	const map = isPlainObject(values) ? values : {};
	const text = templateText.replace(TEMPLATE_PLACEHOLDER_RE, (whole, inner) => {
		const key = typeof inner === "string" ? inner.trim() : "";
		return typeof map[key] === "string" ? map[key] : "";
	});
	return { ok: true, text };
}

/**
 * CSV 解析（RFC 4180 风格）：UTF-8 BOM、CRLF/LF、引号转义与引号内换行。
 *
 * 返回 `{ ok:true, headers, rows }`，rows 是数据行（每行是字符串数组，不补齐列数）。
 * 全空行忽略；表头去首尾空白；空表头 / 重复表头明确拒绝。
 */
function parseCsv(text, options = {}) {
	if (typeof text !== "string") {
		return fail("csv-empty", "CSV 内容必须是文本");
	}
	const source = isPlainObject(options) ? options : {};
	const maxBytes =
		Number.isInteger(source.maxBytes) && source.maxBytes > 0 ? source.maxBytes : TEMPLATE_MAX_CSV_BYTES;
	const content = text.replace(/^\uFEFF/, "");
	if (content.trim() === "") {
		return fail("csv-empty", "CSV 内容为空");
	}
	if (Buffer.byteLength(content, "utf8") > maxBytes) {
		return fail("csv-too-large", `CSV 超过 ${maxBytes} 字节上限`);
	}

	const records = [];
	let row = [];
	let field = "";
	let inQuotes = false;
	let rowHasContent = false;
	const pushRow = () => {
		row.push(field);
		field = "";
		if (rowHasContent || row.length > 1 || row[0] !== "") {
			records.push(row);
		}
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
				} else {
					inQuotes = false;
				}
			} else {
				field += ch;
			}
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
	if (inQuotes) {
		return fail("csv-unterminated-quote", "CSV 里有未闭合的引号；请检查引号是否成对");
	}
	if (field !== "" || row.length > 0 || rowHasContent) pushRow();

	const nonEmpty = records.filter((cells) => cells.some((cell) => cell.trim() !== ""));
	if (nonEmpty.length === 0) {
		return fail("csv-empty", "CSV 内容为空");
	}
	const headers = nonEmpty[0].map((cell) => cell.trim());
	const seen = new Set();
	for (const [index, header] of headers.entries()) {
		if (header === "") {
			return fail("csv-empty-header", `CSV 第 ${index + 1} 列表头为空；请在第一行写出字段名`);
		}
		if (!isValidTemplateKey(header, { allowReserved: true })) {
			return fail(
				"csv-empty-header",
				`CSV 表头「${header}」不是合法字段名：只能由英文字母、数字与下划线组成，且不能以数字开头`,
			);
		}
		if (seen.has(header)) {
			return fail("csv-duplicate-header", `CSV 表头「${header}」重复出现`);
		}
		seen.add(header);
	}
	const rows = nonEmpty.slice(1);
	return { ok: true, headers, rows };
}

/**
 * 把 CSV 映射成模板行：表头必须覆盖全部字段，逐行校验必填与长度。
 *
 * 任一行不合规整批拒绝；失败消息带上「第 N 行」（从第 1 条数据行起算）。
 */
function mapCsvRows(input = {}) {
	const source = isPlainObject(input) ? input : {};
	const csvText = typeof source.csvText === "string" ? source.csvText : "";
	const fields = Array.isArray(source.fields) ? source.fields : [];
	const maxRows =
		Number.isInteger(source.maxRows) && source.maxRows > 0 ? source.maxRows : TEMPLATE_MAX_ROWS;
	const parsed = parseCsv(csvText, {
		maxBytes: Number.isInteger(source.maxBytes) && source.maxBytes > 0 ? source.maxBytes : undefined,
	});
	if (!parsed.ok) return parsed;
	const { headers, rows } = parsed;
	if (rows.length === 0) {
		return fail("csv-empty", "CSV 只有表头、没有数据行；请至少填一行数据");
	}
	if (rows.length > maxRows) {
		return fail("csv-rows-limit", `CSV 最多支持 ${maxRows} 行数据（当前 ${rows.length} 行）`);
	}
	const headerIndex = new Map(headers.map((header, index) => [header, index]));
	for (const field of fields) {
		if (!isPlainObject(field) || typeof field.key !== "string") continue;
		if (!headerIndex.has(field.key)) {
			const label = typeof field.label === "string" && field.label.trim() !== "" ? field.label.trim() : field.key;
			return fail(
				"csv-missing-column",
				`CSV 缺少列「${label}」（${field.key}）；请在第一行表头里补上该列`,
			);
		}
	}
	const mapped = [];
	for (const [index, cells] of rows.entries()) {
		const rawValues = {};
		for (const field of fields) {
			if (!isPlainObject(field) || typeof field.key !== "string") continue;
			const position = headerIndex.get(field.key);
			const cell = position !== undefined && position < cells.length ? cells[position] : "";
			rawValues[field.key] = cell;
		}
		const checked = validateTemplateValues(fields, rawValues);
		if (!checked.ok) {
			return fail(checked.reason, `第 ${index + 1} 行：${checked.message}`);
		}
		mapped.push({ rowNumber: index + 1, values: checked.values });
	}
	return { ok: true, headers, rows: mapped };
}

/** 校验输出文件名模式：占位符合法且引用的字段都存在于模板里。 */
function validateOutputPattern(pattern, fieldKeys = []) {
	if (pattern === undefined || pattern === null || pattern === "") return { ok: true, keys: [] };
	if (typeof pattern !== "string") {
		return fail("invalid-pattern", "输出文件名模式必须是字符串");
	}
	const trimmed = pattern.trim();
	if (trimmed.length > TEMPLATE_MAX_PATTERN) {
		return fail("invalid-pattern", `输出文件名模式超过 ${TEMPLATE_MAX_PATTERN} 字符`);
	}
	if (/[/\\\0\r\n]/.test(trimmed)) {
		return fail("invalid-pattern", "输出文件名模式不能包含路径分隔符、换行或 NUL；输出目录请单独设置");
	}
	const scanned = collectPlaceholders(trimmed, { allowReserved: true });
	if (!scanned.ok) {
		return fail("invalid-pattern", `输出文件名模式里的${scanned.message}`);
	}
	const available = new Set(Array.isArray(fieldKeys) ? fieldKeys.filter((key) => typeof key === "string") : []);
	const unknown = scanned.keys.filter((key) => !RESERVED_KEY_SET.has(key) && !available.has(key));
	if (unknown.length > 0) {
		return fail(
			"invalid-pattern",
			`输出文件名模式引用了模板里不存在的字段：${unknown.map((key) => `{{${key}}}`).join("、")}`,
		);
	}
	return { ok: true, keys: scanned.keys };
}

const WIN_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** 清理文件名主干：去非法字符、合并空白、去首尾点空格、截断、避开 Windows 保留名。 */
function sanitizeFileStem(input, maxLength) {
	let stem = String(input)
		.replace(/[\\/:*?"<>|]/g, "")
		.replace(/[\u0000-\u001f\u007f]/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/^[.\s]+|[.\s]+$/g, "");
	const chars = Array.from(stem);
	if (chars.length > maxLength) stem = chars.slice(0, maxLength).join("").replace(/[.\s]+$/g, "");
	if (stem === "") stem = "文档";
	if (WIN_RESERVED_NAME_RE.test(stem)) stem = `_${stem}`;
	return stem;
}

/**
 * 生成一份输出文件名（不含目录）：按模式插值 → 清理非法字符 → 截断 → 重名编号。
 *
 * - 模式为空：手动生成用 `<模板名>`，批量生成用 `<模板名>-<序号>`（`batch:true`）
 * - 模式里的 `{{_index}}` 是 1 起的序号，`{{_template}}` 是模板名；字段值来自 `values`
 * - `taken` 可以是 Set / 数组 / 判定函数；比较用大小写不敏感（兼容 macOS / Windows 文件系统）
 * - 结果永远不含路径分隔符，最多 100 字符（保留扩展名）
 */
function buildOutputFileName(options = {}) {
	const source = isPlainObject(options) ? options : {};
	const ext = normalizeExtension(source.ext, ".md");
	const templateName = sanitizeFileStem(stringValue(source.templateName).trim() || "文档", TEMPLATE_MAX_NAME);
	const indexInput = source.index;
	const index = Number.isInteger(indexInput) && indexInput > 0 ? indexInput : 1;
	const values = isPlainObject(source.values) ? source.values : {};
	const batch = source.batch === true;
	let pattern = typeof source.pattern === "string" ? source.pattern.trim() : "";
	if (pattern === "") pattern = batch ? "{{_template}}-{{_index}}" : "{{_template}}";
	const available = { ...values, _index: String(index), _template: templateName };
	const rendered = pattern.replace(TEMPLATE_PLACEHOLDER_RE, (whole, inner) => {
		const key = typeof inner === "string" ? inner.trim() : "";
		const value = Object.prototype.hasOwnProperty.call(available, key) ? available[key] : "";
		return typeof value === "string" ? value : String(value ?? "");
	});

	const maxStemLength = Math.max(1, TEMPLATE_MAX_FILE_NAME - ext.length);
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
		if (typeof taken === "function") {
			try {
				return taken(name) === true;
			} catch {
				return false;
			}
		}
		return false;
	};

	const wantExt = String(rendered).toLowerCase().endsWith(ext) ? "" : ext;
	const baseStem = wantExt === "" ? rendered.slice(0, rendered.length - ext.length) : rendered;
	let stem = sanitizeFileStem(baseStem, maxStemLength);
	let candidate = `${stem}${ext}`;
	let suffixIndex = 2;
	while (isTaken(candidate)) {
		const suffix = `（${suffixIndex}）`;
		const room = Math.max(1, maxStemLength - Array.from(suffix).length);
		stem = sanitizeFileStem(baseStem, room);
		candidate = `${stem}${suffix}${ext}`;
		suffixIndex += 1;
	}
	return candidate;
}

export {
	TEMPLATE_EXTENSIONS,
	TEMPLATE_MAX_CSV_BYTES,
	TEMPLATE_MAX_DESCRIPTION,
	TEMPLATE_MAX_FIELDS,
	TEMPLATE_MAX_FILE_BYTES,
	TEMPLATE_MAX_FILE_NAME,
	TEMPLATE_MAX_KEY_LENGTH,
	TEMPLATE_MAX_LABEL,
	TEMPLATE_MAX_NAME,
	TEMPLATE_MAX_PATTERN,
	TEMPLATE_MAX_PLACEHOLDER,
	TEMPLATE_MAX_ROWS,
	TEMPLATE_MAX_VALUE_CHARS,
	TEMPLATE_REASONS,
	TEMPLATE_RESERVED_KEYS,
	buildOutputFileName,
	isTemplateExtension,
	isValidTemplateKey,
	mapCsvRows,
	normalizeTemplateMeta,
	parseCsv,
	renderTextTemplate,
	resolveTemplateFields,
	scanPlaceholders,
	validateOutputPattern,
	validateTemplateValues,
};
