/**
 * 批量文档工作台的界面侧纯逻辑（#737）：状态文案、文件筛选、前置校验、
 * 事件归并与差异摘要。
 *
 * 与 `playbook-core.js` / `doc-compare-core.js` 同一分工：判断放在这里，
 * `BatchDocsView` 只负责摆位置与接线。这些判断在界面上都只表现为
 * 「文案对不对 / 按钮该不该亮 / 事件来了有没有刷新」—— 只有纯函数测得出来。
 *
 * 事件归并的两个不变量：
 *   ① 只认当前 `job.id` 的事件；别的作业（或还没拿到 job 时）一律返回原引用，
 *      不制造无意义的新对象让 React 重渲染；
 *   ② 终态不回退：作业已 done / cancelled 后迟到的 running 不回写；文件已
 *      accepted / rejected 后迟到的 done / running 也不覆盖 —— 事件跨进程，
 *      迟到一拍是真实可能的形态。
 */

/** 与 daemon `batch-docs-core.js` 同口径的数量边界。 */
const BATCH_MIN_FILES = 2;

const BATCH_MAX_FILES = 30;

/** 两种运行模式（顺序即界面分段控件的顺序）。 */
const BATCH_MODES = Object.freeze(["rewrite", "report"]);

/** 文件类型筛选（全部 / Markdown / 文本 / Word）。 */
const BATCH_TYPE_FILTERS = Object.freeze([
	{ id: "all", label: "全部" },
	{ id: "markdown", label: "Markdown" },
	{ id: "text", label: "文本" },
	{ id: "word", label: "Word" },
]);

/** 文件状态文案：与 daemon 状态机同一套说法，不出现英文枚举名。 */
const BATCH_STATUS_LABELS = Object.freeze({
	queued: "排队",
	running: "生成中",
	done: "完成",
	failed: "失败",
	cancelled: "已取消",
	accepted: "已接受",
	rejected: "已拒绝",
	stale: "已过期",
});

/** 状态 → 视觉档位；视觉状态与文字状态两个通道一起给。 */
const BATCH_STATUS_TONES = Object.freeze({
	queued: "muted",
	running: "running",
	done: "ok",
	failed: "error",
	cancelled: "muted",
	accepted: "ok",
	rejected: "warn",
	stale: "warn",
});

/** 截断原因 → 文案（与 daemon `TRUNCATED_TEXTS` 同源；界面另补 diff-budget）。 */
const BATCH_TRUNCATED_TEXTS = Object.freeze({
	"text-limit": "原文过长，仅提供了前部分内容。",
	"paragraph-limit": "原文段落过多，仅提供了前部分内容。",
	"page-limit": "原文页数过多，仅提供了前部分内容。",
	"diff-budget": "文档差异过大，已退化为按段落位置配对；内联高亮可能不精确。",
});

/** 作业终态：迟到的 running 事件不覆盖它们。 */
const JOB_TERMINAL_STATUSES = new Set(["done", "cancelled"]);

/** 已落终态的单份结果：迟到的处理中 / 完成事件不覆盖它们。 */
const FILE_DECIDED_STATUSES = new Set(["accepted", "rejected"]);

const DIFF_ROW_KINDS = new Set(["equal", "change", "insert", "delete"]);

const MARKDOWN_EXTENSIONS = new Set([".md", ".markdown"]);

const TEXT_EXTENSIONS = new Set([".txt"]);

const WORD_EXTENSIONS = new Set([".docx"]);

function nonNegativeInt(value) {
	return Number.isInteger(value) && value >= 0 ? value : 0;
}

function isPlainObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 文件扩展名（小写，含点）：接受文件对象或字符串。 */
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

/** 文件类型：`markdown` / `text` / `word` / `other`。 */
function batchFileKind(value) {
	const ext = extensionOf(value);
	if (MARKDOWN_EXTENSIONS.has(ext)) return "markdown";
	if (TEXT_EXTENSIONS.has(ext)) return "text";
	if (WORD_EXTENSIONS.has(ext)) return "word";
	return "other";
}

/** 类型徽标文案。 */
function batchFileTypeLabel(value) {
	const kind = batchFileKind(value);
	if (kind === "markdown") return "Markdown";
	if (kind === "text") return "文本";
	if (kind === "word") return "Word";
	return "文档";
}

/**
 * 状态文案：未知状态原样显示，空值显示「未知状态」—— 界面永远不出现
 * `undefined` / 空标签。
 */
