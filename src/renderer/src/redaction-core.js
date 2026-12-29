/**
 * 脱敏工作台的界面侧纯逻辑（#799）：步骤、类别元数据、文件筛选、方案草稿校验、
 * 命中计数 / 筛选、作业进度与事件归并、导出摘要。
 *
 * 与 daemon 的 `redaction-core.js` / `redaction-runner.js` 同口径：类别标签、
 * 替换 token、方案字段上限与校验文案保持一致，避免界面能保存而 daemon 拒绝。
 * `RedactionDeskView` 只负责摆位置与接线。
 */

const REDACTION_STEPS = Object.freeze([
	{ id: 1, label: "选文档与方案" },
	{ id: 2, label: "确认并扫描" },
	{ id: 3, label: "核对与导出" },
]);

const REDACTION_MIN_FILES = 1;

const REDACTION_MAX_FILES = 20;

const REDACTION_MAX_PROFILE_NAME = 60;

const REDACTION_MAX_PROFILE_DESCRIPTION = 200;

const REDACTION_MAX_CUSTOM_TERMS = 50;

const REDACTION_MIN_CUSTOM_TERM_CHARS = 2;

const REDACTION_MAX_CUSTOM_TERM_CHARS = 50;

const REDACTION_CATEGORY_META = Object.freeze([
	Object.freeze({ id: "email", label: "邮箱", token: "[邮箱]", description: "邮箱地址" }),
	Object.freeze({ id: "phone", label: "手机号", token: "[手机号]", description: "中国大陆 11 位手机号" }),
	Object.freeze({ id: "id_card", label: "身份证号", token: "[身份证号]", description: "18 位居民身份证号（校验码验证）" }),
	Object.freeze({ id: "bank_card", label: "银行卡号", token: "[银行卡号]", description: "16–19 位银行卡号（Luhn 校验）" }),
	Object.freeze({ id: "ip", label: "IP 地址", token: "[IP地址]", description: "IPv4 地址" }),
	Object.freeze({ id: "url", label: "网址", token: "[网址]", description: "http / https 网址" }),
]);

const REDACTION_CATEGORY_MAP = Object.freeze(
	Object.fromEntries(REDACTION_CATEGORY_META.map((item) => [item.id, item])),
);

const REDACTION_CUSTOM_META = Object.freeze({
	id: "custom",
	label: "自定义词",
	token: "[自定义词]",
	description: "用户添加的字面敏感词",
});

const REDACTION_TYPE_FILTERS = Object.freeze([
	{ id: "all", label: "全部" },
	{ id: "word", label: "Word" },
	{ id: "markdown", label: "Markdown" },
	{ id: "text", label: "文本" },
]);

const REDACTION_ACTION_FILTERS = Object.freeze([
	{ id: "all", label: "全部" },
	{ id: "redact", label: "将脱敏" },
	{ id: "keep", label: "已保留" },
]);

