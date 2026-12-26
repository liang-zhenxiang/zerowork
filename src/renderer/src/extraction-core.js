/**
 * 资料抽取台的界面侧纯逻辑（#772）：步骤、文件筛选、方案草稿校验、表格列与
 * 单元格展示、作业进度 / 事件归并、导出摘要。
 *
 * 与 `template-studio-core.js` / `batch-docs-core.js` 同一分工：判断放在这里，
 * `ExtractionDeskView` 只负责摆位置与接线。规则与 daemon 的 `extract-core.js`
 * 同口径（字段 key、类型、长度上限），按钮该不该亮、状态文案对不对、事件迟到
 * 会不会把终态改回去都能在纯函数单测里钉死。
 */

const EXTRACT_STEPS = Object.freeze([
	{ id: 1, label: "选文档与方案" },
	{ id: 2, label: "确认并运行" },
	{ id: 3, label: "审阅与导出" },
]);

const EXTRACT_MIN_FILES = 1;

const EXTRACT_MAX_FILES = 30;

const EXTRACT_MAX_FIELDS = 30;

const EXTRACT_MAX_KEY_LENGTH = 24;

const EXTRACT_MAX_LABEL = 40;

const EXTRACT_MAX_FIELD_DESCRIPTION = 120;

const EXTRACT_MAX_SCHEMA_NAME = 60;

const EXTRACT_MAX_SCHEMA_DESCRIPTION = 200;

const EXTRACT_MAX_INSTRUCTION = 2000;

const EXTRACT_MAX_VALUE_CHARS = 2000;

const EXTRACT_DEFAULT_OUTPUT_DIR = "抽取结果";

const EXTRACT_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const EXTRACT_FIELD_TYPES = Object.freeze([
	{ id: "text", label: "文本" },
	{ id: "number", label: "数字" },
	{ id: "date", label: "日期" },
	{ id: "boolean", label: "是/否" },
]);

const EXTRACT_TYPE_LABELS = Object.freeze({
	text: "文本",
	number: "数字",
	date: "日期",
	boolean: "是/否",
});

const EXTRACT_TYPE_FILTERS = Object.freeze([
	{ id: "all", label: "全部" },
	{ id: "pdf", label: "PDF" },
	{ id: "word", label: "Word" },
	{ id: "text", label: "文本" },
]);

/** 单元格状态文案与视觉档位；视觉状态与文字状态两个通道一起给。 */
const EXTRACT_CELL_STATUSES = Object.freeze({
	ok: { label: "已核对", tone: "ok" },
	unverified: { label: "待核对", tone: "warn" },
	invalid: { label: "类型不符", tone: "error" },
	missing: { label: "缺失", tone: "muted" },
	edited: { label: "已修改", tone: "edited" },
});

/** 作业行状态文案与视觉档位。 */
const EXTRACT_FILE_STATUSES = Object.freeze({
	queued: { label: "排队", tone: "muted" },
	running: { label: "抽取中", tone: "running" },
	done: { label: "完成", tone: "ok" },
	failed: { label: "失败", tone: "error" },
	cancelled: { label: "已取消", tone: "muted" },
});

const FILE_TERMINAL_STATUSES = new Set(["done", "failed", "cancelled"]);

const JOB_TERMINAL_STATUSES = new Set(["done", "cancelled"]);

function isPlainObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value, fallback = "") {
	return typeof value === "string" ? value : fallback;
}

