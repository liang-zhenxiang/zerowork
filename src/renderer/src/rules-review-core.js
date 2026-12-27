/**
 * 文档审阅规则台的界面侧纯逻辑（#784）：步骤、文件筛选、规则包草稿校验、
 * 严重级别 / 核对状态 / 文档状态文案、发现计数与筛选、作业进度 / 事件归并、
 * 报告导出摘要。
 *
 * 与 `rules-review-core.js`（daemon 的 `review-core.js`）同口径：规则 id、
 * 严重级别、长度上限与校验失败文案保持一致，避免界面能保存、daemon 却拒绝。
 * `RulesReviewView` 只负责摆位置与接线。
 */

const RULES_REVIEW_STEPS = Object.freeze([
	{ id: 1, label: "选文档与规则包" },
	{ id: 2, label: "确认并运行" },
	{ id: 3, label: "审阅与导出" },
]);

const RULES_REVIEW_MIN_FILES = 1;

const RULES_REVIEW_MAX_FILES = 20;

const RULES_REVIEW_MAX_RULES = 30;

const RULES_REVIEW_MAX_RULE_ID_LENGTH = 24;

const RULES_REVIEW_MAX_RULE_TITLE = 60;

const RULES_REVIEW_MAX_RULE_INSTRUCTION = 500;

const RULES_REVIEW_MAX_RULESET_NAME = 60;

const RULES_REVIEW_MAX_RULESET_DESCRIPTION = 200;

const RULES_REVIEW_MAX_INSTRUCTION = 2000;

const RULES_REVIEW_RULE_ID_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const RULES_REVIEW_SEVERITIES = Object.freeze([
	{ id: "high", label: "高", tone: "error" },
	{ id: "medium", label: "中", tone: "warn" },
	{ id: "low", label: "低", tone: "muted" },
]);

const RULES_REVIEW_SEVERITY_META = Object.freeze({
	high: { label: "高", tone: "error" },
	medium: { label: "中", tone: "warn" },
	low: { label: "低", tone: "muted" },
});

const RULES_REVIEW_FINDING_STATUS_META = Object.freeze({
	verified: { label: "已核对", tone: "ok" },
	unverified: { label: "待核对", tone: "warn" },
});

const RULES_REVIEW_FILE_STATUS_META = Object.freeze({
	queued: { label: "排队", tone: "muted" },
	running: { label: "审阅中", tone: "running" },
	done: { label: "完成", tone: "ok" },
	failed: { label: "失败", tone: "error" },
	cancelled: { label: "已取消", tone: "muted" },
});

const RULES_REVIEW_TYPE_FILTERS = Object.freeze([
	{ id: "all", label: "全部" },
	{ id: "pdf", label: "PDF" },
	{ id: "word", label: "Word" },
	{ id: "text", label: "文本" },
]);

const RULES_REVIEW_FINDING_FILTERS = Object.freeze([
	{ id: "all", label: "全部" },
	{ id: "accepted", label: "已采纳" },
	{ id: "ignored", label: "已忽略" },
]);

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
function rulesReviewFileKind(value) {
	const ext = extensionOf(value);
	if (ext === ".pdf") return "pdf";
	if (ext === ".docx") return "word";
	if (ext === ".md" || ext === ".markdown") return "markdown";
	if (ext === ".txt") return "text";
	return "other";
}

function rulesReviewFileTypeLabel(value) {
	const kind = rulesReviewFileKind(value);
	if (kind === "pdf") return "PDF";
	if (kind === "word") return "Word";
	if (kind === "markdown") return "Markdown";
	if (kind === "text") return "文本";
	return "文档";
}