function batchStatusLabel(status) {
	if (typeof status !== "string" || status === "") return "未知状态";
	return BATCH_STATUS_LABELS[status] ?? status;
}

/** 状态视觉档位：`muted` / `running` / `ok` / `error` / `warn`。 */
function batchStatusTone(status) {
	if (typeof status !== "string") return "muted";
	return BATCH_STATUS_TONES[status] ?? "muted";
}

/**
 * 按关键词与类型过滤可批量文件。
 *
 * 关键词大小写不敏感，名称与相对路径都参与；始终返回新数组（调用方可以
 * 直接 setState）。类型筛选认 `BATCH_TYPE_FILTERS` 的 id，未知值按「全部」。
 */
function filterBatchFiles(files, options = {}) {
	const list = Array.isArray(files) ? files : [];
	const source = isPlainObject(options) ? options : {};
	const query = typeof source.query === "string" ? source.query.trim().toLowerCase() : "";
	const requested = typeof source.typeFilter === "string" ? source.typeFilter : "all";
	const typeFilter = BATCH_TYPE_FILTERS.some((item) => item.id === requested) ? requested : "all";
	return list.filter((file) => {
		if (!isPlainObject(file)) return false;
		if (typeFilter !== "all" && batchFileKind(file) !== typeFilter) return false;
		if (query === "") return true;
		const name = typeof file.name === "string" ? file.name : "";
		const path = typeof file.path === "string" ? file.path : "";
		return name.toLowerCase().includes(query) || path.toLowerCase().includes(query);
	});
}

/**
 * 文件大小格式化：B / KB / MB。
 *
 * 非法值给「—」而不是 `NaN`；100 KB 以内保留一位小数（与对照台 `formatSize`
 * 同一口径），更大时按整 KB / MB 显示，避免长数字挤坏行宽。
 */
function formatBatchFileSize(bytes) {
	if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "—";
	if (bytes < 1024) return `${Math.round(bytes)} B`;
	const kb = bytes / 1024;
	if (kb < 100) return `${kb.toFixed(1)} KB`;
	if (kb < 1024) return `${Math.round(kb)} KB`;
	const mb = kb / 1024;
	if (mb < 100) return `${mb.toFixed(1)} MB`;
	return `${Math.round(mb)} MB`;
}

/** 截断原因 → 可读说明；未知原因给兜底，不露英文枚举名。 */
function batchTruncatedText(reason) {
	if (typeof reason !== "string" || reason === "") return "结果已被截断，只处理了文档的一部分。";
	return BATCH_TRUNCATED_TEXTS[reason] ?? "结果已被截断，只处理了文档的一部分。";
}

/** 把 counts 规整成固定字段（缺字段补 0，负数 / 小数不信任）。 */
function normalizeBatchCounts(counts) {
	const source = isPlainObject(counts) ? counts : {};
	return {
		total: nonNegativeInt(source.total),
		done: nonNegativeInt(source.done),
		failed: nonNegativeInt(source.failed),
		accepted: nonNegativeInt(source.accepted),
		rejected: nonNegativeInt(source.rejected),
		stale: nonNegativeInt(source.stale),
	};
}

/**
 * 计数文案：与作业头部「已完成 X / N」并列，显示决定 / 失败 / 过期份数。
 * 固定四项，便于扫视且不会因某项为 0 而跳位。
 */
function formatBatchCountsText(counts) {
	const c = normalizeBatchCounts(counts);
	return `已接受 ${c.accepted} · 已拒绝 ${c.rejected} · 失败 ${c.failed} · 已过期 ${c.stale}`;
}

/**
 * 进度：已完成份数 / 总数 / 百分比。
 *
 * `counts` 缺 `cancelled` 字段（daemon 的计数不含它），所以支持第二参
 * `files`：给了文件列表就按状态算「非 queued / running」，取消的也算不再等待；
 * 没给时按 counts 的五项求和。百分比四舍五入，总数 0 时给 0。
 */
function batchProgress(counts, files) {
	const total = nonNegativeInt(counts?.total);
	let completed;
	if (Array.isArray(files)) {
		completed = files.filter(
			(file) => isPlainObject(file) && file.status !== "queued" && file.status !== "running",
		).length;
	} else {
		const c = normalizeBatchCounts(counts);
		completed = c.done + c.failed + c.accepted + c.rejected + c.stale;
	}
	const clamped = total > 0 ? Math.min(total, Math.max(0, completed)) : Math.max(0, completed);
	const percent = total > 0 ? Math.round((clamped / total) * 100) : 0;
	return { completed: clamped, total, percent };
}