const REDACTION_FILE_STATUS_META = Object.freeze({
	queued: { label: "排队", tone: "muted" },
	running: { label: "扫描中", tone: "running" },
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

function redactionFileKind(value) {
	const ext = extensionOf(value);
	if (ext === ".docx") return "word";
	if (ext === ".md" || ext === ".markdown") return "markdown";
	if (ext === ".txt") return "text";
	return "other";
}

function redactionFileTypeLabel(value) {
	const kind = redactionFileKind(value);
	if (kind === "word") return "Word";
	if (kind === "markdown") return "Markdown";
	if (kind === "text") return "文本";
	return "文档";
}

function filterRedactionFiles(files, options = {}) {
	const list = Array.isArray(files) ? files : [];
	const source = isPlainObject(options) ? options : {};
	const q = typeof source.query === "string" ? source.query.trim().toLowerCase() : "";
	const typeFilter = typeof source.typeFilter === "string" ? source.typeFilter : "all";
	return list.filter((file) => {
		if (!isPlainObject(file)) return false;
		const kind = redactionFileKind(file);
		if (typeFilter === "word" && kind !== "word") return false;
		if (typeFilter === "markdown" && kind !== "markdown") return false;
		if (typeFilter === "text" && kind !== "text") return false;
		if (q === "") return true;
		const haystack = `${stringValue(file.name)} ${stringValue(file.path)} ${stringValue(file.dir)}`.toLowerCase();
		return haystack.includes(q);
	});
}

function formatRedactionBytes(bytes) {
	const value = typeof bytes === "number" && Number.isFinite(bytes) && bytes >= 0 ? bytes : -1;
	if (value < 0) return "—";
	if (value < 1024) return `${Math.round(value)} B`;
	if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
	return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function categoryMeta(category) {
	if (category === "custom") return REDACTION_CUSTOM_META;
	return REDACTION_CATEGORY_MAP[typeof category === "string" ? category : ""] ?? REDACTION_CUSTOM_META;
}

function categoryLabel(category) {
	return categoryMeta(category).label;
}

function categoryToken(category) {
	return categoryMeta(category).token;
}

function actionLabel(action) {
	return action === "keep" ? "已保留" : "将脱敏";
}

function actionButtonLabel(action) {
	return action === "keep" ? "保留" : "脱敏";
}

function activeActionLabel(action) {
	return action === "keep" ? "✓ 已保留原文" : "✓ 将脱敏";
}

function fileStatusMeta(status) {
	return REDACTION_FILE_STATUS_META[typeof status === "string" ? status : ""] ?? REDACTION_FILE_STATUS_META.queued;
}

function fileStatusLabel(status) {
	return fileStatusMeta(status).label;
}

function fileStatusTone(status) {
	return fileStatusMeta(status).tone;
}

function newProfileDraft() {
	return {
		mode: "new",
		id: "",
		name: "",
		description: "",
		categories: ["email", "phone", "id_card", "bank_card"],
		customTerms: [],
	};
}

function profileToDraft(profile) {
	const source = isPlainObject(profile) ? profile : {};
	const categories = Array.isArray(source.categories)
		? source.categories.filter((id) => REDACTION_CATEGORY_MAP[id] !== undefined)
		: [];
	const customTerms = Array.isArray(source.customTerms)
		? source.customTerms.filter((term) => typeof term === "string")
		: [];
	return {
		mode: "edit",
		id: stringValue(source.id),
		name: stringValue(source.name),
		description: stringValue(source.description),
		categories,
		customTerms,
	};
}

function sampleToDraft(sample) {
	const source = isPlainObject(sample) ? sample : {};
	const categories = Array.isArray(source.categories)
		? source.categories.filter((id) => REDACTION_CATEGORY_MAP[id] !== undefined)
		: [];
	const customTerms = Array.isArray(source.customTerms)
		? source.customTerms.filter((term) => typeof term === "string")
		: [];
	return {
		mode: "new",
		id: "",
		name: stringValue(source.name),
		description: stringValue(source.description),
		categories,
		customTerms,
	};
}

function validateProfileDraft(draft) {
	const source = isPlainObject(draft) ? draft : {};
	const name = stringValue(source.name).trim();
	if (name === "") return { ok: false, message: "请填写方案名称" };
	if (name.length > REDACTION_MAX_PROFILE_NAME) {
		return { ok: false, message: `方案名称超过 ${REDACTION_MAX_PROFILE_NAME} 字符` };
	}
	const description = stringValue(source.description).trim();
	if (description.length > REDACTION_MAX_PROFILE_DESCRIPTION) {
		return { ok: false, message: `方案描述超过 ${REDACTION_MAX_PROFILE_DESCRIPTION} 字符` };
	}
	const categoriesInput = Array.isArray(source.categories) ? source.categories : [];
	if (categoriesInput.length > REDACTION_CATEGORY_META.length) {
		return { ok: false, message: `最多选择 ${REDACTION_CATEGORY_META.length} 个内置类别` };
	}
	const categories = [];
	for (const raw of categoriesInput) {
		if (REDACTION_CATEGORY_MAP[raw] === undefined) {
			return { ok: false, message: `不支持的脱敏类别：${JSON.stringify(raw ?? "")}` };
		}
		if (!categories.includes(raw)) categories.push(raw);
	}
	const termsInput = Array.isArray(source.customTerms) ? source.customTerms : [];
	const customTerms = [];
	const seen = new Set();
	for (let index = 0; index < termsInput.length; index += 1) {
		const raw = termsInput[index];
		if (typeof raw !== "string") return { ok: false, message: `第 ${index + 1} 个自定义词必须是字符串`, termIndex: index };
		if (raw.trim() === "") continue;
		const term = raw.trim();
		const chars = Array.from(term);
		if (chars.length < REDACTION_MIN_CUSTOM_TERM_CHARS) {
			return {
				ok: false,
				message: `第 ${index + 1} 个自定义词至少需要 ${REDACTION_MIN_CUSTOM_TERM_CHARS} 个字符`,
				termIndex: index,
			};
		}
		if (chars.length > REDACTION_MAX_CUSTOM_TERM_CHARS) {
			return {
				ok: false,
				message: `第 ${index + 1} 个自定义词超过 ${REDACTION_MAX_CUSTOM_TERM_CHARS} 字符`,
				termIndex: index,
			};
		}
		const key = term.toLowerCase();
		if (seen.has(key)) continue;
		if (customTerms.length >= REDACTION_MAX_CUSTOM_TERMS) {
			return { ok: false, message: `自定义词最多 ${REDACTION_MAX_CUSTOM_TERMS} 条` };
		}
		seen.add(key);
		customTerms.push(term);
	}
	if (categories.length === 0 && customTerms.length === 0) {
		return { ok: false, message: "至少选择 1 个内置类别或填写 1 个自定义词" };
	}
	const payload = { name, description, categories, customTerms };
	const id = stringValue(source.id).trim();
	if (source.mode === "edit" && id !== "") payload.id = id;
	return { ok: true, payload };
}

function canProceedStep1(options = {}) {
	const source = isPlainObject(options) ? options : {};
	const selectedCount = Number.isInteger(source.selectedCount) && source.selectedCount >= 0 ? source.selectedCount : 0;
	if (selectedCount < REDACTION_MIN_FILES) return { ok: false, message: "至少选择 1 份文档" };
	if (selectedCount > REDACTION_MAX_FILES) {
		return { ok: false, message: `最多选择 ${REDACTION_MAX_FILES} 份文档（当前 ${selectedCount} 份）` };
	}
	const profile = source.profile;
	if (!isPlainObject(profile) || stringValue(profile.name).trim() === "") {
		return { ok: false, message: "请先选择一个脱敏方案（可套用示例或新建方案）" };
	}
	const categories = Array.isArray(profile.categories) ? profile.categories.filter((id) => REDACTION_CATEGORY_MAP[id]) : [];
	const terms = Array.isArray(profile.customTerms) ? profile.customTerms.filter((term) => typeof term === "string" && term.trim() !== "") : [];
	if (categories.length === 0 && terms.length === 0) {
		return { ok: false, message: "当前方案没有类别或自定义词，请编辑后再继续" };
	}
	return { ok: true };
}

function selectionSummary(options = {}) {
	const source = isPlainObject(options) ? options : {};
	const selectedCount = Number.isInteger(source.selectedCount) && source.selectedCount >= 0 ? source.selectedCount : 0;
	const profile = isPlainObject(source.profile) ? source.profile : undefined;
	const categoryCount = profile !== undefined && Array.isArray(profile.categories) ? profile.categories.length : 0;
	const termCount = profile !== undefined && Array.isArray(profile.customTerms)
		? profile.customTerms.filter((term) => typeof term === "string" && term.trim() !== "").length
		: 0;
	const name = profile !== undefined && stringValue(profile.name).trim() !== "" ? profile.name.trim() : "未选择方案";
	return `已选 ${selectedCount} 份文档 · ${name} · ${categoryCount} 个类别 / ${termCount} 个自定义词`;
}

function hitCounts(hits) {
	const counts = { total: 0, redacted: 0, kept: 0, byCategory: {} };
	if (!Array.isArray(hits)) return counts;
	for (const hit of hits) {
		if (!isPlainObject(hit)) continue;
		counts.total += 1;
		if (hit.action === "keep") counts.kept += 1;
		else counts.redacted += 1;
		const category = typeof hit.category === "string" ? hit.category : "custom";
		counts.byCategory[category] = (counts.byCategory[category] ?? 0) + 1;
	}
	return counts;
}

function filterRedactionHits(hits, options = {}) {
	const list = Array.isArray(hits) ? hits.filter((hit) => isPlainObject(hit)) : [];
	const source = isPlainObject(options) ? options : {};
	const actionFilter = typeof source.actionFilter === "string" ? source.actionFilter : "all";
	const categoryFilter = typeof source.categoryFilter === "string" ? source.categoryFilter : "all";
	return list.filter((hit) => {
		const action = hit.action === "keep" ? "keep" : "redact";
		if (actionFilter !== "all" && action !== actionFilter) return false;
		if (categoryFilter !== "all" && hit.category !== categoryFilter) return false;
		return true;
	});
}

function formatHitCounts(counts) {
	const source = isPlainObject(counts) ? counts : {};
	const pick = (key) => (Number.isInteger(source[key]) ? source[key] : 0);
	return `命中：共 ${pick("total")} · 将脱敏 ${pick("redacted")} · 已保留 ${pick("kept")}`;
}

function jobCountsOf(job) {
	if (!isPlainObject(job) || !isPlainObject(job.counts)) {
		return { total: 0, queued: 0, running: 0, done: 0, failed: 0, cancelled: 0 };
	}
	const counts = job.counts;
	const pick = (key) => (Number.isInteger(counts[key]) ? counts[key] : 0);
	return {
		total: pick("total"),
		queued: pick("queued"),
		running: pick("running"),
		done: pick("done"),
		failed: pick("failed"),
		cancelled: pick("cancelled"),
	};
}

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
		return `正在扫描第 ${Math.min(counts.total, processed + 1)} / ${counts.total} 份文档`;
	}
	if (job.status === "cancelled") {
		return `已取消：完成 ${counts.done} / ${counts.total} 份${counts.failed > 0 ? `，${counts.failed} 份失败` : ""}`;
	}
	return `已完成 ${counts.done} / ${counts.total} 份文档${counts.failed > 0 ? `，${counts.failed} 份失败` : ""}`;
}

function applyRedactionEvent(job, event) {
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

function exportSummary(result) {
	if (!isPlainObject(result) || result.ok !== true) return "";
	const files = Array.isArray(result.files) ? result.files.filter((file) => isPlainObject(file)) : [];
	const documents = Number.isInteger(result.documents) ? result.documents : files.length;
	const redacted = Number.isInteger(result.redacted) ? result.redacted : 0;
	const bytes = typeof result.bytes === "number" ? result.bytes : files.reduce((sum, file) => sum + (typeof file.bytes === "number" ? file.bytes : 0), 0);
	let dir = "脱敏结果";
	const firstRel = files[0] && typeof files[0].relPath === "string" ? files[0].relPath : "";
	const slash = firstRel.lastIndexOf("/");
	if (slash > 0) dir = firstRel.slice(0, slash);
	return `已导出：${dir}/（${documents} 份文档，${redacted} 处已脱敏，${formatRedactionBytes(bytes)}）`;
}

export {
	REDACTION_ACTION_FILTERS,
	REDACTION_CATEGORY_META,
	REDACTION_CUSTOM_META,
	REDACTION_FILE_STATUS_META,
	REDACTION_MAX_CUSTOM_TERMS,
	REDACTION_MAX_CUSTOM_TERM_CHARS,
	REDACTION_MAX_FILES,
	REDACTION_MAX_PROFILE_DESCRIPTION,
	REDACTION_MAX_PROFILE_NAME,
	REDACTION_MIN_CUSTOM_TERM_CHARS,
	REDACTION_MIN_FILES,
	REDACTION_STEPS,
	REDACTION_TYPE_FILTERS,
	actionButtonLabel,
	actionLabel,
	activeActionLabel,
	applyRedactionEvent,
	canProceedStep1,
	categoryLabel,
	categoryMeta,
	categoryToken,
	exportSummary,
	fileStatusLabel,
	fileStatusMeta,
	fileStatusTone,
	filterRedactionFiles,
	filterRedactionHits,
	formatHitCounts,
	formatRedactionBytes,
	hitCounts,
	jobProgressPercent,
	jobSummaryText,
	newProfileDraft,
	profileToDraft,
	redactionFileKind,
	redactionFileTypeLabel,
	sampleToDraft,
	selectionSummary,
	validateProfileDraft,
};