/** 文件筛选：搜索名称 / 路径 / 目录，类型筛选把 md / markdown / txt 归到「文本」。 */
function filterRulesReviewFiles(files, options = {}) {
	const list = Array.isArray(files) ? files : [];
	const source = isPlainObject(options) ? options : {};
	const q = typeof source.query === "string" ? source.query.trim().toLowerCase() : "";
	const typeFilter = typeof source.typeFilter === "string" ? source.typeFilter : "all";
	return list.filter((file) => {
		if (!isPlainObject(file)) return false;
		const kind = rulesReviewFileKind(file);
		if (typeFilter === "pdf" && kind !== "pdf") return false;
		if (typeFilter === "word" && kind !== "word") return false;
		if (typeFilter === "text" && kind !== "markdown" && kind !== "text") return false;
		if (q === "") return true;
		const haystack = `${stringValue(file.name)} ${stringValue(file.path)} ${stringValue(file.dir)}`.toLowerCase();
		return haystack.includes(q);
	});
}

function formatRulesReviewBytes(bytes) {
	const value = typeof bytes === "number" && Number.isFinite(bytes) && bytes >= 0 ? bytes : -1;
	if (value < 0) return "—";
	if (value < 1024) return `${Math.round(value)} B`;
	if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
	return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function severityMeta(severity) {
	return RULES_REVIEW_SEVERITY_META[typeof severity === "string" ? severity : ""] ?? RULES_REVIEW_SEVERITY_META.medium;
}

function severityLabel(severity) {
	return severityMeta(severity).label;
}

function severityTone(severity) {
	return severityMeta(severity).tone;
}

function findingStatusMeta(status) {
	return (
		RULES_REVIEW_FINDING_STATUS_META[typeof status === "string" ? status : ""] ??
		RULES_REVIEW_FINDING_STATUS_META.unverified
	);
}

function findingStatusLabel(status) {
	return findingStatusMeta(status).label;
}

function findingStatusTone(status) {
	return findingStatusMeta(status).tone;
}

function fileStatusMeta(status) {
	return RULES_REVIEW_FILE_STATUS_META[typeof status === "string" ? status : ""] ?? RULES_REVIEW_FILE_STATUS_META.queued;
}

function fileStatusLabel(status) {
	return fileStatusMeta(status).label;
}

function fileStatusTone(status) {
	return fileStatusMeta(status).tone;
}

function reviewRuleLabel(rule) {
	if (!isPlainObject(rule)) return "未命名规则";
	const title = stringValue(rule.title).trim();
	return title !== "" ? title : stringValue(rule.id) || "未命名规则";
}

/** 规则包卡片上的规则芯片：最多 max 个，其余给「+N」。 */
function ruleChips(rules, max = 4) {
	const list = Array.isArray(rules) ? rules.filter((rule) => isPlainObject(rule)) : [];
	const limit = Number.isInteger(max) && max > 0 ? max : 4;
	const labels = list.slice(0, limit).map((rule) => reviewRuleLabel(rule));
	return { labels, extra: Math.max(0, list.length - labels.length) };
}

function newRuleDraft(overrides = {}) {
	const source = isPlainObject(overrides) ? overrides : {};
	return {
		id: stringValue(source.id),
		title: stringValue(source.title),
		severity: RULES_REVIEW_SEVERITY_META[source.severity] === undefined ? "medium" : source.severity,
		instruction: stringValue(source.instruction),
	};
}

function newRulesetDraft() {
	return {
		mode: "new",
		id: "",
		name: "",
		description: "",
		instruction: "",
		rules: [newRuleDraft()],
	};
}

function rulesetToDraft(ruleset) {
	const source = isPlainObject(ruleset) ? ruleset : {};
	const rules = Array.isArray(source.rules) ? source.rules.filter((rule) => isPlainObject(rule)) : [];
	return {
		mode: "edit",
		id: stringValue(source.id),
		name: stringValue(source.name),
		description: stringValue(source.description),
		instruction: stringValue(source.instruction),
		rules: rules.length > 0 ? rules.map((rule) => newRuleDraft(rule)) : [newRuleDraft()],
	};
}

/** 内置示例只是草稿来源：保存时由 daemon 生成新 id。 */
function sampleToDraft(sample) {
	const source = isPlainObject(sample) ? sample : {};
	const rules = Array.isArray(source.rules) ? source.rules.filter((rule) => isPlainObject(rule)) : [];
	return {
		mode: "new",
		id: "",
		name: stringValue(source.name),
		description: stringValue(source.description),
		instruction: stringValue(source.instruction),
		rules: rules.map((rule) => newRuleDraft(rule)),
	};
}

/**
 * 校验规则包草稿（与 daemon `normalizeReviewRuleset` 同口径）。
 * 规则级错误带 `ruleIndex`，界面据此在该行就地提示。
 */
function validateRulesetDraft(draft) {
	const source = isPlainObject(draft) ? draft : {};
	const name = stringValue(source.name).trim();
	if (name === "") return { ok: false, message: "请填写规则包名称" };
	if (name.length > RULES_REVIEW_MAX_RULESET_NAME) {
		return { ok: false, message: `规则包名称超过 ${RULES_REVIEW_MAX_RULESET_NAME} 字符` };
	}
	const description = stringValue(source.description).trim();
	if (description.length > RULES_REVIEW_MAX_RULESET_DESCRIPTION) {
		return { ok: false, message: `规则包描述超过 ${RULES_REVIEW_MAX_RULESET_DESCRIPTION} 字符` };
	}
	const instruction = stringValue(source.instruction).trim();
	if (instruction.length > RULES_REVIEW_MAX_INSTRUCTION) {
		return { ok: false, message: `补充说明超过 ${RULES_REVIEW_MAX_INSTRUCTION} 字符` };
	}
	const rulesInput = Array.isArray(source.rules) ? source.rules : [];
	if (rulesInput.length === 0) {
		return { ok: false, message: "至少需要 1 条审阅规则" };
	}
	if (rulesInput.length > RULES_REVIEW_MAX_RULES) {
		return { ok: false, message: `审阅规则最多 ${RULES_REVIEW_MAX_RULES} 条（当前 ${rulesInput.length} 条）` };
	}
	const rules = [];
	const seen = new Set();
	for (let index = 0; index < rulesInput.length; index += 1) {
		const item = rulesInput[index];
		if (!isPlainObject(item)) {
			return { ok: false, message: `第 ${index + 1} 条规则必须是对象`, ruleIndex: index };
		}
		const id = stringValue(item.id).trim();
		if (id.length === 0 || id.length > RULES_REVIEW_MAX_RULE_ID_LENGTH || !RULES_REVIEW_RULE_ID_RE.test(id)) {
			return {
				ok: false,
				message: `第 ${index + 1} 条规则的 id 不合法（收到 ${JSON.stringify(item.id ?? "")}）：只能由英文字母、数字与下划线组成，不能以数字开头，最长 ${RULES_REVIEW_MAX_RULE_ID_LENGTH} 字符`,
				ruleIndex: index,
			};
		}
		if (item.title !== undefined && typeof item.title !== "string") {
			return { ok: false, message: `规则「${id}」的标题必须是字符串`, ruleIndex: index };
		}
		const title = stringValue(item.title).trim();
		if (title.length > RULES_REVIEW_MAX_RULE_TITLE) {
			return { ok: false, message: `规则「${id}」的标题超过 ${RULES_REVIEW_MAX_RULE_TITLE} 字符`, ruleIndex: index };
		}
		if (item.severity !== undefined && typeof item.severity !== "string") {
			return { ok: false, message: `规则「${id}」的严重级别必须是字符串`, ruleIndex: index };
		}
		const severity = stringValue(item.severity).trim() || "medium";
		if (RULES_REVIEW_SEVERITY_META[severity] === undefined) {
			return {
				ok: false,
				message: `规则「${id}」的严重级别不支持：${JSON.stringify(severity)}（可选：high / medium / low）`,
				ruleIndex: index,
			};
		}
		if (item.instruction !== undefined && typeof item.instruction !== "string") {
			return { ok: false, message: `规则「${id}」的审阅口径必须是字符串`, ruleIndex: index };
		}
		const ruleInstruction = stringValue(item.instruction).trim();
		if (ruleInstruction === "") {
			return { ok: false, message: `第 ${index + 1} 条规则「${id}」需要填写审阅口径`, ruleIndex: index };
		}
		if (ruleInstruction.length > RULES_REVIEW_MAX_RULE_INSTRUCTION) {
			return {
				ok: false,
				message: `规则「${id}」的审阅口径超过 ${RULES_REVIEW_MAX_RULE_INSTRUCTION} 字符`,
				ruleIndex: index,
			};
		}
		if (seen.has(id)) {
			return { ok: false, message: `规则 id「${id}」重复声明（第 ${index + 1} 条）`, ruleIndex: index };
		}
		seen.add(id);
		rules.push({ id, title, severity, instruction: ruleInstruction });
	}
	const payload = { name, description, instruction, rules };
	const id = stringValue(source.id).trim();
	if (source.mode === "edit" && id !== "") payload.id = id;
	return { ok: true, payload };
}

function canProceedStep1(options = {}) {
	const source = isPlainObject(options) ? options : {};
	const selectedCount = Number.isInteger(source.selectedCount) && source.selectedCount >= 0 ? source.selectedCount : 0;
	if (selectedCount < RULES_REVIEW_MIN_FILES) {
		return { ok: false, message: `至少选择 ${RULES_REVIEW_MIN_FILES} 份文档` };
	}
	if (selectedCount > RULES_REVIEW_MAX_FILES) {
		return { ok: false, message: `最多选择 ${RULES_REVIEW_MAX_FILES} 份文档（当前 ${selectedCount} 份）` };
	}
	const ruleset = source.ruleset;
	if (!isPlainObject(ruleset) || stringValue(ruleset.name).trim() === "") {
		return { ok: false, message: "请先选择一个审阅规则包（可套用示例或新建规则包）" };
	}
	if (!Array.isArray(ruleset.rules) || ruleset.rules.length === 0) {
		return { ok: false, message: "当前规则包没有规则，请编辑规则包后再继续" };
	}
	return { ok: true };
}

function rulesReviewSelectionSummary(options = {}) {
	const source = isPlainObject(options) ? options : {};
	const selectedCount = Number.isInteger(source.selectedCount) && source.selectedCount >= 0 ? source.selectedCount : 0;
	const ruleset = isPlainObject(source.ruleset) ? source.ruleset : undefined;
	const ruleCount = ruleset !== undefined && Array.isArray(ruleset.rules) ? ruleset.rules.length : 0;
	const name =
		ruleset !== undefined && stringValue(ruleset.name).trim() !== "" ? ruleset.name.trim() : "未选择规则包";
	return `已选 ${selectedCount} 份文档 · ${name} · ${ruleCount} 条规则`;
}

function findingCounts(findings) {
	const counts = { total: 0, verified: 0, unverified: 0, accepted: 0, ignored: 0 };
	if (!Array.isArray(findings)) return counts;
	for (const finding of findings) {
		if (!isPlainObject(finding)) continue;
		counts.total += 1;
		if (finding.status === "verified") counts.verified += 1;
		else counts.unverified += 1;
		if (finding.included !== false) counts.accepted += 1;
		else counts.ignored += 1;
	}
	return counts;
}

/** 按全部 / 已采纳 / 已忽略筛选发现。 */
function filterFindings(findings, filter) {
	const list = Array.isArray(findings) ? findings.filter((finding) => isPlainObject(finding)) : [];
	if (filter === "accepted") return list.filter((finding) => finding.included !== false);
	if (filter === "ignored") return list.filter((finding) => finding.included === false);
	return list;
}

function formatRulesReviewFileCounts(counts) {
	const source = isPlainObject(counts) ? counts : {};
	const pick = (key) => (Number.isInteger(source[key]) ? source[key] : 0);
	return `文档：完成 ${pick("done")} · 失败 ${pick("failed")} · 已取消 ${pick("cancelled")}`;
}

function formatRulesReviewFindingCounts(counts) {
	const source = isPlainObject(counts) ? counts : {};
	const pick = (key) => (Number.isInteger(source[key]) ? source[key] : 0);
	const accepted = pick("accepted");
	const ignored = pick("ignored");
	const total = Number.isInteger(source.total) && source.total >= 0 ? source.total : accepted + ignored;
	return `发现 ${total}（已采纳 ${accepted} · 已忽略 ${ignored}） · 引文：已核对 ${pick("verified")} · 待核对 ${pick("unverified")}`;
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
		return `正在审阅第 ${Math.min(counts.total, processed + 1)} / ${counts.total} 份文档`;
	}
	if (job.status === "cancelled") {
		return `已取消：完成 ${counts.done} / ${counts.total} 份${counts.failed > 0 ? `，${counts.failed} 份失败` : ""}`;
	}
	return `已完成 ${counts.done} / ${counts.total} 份文档${counts.failed > 0 ? `，${counts.failed} 份失败` : ""}`;
}