/**
 * 开始运行前的前置校验：与 daemon 的校验顺序同向（模式 → 数量 → 来源内容），
 * 但不碰文件系统。返回 `{ ok:true }` 或 `{ ok:false, reason, message }`。
 *
 * 工作区剧本的必填输入按 `playbook-inputs` 的规则校验：值去首尾空白，空值回落
 * 到输入的 default；必填且仍为空即拒绝。
 */
function canStartBatch(options = {}) {
	const source = isPlainObject(options) ? options : {};
	const mode = source.mode;
	if (typeof mode !== "string" || !BATCH_MODES.includes(mode)) {
		return {
			ok: false,
			reason: "invalid-mode",
			message: "请选择运行模式：改写或审阅报告",
		};
	}
	const selectedCount = nonNegativeInt(source.selectedCount);
	if (selectedCount < BATCH_MIN_FILES) {
		return {
			ok: false,
			reason: "too-few",
			message: `至少选择 ${BATCH_MIN_FILES} 份文档（当前 ${selectedCount} 份）`,
		};
	}
	if (selectedCount > BATCH_MAX_FILES) {
		return {
			ok: false,
			reason: "too-many",
			message: `最多选择 ${BATCH_MAX_FILES} 份文档（当前 ${selectedCount} 份）`,
		};
	}
	const origin = source.source === "playbook" ? "playbook" : "custom";
	if (origin === "custom") {
		const instruction = typeof source.instruction === "string" ? source.instruction.trim() : "";
		if (instruction === "") {
			return {
				ok: false,
				reason: "empty-instruction",
				message: "请输入要执行的指令，或选择工作区剧本",
			};
		}
		return { ok: true };
	}
	const playbook = source.playbook;
	if (!isPlainObject(playbook) || typeof playbook.id !== "string" || playbook.id.trim() === "") {
		return {
			ok: false,
			reason: "no-playbook",
			message: "请选择一个工作区剧本",
		};
	}
	const inputs = Array.isArray(playbook.inputs) ? playbook.inputs : [];
	const values = isPlainObject(source.playbookInputs) ? source.playbookInputs : {};
	for (const input of inputs) {
		if (!isPlainObject(input) || typeof input.key !== "string" || input.key === "") continue;
		const required = input.required !== false;
		const provided = Object.prototype.hasOwnProperty.call(values, input.key)
			? values[input.key]
			: undefined;
		const providedText = typeof provided === "string" ? provided.trim() : "";
		const defaultValue = typeof input.default === "string" ? input.default.trim() : "";
		const value = providedText !== "" ? providedText : defaultValue;
		if (required && value === "") {
			const label =
				typeof input.label === "string" && input.label !== "" ? input.label : input.key;
			return {
				ok: false,
				reason: "missing-input",
				message: `必填输入「${label}」（${input.key}）未填写`,
			};
		}
	}
	return { ok: true };
}

/**
 * 把单份最新状态合并进作业（不可变）：不修改入参，index 越界或入参非法返回原引用。
 *
 * 文件进入已接受 / 已拒绝后，迟到的处理中事件不回退；其它字段浅合并。
 */
function mergeBatchFile(job, index, file) {
	if (!isPlainObject(job) || !Array.isArray(job.files)) return job;
	if (!Number.isInteger(index) || index < 0 || index >= job.files.length) return job;
	if (!isPlainObject(file)) return job;
	const current = job.files[index];
	const existingStatus = isPlainObject(current) && typeof current.status === "string" ? current.status : "";
	const incomingStatus = typeof file.status === "string" ? file.status : existingStatus;
	if (
		FILE_DECIDED_STATUSES.has(existingStatus) &&
		incomingStatus !== existingStatus &&
		!FILE_DECIDED_STATUSES.has(incomingStatus)
	) {
		return job;
	}
	const nextFile = { ...(isPlainObject(current) ? current : {}), ...file };
	if (incomingStatus !== "") nextFile.status = incomingStatus;
	const files = job.files.slice();
	files[index] = nextFile;
	return { ...job, files };
}