function extensionOf(value) {
	const name =
		isPlainObject(value) && typeof value.name === "string"
			? value.name
			: isPlainObject(value) && typeof value.path === "string"
				? value.path
				: typeof value === "string"
					? value
					: "";
	const slash = Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\"));
	const base = slash >= 0 ? name.slice(slash + 1) : name;
	const dot = base.lastIndexOf(".");
	return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

/** 文件类型：`pdf` / `word` / `markdown` / `text` / `other`。 */
function extractionFileKind(value) {
	const ext = extensionOf(value);
	if (ext === ".pdf") return "pdf";
	if (ext === ".docx") return "word";
	if (ext === ".md" || ext === ".markdown") return "markdown";
	if (ext === ".txt") return "text";
	return "other";
}

function extractionFileTypeLabel(value) {
	const kind = extractionFileKind(value);
	if (kind === "pdf") return "PDF";
	if (kind === "word") return "Word";
	if (kind === "markdown") return "Markdown";
	if (kind === "text") return "文本";
	return "文档";
}

/** 文件筛选：搜索名称 / 路径，类型筛选取 `all/pdf/word/text`（文本含 md 与 txt）。 */
function filterExtractionFiles(files, options = {}) {
	const list = Array.isArray(files) ? files : [];
	const source = isPlainObject(options) ? options : {};
	const q = typeof source.query === "string" ? source.query.trim().toLowerCase() : "";
	const typeFilter = typeof source.typeFilter === "string" ? source.typeFilter : "all";
	return list.filter((file) => {
		if (!isPlainObject(file)) return false;
		const kind = extractionFileKind(file);
		if (typeFilter === "pdf" && kind !== "pdf") return false;
		if (typeFilter === "word" && kind !== "word") return false;
		if (typeFilter === "text" && kind !== "markdown" && kind !== "text") return false;
		if (q === "") return true;
		const haystack = `${stringValue(file.name)} ${stringValue(file.path)} ${stringValue(file.dir)}`.toLowerCase();
		return haystack.includes(q);
	});
}

function formatExtractionBytes(bytes) {
	const value = typeof bytes === "number" && Number.isFinite(bytes) && bytes >= 0 ? bytes : -1;
	if (value < 0) return "—";
	if (value < 1024) return `${Math.round(value)} B`;
	if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
	return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function fieldLabel(field) {
	if (!isPlainObject(field)) return "未命名字段";
	const label = stringValue(field.label).trim();
	return label !== "" ? label : stringValue(field.key) || "未命名字段";
}

/** 卡片上的字段芯片：最多显示 max 个，其余给「+N」。 */
function fieldChips(fields, max = 4) {
	const list = Array.isArray(fields) ? fields.filter((field) => isPlainObject(field)) : [];
	const limit = Number.isInteger(max) && max > 0 ? max : 4;
	const labels = list.slice(0, limit).map((field) => fieldLabel(field));
	return { labels, extra: Math.max(0, list.length - labels.length) };
}

function newSchemaField(overrides = {}) {
	const source = isPlainObject(overrides) ? overrides : {};
	return {
		key: stringValue(source.key),
		label: stringValue(source.label),
		type: EXTRACT_TYPE_LABELS[source.type] === undefined ? "text" : source.type,
		description: stringValue(source.description),
		required: source.required !== false,
	};
}

function newSchemaDraft() {
	return {
		mode: "new",
		id: "",
		name: "",
		description: "",
		instruction: "",
		fields: [newSchemaField()],
	};
}

function schemaToDraft(schema) {
	const source = isPlainObject(schema) ? schema : {};
	const fields = Array.isArray(source.fields) ? source.fields.filter((field) => isPlainObject(field)) : [];
	return {
		mode: "edit",
		id: stringValue(source.id),
		name: stringValue(source.name),
		description: stringValue(source.description),
		instruction: stringValue(source.instruction),
		fields: fields.length > 0 ? fields.map((field) => newSchemaField(field)) : [newSchemaField()],
	};
}

/** 内置示例只是草稿来源：保存时由 daemon 生成新 id，不改写内置示例。 */
function sampleToDraft(sample) {
	const source = isPlainObject(sample) ? sample : {};
	const fields = Array.isArray(source.fields) ? source.fields.filter((field) => isPlainObject(field)) : [];
	return {
		mode: "new",
		id: "",
		name: stringValue(source.name),
		description: stringValue(source.description),
		instruction: stringValue(source.instruction),
		fields: fields.map((field) => newSchemaField(field)),
	};
}

/**
 * 校验方案草稿（与 daemon `normalizeExtractSchema` 同口径），返回可直接保存的
 * payload。字段级错误带 `fieldIndex`，界面据此在该行就地提示。
 */
function validateSchemaDraft(draft) {
	const source = isPlainObject(draft) ? draft : {};
	const name = stringValue(source.name).trim();
	if (name === "") return { ok: false, message: "请填写方案名称" };
	if (name.length > EXTRACT_MAX_SCHEMA_NAME) {
		return { ok: false, message: `方案名称超过 ${EXTRACT_MAX_SCHEMA_NAME} 字符` };
	}
	const description = stringValue(source.description).trim();
	if (description.length > EXTRACT_MAX_SCHEMA_DESCRIPTION) {
		return { ok: false, message: `方案描述超过 ${EXTRACT_MAX_SCHEMA_DESCRIPTION} 字符` };
	}
	const instruction = stringValue(source.instruction).trim();
	if (instruction.length > EXTRACT_MAX_INSTRUCTION) {
		return { ok: false, message: `补充说明超过 ${EXTRACT_MAX_INSTRUCTION} 字符` };
	}
	const fieldsInput = Array.isArray(source.fields) ? source.fields : [];
	if (fieldsInput.length === 0) {
		return { ok: false, message: "至少需要 1 个抽取字段" };
	}
	if (fieldsInput.length > EXTRACT_MAX_FIELDS) {
		return { ok: false, message: `抽取字段最多 ${EXTRACT_MAX_FIELDS} 个（当前 ${fieldsInput.length} 个）` };
	}
	const fields = [];
	const seen = new Set();
	for (let index = 0; index < fieldsInput.length; index += 1) {
		const item = fieldsInput[index];
		if (!isPlainObject(item)) {
			return { ok: false, message: `第 ${index + 1} 个字段必须是对象`, fieldIndex: index };
		}
		const key = stringValue(item.key).trim();
		if (
			key.length === 0 ||
			key.length > EXTRACT_MAX_KEY_LENGTH ||
			!EXTRACT_KEY_RE.test(key)
		) {
			return {
				ok: false,
				message: `第 ${index + 1} 个字段的 key 不合法（收到 ${JSON.stringify(item.key ?? "")}）：只能由英文字母、数字与下划线组成，不能以数字开头，最长 ${EXTRACT_MAX_KEY_LENGTH} 字符`,
				fieldIndex: index,
			};
		}
		if (item.label !== undefined && typeof item.label !== "string") {
			return { ok: false, message: `字段「${key}」的 label 必须是字符串`, fieldIndex: index };
		}
		const label = stringValue(item.label).trim();
		if (label.length > EXTRACT_MAX_LABEL) {
			return { ok: false, message: `字段「${key}」的 label 超过 ${EXTRACT_MAX_LABEL} 字符`, fieldIndex: index };
		}
		if (item.type !== undefined && typeof item.type !== "string") {
			return { ok: false, message: `字段「${key}」的类型必须是字符串`, fieldIndex: index };
		}
		const type = stringValue(item.type).trim() || "text";
		if (EXTRACT_TYPE_LABELS[type] === undefined) {
			return {
				ok: false,
				message: `字段「${key}」的类型不支持：${JSON.stringify(type)}（可选：${EXTRACT_FIELD_TYPES.map((entry) => entry.id).join(" / ")}）`,
				fieldIndex: index,
			};
		}
		if (item.description !== undefined && typeof item.description !== "string") {
			return { ok: false, message: `字段「${key}」的描述必须是字符串`, fieldIndex: index };
		}
		const descriptionText = stringValue(item.description).trim();
		if (descriptionText.length > EXTRACT_MAX_FIELD_DESCRIPTION) {
			return {
				ok: false,
				message: `字段「${key}」的描述超过 ${EXTRACT_MAX_FIELD_DESCRIPTION} 字符`,
				fieldIndex: index,
			};
		}
		if (item.required !== undefined && typeof item.required !== "boolean") {
			return { ok: false, message: `字段「${key}」的必填标记必须是布尔值`, fieldIndex: index };
		}
		const required = item.required !== false;
		if (seen.has(key)) {
			return { ok: false, message: `字段 key「${key}」重复声明（第 ${index + 1} 个字段）`, fieldIndex: index };
		}
		seen.add(key);
		fields.push({
			key,
			label,
			type,
			description: descriptionText,
			required,
		});
	}
	const payload = { name, description, instruction, fields };
	const id = stringValue(source.id).trim();
	if (source.mode === "edit" && id !== "") payload.id = id;
	return { ok: true, payload };
}

/** 第 1 步能否进入下一步；失败给出可读原因。 */
function canProceedStep1(options = {}) {
	const source = isPlainObject(options) ? options : {};
	const selectedCount = Number.isInteger(source.selectedCount) && source.selectedCount >= 0 ? source.selectedCount : 0;
	if (selectedCount < EXTRACT_MIN_FILES) {
		return { ok: false, message: `至少选择 ${EXTRACT_MIN_FILES} 份文档` };
	}
	if (selectedCount > EXTRACT_MAX_FILES) {
		return { ok: false, message: `最多选择 ${EXTRACT_MAX_FILES} 份文档（当前 ${selectedCount} 份）` };
	}
	const schema = source.schema;
	if (!isPlainObject(schema) || stringValue(schema.name).trim() === "") {
		return { ok: false, message: "请先选择一个抽取方案（可套用示例或新建方案）" };
	}
	if (!Array.isArray(schema.fields) || schema.fields.length === 0) {
		return { ok: false, message: "当前抽取方案没有字段，请编辑方案后再继续" };
	}
	return { ok: true };
}

function extractionSelectionSummary(options = {}) {
	const source = isPlainObject(options) ? options : {};
	const selectedCount = Number.isInteger(source.selectedCount) && source.selectedCount >= 0 ? source.selectedCount : 0;
	const schema = isPlainObject(source.schema) ? source.schema : undefined;
	const fieldCount = schema !== undefined && Array.isArray(schema.fields) ? schema.fields.length : 0;
	return `已选 ${selectedCount} 份文档 · ${schema !== undefined && stringValue(schema.name).trim() !== "" ? schema.name.trim() : "未选择方案"} · ${fieldCount} 个字段`;
}

function cellStatusMeta(status) {
	return EXTRACT_CELL_STATUSES[typeof status === "string" ? status : ""] ?? EXTRACT_CELL_STATUSES.missing;
}

function cellStatusLabel(status) {
	return cellStatusMeta(status).label;
}

function cellStatusTone(status) {
	return cellStatusMeta(status).tone;
}

/** 单元格展示文本：有值显示值，否则显示状态占位（缺失 / 类型不符等）。 */
function cellDisplayText(cell) {
	if (!isPlainObject(cell)) return cellStatusLabel("missing");
	const value = stringValue(cell.value);
	return value.trim() !== "" ? value : cellStatusLabel(cell.status);
}

function fileStatusMeta(status) {
	return EXTRACT_FILE_STATUSES[typeof status === "string" ? status : ""] ?? EXTRACT_FILE_STATUSES.queued;
}

function fileStatusLabel(status) {
	return fileStatusMeta(status).label;
}

function fileStatusTone(status) {
	return fileStatusMeta(status).tone;
}

/** 表格列：第一列文档，其后按方案字段顺序。 */
function extractionColumns(schema) {
	const fields = isPlainObject(schema) && Array.isArray(schema.fields) ? schema.fields : [];
	return [
		{ key: "__document", label: "文档", kind: "document" },
		...fields
			.filter((field) => isPlainObject(field) && typeof field.key === "string" && field.key !== "")
			.map((field) => ({
				key: field.key,
				label: fieldLabel(field),
				kind: "field",
				type: EXTRACT_TYPE_LABELS[field.type] === undefined ? "text" : field.type,
			})),
	];
}

function jobCountsOf(job) {
	if (!isPlainObject(job) || !isPlainObject(job.counts)) {
		return { total: 0, queued: 0, running: 0, done: 0, failed: 0, cancelled: 0, included: 0 };
	}
	const counts = job.counts;
	return {
		total: Number.isInteger(counts.total) ? counts.total : 0,
		queued: Number.isInteger(counts.queued) ? counts.queued : 0,
		running: Number.isInteger(counts.running) ? counts.running : 0,
		done: Number.isInteger(counts.done) ? counts.done : 0,
		failed: Number.isInteger(counts.failed) ? counts.failed : 0,
		cancelled: Number.isInteger(counts.cancelled) ? counts.cancelled : 0,
		included: Number.isInteger(counts.included) ? counts.included : 0,
	};
}

/** 进度条百分比：已结束（完成 / 失败 / 已取消）的份数占总数。 */
function jobProgressPercent(job) {
	if (!isPlainObject(job)) return 0;
	const counts = jobCountsOf(job);
	if (counts.total <= 0) return 0;
	const finished = counts.done + counts.failed + counts.cancelled;
	return Math.max(0, Math.min(100, Math.round((finished / counts.total) * 100)));
}

function jobSummaryText(job) {
	if (!isPlainObject(job)) return "";
	const counts = jobCountsOf(job);
	if (job.status === "running") {
		const processed = counts.done + counts.failed + counts.cancelled;
		return `正在抽取第 ${Math.min(counts.total, processed + 1)} / ${counts.total} 份文档`;
	}
	if (job.status === "cancelled") {
		return `已取消：完成 ${counts.done} / ${counts.total} 份${counts.failed > 0 ? `，${counts.failed} 份失败` : ""}`;
	}
	return `已完成 ${counts.done} / ${counts.total} 份文档${counts.failed > 0 ? `，${counts.failed} 份失败` : ""}`;
}

function formatExtractionCounts(counts) {
	const source = isPlainObject(counts) ? counts : {};
	const pick = (key) => (Number.isInteger(source[key]) ? source[key] : 0);
	return `共 ${pick("total")} 份 · 完成 ${pick("done")} · 失败 ${pick("failed")} · 已取消 ${pick("cancelled")} · 纳入 ${pick("included")}`;
}

function formatCellCounts(counts) {
	const source = isPlainObject(counts) ? counts : {};
	const pick = (key) => (Number.isInteger(source[key]) ? source[key] : 0);
	return `已核对 ${pick("ok")} · 待核对 ${pick("unverified")} · 类型不符 ${pick("invalid")} · 已修改 ${pick("edited")} · 缺失 ${pick("missing")}`;
}

/**
 * 事件归并：只认当前 jobId；终态不回退（作业已 done / cancelled 后，迟到的
 * running / 相反终态不回写；文件已 done / failed / cancelled 后，迟到的
 * queued / running 不覆盖）。
 */
function applyExtractEvent(job, event) {
	if (!isPlainObject(job) || !isPlainObject(event)) return job;
	if (typeof event.jobId !== "string" || event.jobId !== job.id) return job;
	if (event.type === "file") {
		if (!Number.isInteger(event.index) || event.index < 0) return job;
		const files = Array.isArray(job.files) ? job.files : [];
		const current = files[event.index];
		if (!isPlainObject(current) || !isPlainObject(event.file)) return job;
		const incoming = event.file;
		const incomingStatus = stringValue(incoming.status);
		const currentStatus = stringValue(current.status);
		if (JOB_TERMINAL_STATUSES.has(job.status) && (incomingStatus === "queued" || incomingStatus === "running")) {
			return job;
		}
		if (FILE_TERMINAL_STATUSES.has(currentStatus) && (incomingStatus === "queued" || incomingStatus === "running")) {
			return job;
		}
		const nextFiles = files.slice();
		nextFiles[event.index] = incoming;
		return { ...job, files: nextFiles };
	}
	if (event.type === "job") {
		const incomingStatus = stringValue(event.status);
		if (JOB_TERMINAL_STATUSES.has(job.status)) {
			if (incomingStatus !== job.status) return job;
		}
		const next = { ...job, status: incomingStatus !== "" ? incomingStatus : job.status };
		if (isPlainObject(event.counts)) next.counts = event.counts;
		return next;
	}
	return job;
}

function exportResultSummary(result) {
	if (!isPlainObject(result) || result.ok !== true) return "";
	const path = stringValue(result.relPath) || stringValue(result.fileName) || "导出文件";
	const rows = Number.isInteger(result.rows) ? result.rows : 0;
	return `已导出：${path}（${rows} 行，${formatExtractionBytes(result.bytes)}）`;
}

export {
	EXTRACT_CELL_STATUSES,
	EXTRACT_DEFAULT_OUTPUT_DIR,
	EXTRACT_FIELD_TYPES,
	EXTRACT_FILE_STATUSES,
	EXTRACT_KEY_RE,
	EXTRACT_MAX_FIELD_DESCRIPTION,
	EXTRACT_MAX_FIELDS,
	EXTRACT_MAX_FILES,
	EXTRACT_MAX_INSTRUCTION,
	EXTRACT_MAX_KEY_LENGTH,
	EXTRACT_MAX_LABEL,
	EXTRACT_MAX_SCHEMA_DESCRIPTION,
	EXTRACT_MAX_SCHEMA_NAME,
	EXTRACT_MAX_VALUE_CHARS,
	EXTRACT_MIN_FILES,
	EXTRACT_STEPS,
	EXTRACT_TYPE_FILTERS,
	EXTRACT_TYPE_LABELS,
	applyExtractEvent,
	canProceedStep1,
	cellDisplayText,
	cellStatusLabel,
	cellStatusMeta,
	cellStatusTone,
	exportResultSummary,
	extractionColumns,
	extractionFileKind,
	extractionFileTypeLabel,
	extractionSelectionSummary,
	fieldChips,
	fieldLabel,
	filterExtractionFiles,
	fileStatusLabel,
	fileStatusMeta,
	fileStatusTone,
	formatCellCounts,
	formatExtractionBytes,
	formatExtractionCounts,
	jobProgressPercent,
	jobSummaryText,
	newSchemaDraft,
	newSchemaField,
	sampleToDraft,
	schemaToDraft,
	validateSchemaDraft,
};