/**
 * 事件归并：只认当前 jobId；终态不回退（作业已 done / cancelled 后迟到的 running /
 * 相反终态不覆盖；文件已 done / failed / cancelled 后迟到的 queued / running 不覆盖）。
 */
function applyRulesReviewEvent(job, event) {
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

function rulesReviewExportSummary(result) {
	if (!isPlainObject(result) || result.ok !== true) return "";
	const path = stringValue(result.relPath) || stringValue(result.fileName) || "审阅报告";
	const documents = Number.isInteger(result.documents) ? result.documents : 0;
	const findings = Number.isInteger(result.findings) ? result.findings : 0;
	return `已导出：${path}（${documents} 份文档，${findings} 条已采纳发现，${formatRulesReviewBytes(result.bytes)}）`;
}

export {
	RULES_REVIEW_FILE_STATUS_META,
	RULES_REVIEW_FINDING_FILTERS,
	RULES_REVIEW_FINDING_STATUS_META,
	RULES_REVIEW_MAX_FILES,
	RULES_REVIEW_MAX_INSTRUCTION,
	RULES_REVIEW_MAX_RULE_ID_LENGTH,
	RULES_REVIEW_MAX_RULE_INSTRUCTION,
	RULES_REVIEW_MAX_RULE_TITLE,
	RULES_REVIEW_MAX_RULES,
	RULES_REVIEW_MAX_RULESET_DESCRIPTION,
	RULES_REVIEW_MAX_RULESET_NAME,
	RULES_REVIEW_MIN_FILES,
	RULES_REVIEW_RULE_ID_RE,
	RULES_REVIEW_SEVERITIES,
	RULES_REVIEW_SEVERITY_META,
	RULES_REVIEW_STEPS,
	RULES_REVIEW_TYPE_FILTERS,
	applyRulesReviewEvent,
	canProceedStep1,
	fileStatusLabel,
	fileStatusMeta,
	fileStatusTone,
	filterFindings,
	filterRulesReviewFiles,
	findingCounts,
	findingStatusLabel,
	findingStatusMeta,
	findingStatusTone,
	formatRulesReviewBytes,
	formatRulesReviewFileCounts,
	formatRulesReviewFindingCounts,
	jobProgressPercent,
	jobSummaryText,
	newRuleDraft,
	newRulesetDraft,
	reviewRuleLabel,
	ruleChips,
	rulesReviewExportSummary,
	rulesReviewFileKind,
	rulesReviewFileTypeLabel,
	rulesReviewSelectionSummary,
	rulesetToDraft,
	sampleToDraft,
	severityLabel,
	severityMeta,
	severityTone,
	validateRulesetDraft,
};