/**
 * 归并一条批量事件（`{type:"file", jobId, index, file}` / `{type:"job", jobId, status, counts}`）。
 *
 * - jobId 不匹配、事件类型未知、结构不合法 → 返回原 `job` 引用；
 * - 作业已终态（done / cancelled）后迟到的 running 状态 / 文件处理中事件不覆盖；
 * - 返回新对象，不原地修改入参（React 才能看到变化）。
 */
function applyBatchEvent(job, event) {
	if (!isPlainObject(job)) return job;
	if (!isPlainObject(event)) return job;
	if (typeof event.jobId !== "string" || event.jobId === "" || event.jobId !== job.id) return job;
	if (event.type === "file") {
		if (!isPlainObject(event.file)) return job;
		const incomingStatus = typeof event.file.status === "string" ? event.file.status : "";
		if (
			JOB_TERMINAL_STATUSES.has(job.status) &&
			(incomingStatus === "queued" || incomingStatus === "running")
		) {
			return job;
		}
		return mergeBatchFile(job, event.index, event.file);
	}
	if (event.type === "job") {
		const incomingStatus = typeof event.status === "string" && event.status !== "" ? event.status : job.status;
		if (JOB_TERMINAL_STATUSES.has(job.status) && incomingStatus === "running") return job;
		if (incomingStatus === job.status && !isPlainObject(event.counts)) return job;
		const counts = isPlainObject(event.counts) ? { ...event.counts } : job.counts;
		return { ...job, status: incomingStatus, counts };
	}
	return job;
}

/**
 * 差异摘要：统计来自引擎的 `stats`，不在这里重算（重算会与对照台漂移）。
 *
 * `summary` 用与对照台同一字形：`+新增 −删除 ~改写`（U+2212）。
 */
function batchDiffSummary(diff) {
	const source = isPlainObject(diff) ? diff : {};
	const stats = isPlainObject(source.stats) ? source.stats : {};
	const added = nonNegativeInt(stats.added);
	const removed = nonNegativeInt(stats.removed);
	const changed = nonNegativeInt(stats.changed);
	const rows = Array.isArray(source.rows) ? source.rows : [];
	const changes = rows.filter(
		(row) => isPlainObject(row) && (row.kind === "insert" || row.kind === "delete" || row.kind === "change"),
	).length;
	const identical = source.identical === true;
	return {
		identical,
		truncated: source.truncated === true,
		truncatedReason: typeof source.truncatedReason === "string" ? source.truncatedReason : null,
		added,
		removed,
		changed,
		rowCount: rows.length,
		changes,
		summary: identical ? "没有差异" : `+${added} −${removed} ~${changed}`,
	};
}

/** 差异行的容器类名：三态 + equal 各一个修饰类，未知 kind 只给基础类。 */
function diffRowClass(kind) {
	return DIFF_ROW_KINDS.has(kind) ? `batch-diff-row batch-diff-row-${kind}` : "batch-diff-row";
}

/**
 * 从 diff 的左侧片段重建原文预览（不新增 IPC 字段，也不改变公开状态）。
 *
 * 只拼 `equal / change / delete` 行的 `left` 片段；`insert` 是新增内容不属原文。
 * 原文完全相同（rows 为空）或没有 diff 时返回空串，界面据此不显示「原文」标签。
 */
function originalTextFromDiff(diff) {
	if (!isPlainObject(diff) || !Array.isArray(diff.rows) || diff.rows.length === 0) return "";
	const lines = [];
	for (const row of diff.rows) {
		if (!isPlainObject(row) || row.kind === "insert") continue;
		const segments = Array.isArray(row.left) ? row.left : [];
		lines.push(
			segments
				.map((segment) => (isPlainObject(segment) && typeof segment.text === "string" ? segment.text : ""))
				.join(""),
		);
	}
	return lines.join("\n");
}

export {
	BATCH_MAX_FILES,
	BATCH_MIN_FILES,
	BATCH_MODES,
	BATCH_STATUS_LABELS,
	BATCH_STATUS_TONES,
	BATCH_TRUNCATED_TEXTS,
	BATCH_TYPE_FILTERS,
	applyBatchEvent,
	batchDiffSummary,
	batchFileKind,
	batchFileTypeLabel,
	batchProgress,
	batchStatusLabel,
	batchStatusTone,
	batchTruncatedText,
	canStartBatch,
	diffRowClass,
	filterBatchFiles,
	formatBatchCountsText,
	formatBatchFileSize,
	mergeBatchFile,
	originalTextFromDiff,
};
