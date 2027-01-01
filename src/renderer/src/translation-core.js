/**
 * 双语对照翻译台的界面侧纯逻辑（#818）：步骤、语言、文件筛选、术语表草稿校验、
 * 段落计数 / 筛选、作业进度与事件归并、导出摘要。
 *
 * 与 daemon 的 `translation-core.js` / `translation-runner.js` 同口径：语言代码、
 * 字段上限与校验文案保持一致，避免界面能保存而 daemon 拒绝。
 * `TranslationDeskView` 只负责摆位置与接线。
 */

const TRANSLATION_STEPS = Object.freeze([
	{ id: 1, label: "选文档与设置" },
	{ id: 2, label: "确认并翻译" },
	{ id: 3, label: "双语核对与导出" },
]);

const TRANSLATION_TARGET_LANGUAGES = Object.freeze([
	Object.freeze({ code: "zh-CN", label: "简体中文" }),
	Object.freeze({ code: "en", label: "English" }),
	Object.freeze({ code: "ja", label: "日本語" }),
	Object.freeze({ code: "ko", label: "한국어" }),
	Object.freeze({ code: "fr", label: "Français" }),
	Object.freeze({ code: "de", label: "Deutsch" }),
	Object.freeze({ code: "es", label: "Español" }),
]);

const TRANSLATION_SOURCE_LANGUAGES = Object.freeze([
	Object.freeze({ code: "auto", label: "自动识别" }),
	...TRANSLATION_TARGET_LANGUAGES,
]);

const TRANSLATION_MIN_FILES = 1;

const TRANSLATION_MAX_FILES = 10;

const TRANSLATION_MAX_GLOSSARY_NAME = 60;

const TRANSLATION_MAX_GLOSSARY_DESCRIPTION = 200;

const TRANSLATION_MAX_GLOSSARY_ENTRIES = 100;

const TRANSLATION_MAX_TERM_SOURCE_LENGTH = 60;

const TRANSLATION_MAX_TERM_TARGET_LENGTH = 60;

const TRANSLATION_MAX_INSTRUCTION = 1000;

const TRANSLATION_TYPE_FILTERS = Object.freeze([
	{ id: "all", label: "全部" },
	{ id: "word", label: "Word" },
	{ id: "markdown", label: "Markdown" },
	{ id: "text", label: "文本" },
]);

const TRANSLATION_PARAGRAPH_FILTERS = Object.freeze([
	{ id: "all", label: "全部" },
	{ id: "translated", label: "已翻译" },
	{ id: "missing", label: "未翻译" },
]);

const TRANSLATION_FILE_STATUS_META = Object.freeze({
	queued: { label: "排队", tone: "muted" },
	running: { label: "翻译中", tone: "running" },
	done: { label: "完成", tone: "ok" },
	failed: { label: "失败", tone: "error" },
	cancelled: { label: "已取消", tone: "muted" },
});

const TRANSLATION_PARAGRAPH_STATUS_META = Object.freeze({
	done: { label: "已翻译", tone: "ok" },
	missing: { label: "未翻译", tone: "warning" },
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

function translationFileKind(value) {
	const ext = extensionOf(value);
	if (ext === ".docx") return "word";
	if (ext === ".md" || ext === ".markdown") return "markdown";
	if (ext === ".txt") return "text";
	return "other";
}

function translationFileTypeLabel(value) {
	const kind = translationFileKind(value);
	if (kind === "word") return "Word";
	if (kind === "markdown") return "Markdown";
	if (kind === "text") return "文本";
	return "文档";
}

function filterTranslationFiles(files, options = {}) {
	const list = Array.isArray(files) ? files : [];
	const source = isPlainObject(options) ? options : {};
	const q = typeof source.query === "string" ? source.query.trim().toLowerCase() : "";
	const typeFilter = typeof source.typeFilter === "string" ? source.typeFilter : "all";
	return list.filter((file) => {
		if (!isPlainObject(file)) return false;
		const kind = translationFileKind(file);
		if (typeFilter === "word" && kind !== "word") return false;
		if (typeFilter === "markdown" && kind !== "markdown") return false;
		if (typeFilter === "text" && kind !== "text") return false;
		if (q === "") return true;
		const haystack = `${stringValue(file.name)} ${stringValue(file.path)} ${stringValue(file.dir)}`.toLowerCase();
		return haystack.includes(q);
	});
}

function formatTranslationBytes(bytes) {
	const value = typeof bytes === "number" && Number.isFinite(bytes) && bytes >= 0 ? bytes : -1;
	if (value < 0) return "—";
	if (value < 1024) return `${Math.round(value)} B`;
	if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
	return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function translationLanguageLabel(code) {
	if (typeof code !== "string") return "";
	if (code === "auto") return "自动识别";
	const found = TRANSLATION_TARGET_LANGUAGES.find((item) => item.code === code);
	return found === undefined ? code : found.label;
}

function isValidTargetLanguage(code) {
	return TRANSLATION_TARGET_LANGUAGES.some((item) => item.code === code);
}

function isValidSourceLanguage(code) {
	return TRANSLATION_SOURCE_LANGUAGES.some((item) => item.code === code);
}

function fileStatusMeta(status) {
	return TRANSLATION_FILE_STATUS_META[typeof status === "string" ? status : ""] ?? TRANSLATION_FILE_STATUS_META.queued;
}

function fileStatusLabel(status) {
	return fileStatusMeta(status).label;
}

function fileStatusTone(status) {
	return fileStatusMeta(status).tone;
}

function paragraphStatusMeta(status) {
	return TRANSLATION_PARAGRAPH_STATUS_META[typeof status === "string" ? status : ""] ?? TRANSLATION_PARAGRAPH_STATUS_META.missing;
}

function paragraphStatusLabel(status) {
	return paragraphStatusMeta(status).label;
}

function paragraphStatusTone(status) {
	return paragraphStatusMeta(status).tone;
}

/* ── 术语表草稿 ─────────────────────────────────────────────────── */

function blankEntry() {
	return { source: "", target: "" };
}

function newGlossaryDraft() {
	return {
		mode: "new",
		id: "",
		name: "",
		description: "",
		entries: [blankEntry()],
	};
}

function entriesOf(source) {
	const entries = Array.isArray(source.entries)
		? source.entries
				.filter((entry) => isPlainObject(entry))
				.map((entry) => ({
					source: stringValue(entry.source),
					target: stringValue(entry.target),
				}))
		: [];
	return entries.length > 0 ? entries : [blankEntry()];
}

function glossaryToDraft(glossary) {
	const source = isPlainObject(glossary) ? glossary : {};
	return {
		mode: "edit",
		id: stringValue(source.id),
		name: stringValue(source.name),
		description: stringValue(source.description),
		entries: entriesOf(source),
	};
}

function sampleToDraft(sample) {
	const source = isPlainObject(sample) ? sample : {};
	return {
		mode: "new",
		id: "",
		name: stringValue(source.name),
		description: stringValue(source.description),
		entries: entriesOf(source),
	};
}

function hasControlChar(text) {
	return /[\u0000-\u001f\u007f]/.test(text);
}

function validateGlossaryDraft(draft) {
	const source = isPlainObject(draft) ? draft : {};
	const name = stringValue(source.name).trim();
	if (name === "") return { ok: false, message: "请填写术语表名称" };
	if (name.length > TRANSLATION_MAX_GLOSSARY_NAME) {
		return { ok: false, message: `术语表名称超过 ${TRANSLATION_MAX_GLOSSARY_NAME} 字符` };
	}
	const description = stringValue(source.description).trim();
	if (description.length > TRANSLATION_MAX_GLOSSARY_DESCRIPTION) {
		return { ok: false, message: `术语表描述超过 ${TRANSLATION_MAX_GLOSSARY_DESCRIPTION} 字符` };
	}
	const entriesInput = Array.isArray(source.entries) ? source.entries : [];
	const entries = [];
	const seen = new Map();
	let blankRowCount = 0;
	for (let index = 0; index < entriesInput.length; index += 1) {
		const raw = isPlainObject(entriesInput[index]) ? entriesInput[index] : {};
		const original = stringValue(raw.source).trim();
		const translation = stringValue(raw.target).trim();
		if (original === "" && translation === "") {
			blankRowCount += 1;
			continue;
		}
		const rowLabel = `第 ${index + 1} 行`;
		if (original === "") return { ok: false, message: `${rowLabel}缺少原文词`, entryIndex: index };
		if (hasControlChar(original)) {
			return { ok: false, message: `${rowLabel}原文词不能包含换行或控制字符`, entryIndex: index };
		}
		if (original.length > TRANSLATION_MAX_TERM_SOURCE_LENGTH) {
			return {
				ok: false,
				message: `${rowLabel}原文词超过 ${TRANSLATION_MAX_TERM_SOURCE_LENGTH} 字符`,
				entryIndex: index,
			};
		}
		if (translation === "") return { ok: false, message: `${rowLabel}缺少译文词`, entryIndex: index };
		if (hasControlChar(translation)) {
			return { ok: false, message: `${rowLabel}译文词不能包含换行或控制字符`, entryIndex: index };
		}
		if (translation.length > TRANSLATION_MAX_TERM_TARGET_LENGTH) {
			return {
				ok: false,
				message: `${rowLabel}译文词超过 ${TRANSLATION_MAX_TERM_TARGET_LENGTH} 字符`,
				entryIndex: index,
			};
		}
		const key = original.toLowerCase();
		if (seen.has(key)) {
			return {
				ok: false,
				message: `${rowLabel}的原文词「${original}」与第 ${seen.get(key) + 1} 行重复`,
				entryIndex: index,
			};
		}
		seen.set(key, index);
		entries.push({ source: original, target: translation });
	}
	if (entries.length === 0) return { ok: false, message: "至少填写 1 条术语" };
	if (entries.length > TRANSLATION_MAX_GLOSSARY_ENTRIES) {
		return {
			ok: false,
			message: `术语表最多 ${TRANSLATION_MAX_GLOSSARY_ENTRIES} 条术语（当前 ${entries.length} 条）`,
		};
	}
	const payload = { name, description, entries };
	const id = stringValue(source.id).trim();
	if (source.mode === "edit" && id !== "") payload.id = id;
	return { ok: true, payload, blankRowCount };
}

function canProceedStep1(options = {}) {
	const source = isPlainObject(options) ? options : {};
	const selectedCount = Number.isInteger(source.selectedCount) && source.selectedCount >= 0 ? source.selectedCount : 0;
	if (selectedCount < TRANSLATION_MIN_FILES) return { ok: false, message: "至少选择 1 份文档" };
	if (selectedCount > TRANSLATION_MAX_FILES) {
		return { ok: false, message: `最多选择 ${TRANSLATION_MAX_FILES} 份文档（当前 ${selectedCount} 份）` };
	}
	if (!isValidTargetLanguage(source.targetLanguage)) {
		return { ok: false, message: "请选择目标语言" };
	}
	if (source.sourceLanguage !== undefined && !isValidSourceLanguage(source.sourceLanguage)) {
		return { ok: false, message: "源语言不受支持" };
	}
	const glossary = source.glossary;
	if (glossary !== undefined && glossary !== null) {
		const checked = validateGlossaryDraft(glossary);
		if (!checked.ok) {
			return { ok: false, message: `当前术语表不可用：${checked.message}` };
		}
	}
	return { ok: true };
}

function selectionSummary(options = {}) {
	const source = isPlainObject(options) ? options : {};
	const selectedCount = Number.isInteger(source.selectedCount) && source.selectedCount >= 0 ? source.selectedCount : 0;
	const targetLabel = isValidTargetLanguage(source.targetLanguage)
		? translationLanguageLabel(source.targetLanguage)
		: "未选择语言";
	const glossary = isPlainObject(source.glossary) ? source.glossary : undefined;
	const glossaryName =
		glossary !== undefined && stringValue(glossary.name).trim() !== ""
			? `${stringValue(glossary.name).trim()}（${Array.isArray(glossary.entries) ? glossary.entries.length : 0} 条）`
			: "未使用术语表";
	return `已选 ${selectedCount} 份文档 · 目标语言 ${targetLabel} · ${glossaryName}`;
}

function paragraphCounts(paragraphs) {
	const counts = { total: 0, translated: 0, missing: 0 };
	if (!Array.isArray(paragraphs)) return counts;
	for (const paragraph of paragraphs) {
		if (!isPlainObject(paragraph)) continue;
		counts.total += 1;
		if (paragraph.status === "done" && stringValue(paragraph.translation).trim() !== "") counts.translated += 1;
		else counts.missing += 1;
	}
	return counts;
}

function filterParagraphs(paragraphs, options = {}) {
	const list = Array.isArray(paragraphs) ? paragraphs.filter((item) => isPlainObject(item)) : [];
	const source = isPlainObject(options) ? options : {};
	const statusFilter = typeof source.statusFilter === "string" ? source.statusFilter : "all";
	if (statusFilter === "all") return list;
	if (statusFilter === "translated") {
		return list.filter((item) => item.status === "done" && stringValue(item.translation).trim() !== "");
	}
	if (statusFilter === "missing") {
		return list.filter((item) => !(item.status === "done" && stringValue(item.translation).trim() !== ""));
	}
	return list;
}

function formatParagraphCounts(counts) {
	const source = isPlainObject(counts) ? counts : {};
	const pick = (key) => (Number.isInteger(source[key]) ? source[key] : 0);
	return `段落：共 ${pick("total")} · 已翻译 ${pick("translated")} · 未翻译 ${pick("missing")}`;
}

function jobCountsOf(job) {
	const empty = {
		total: 0,
		queued: 0,
		running: 0,
		done: 0,
		failed: 0,
		cancelled: 0,
		paragraphs: { total: 0, translated: 0, missing: 0 },
	};
	if (!isPlainObject(job) || !isPlainObject(job.counts)) return empty;
	const counts = job.counts;
	const pick = (key) => (Number.isInteger(counts[key]) ? counts[key] : 0);
	const paragraphs = isPlainObject(counts.paragraphs) ? counts.paragraphs : {};
	const pickParagraph = (key) => (Number.isInteger(paragraphs[key]) ? paragraphs[key] : 0);
	return {
		total: pick("total"),
		queued: pick("queued"),
		running: pick("running"),
		done: pick("done"),
		failed: pick("failed"),
		cancelled: pick("cancelled"),
		paragraphs: {
			total: pickParagraph("total"),
			translated: pickParagraph("translated"),
			missing: pickParagraph("missing"),
		},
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
		return `正在翻译第 ${Math.min(counts.total, processed + 1)} / ${counts.total} 份文档`;
	}
	if (job.status === "cancelled") {
		return `已取消：完成 ${counts.done} / ${counts.total} 份${counts.failed > 0 ? `，${counts.failed} 份失败` : ""}`;
	}
	return `已完成 ${counts.done} / ${counts.total} 份文档${counts.failed > 0 ? `，${counts.failed} 份失败` : ""}`;
}

function applyTranslationEvent(job, event) {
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
	const translated = Number.isInteger(result.translated) ? result.translated : 0;
	const missing = Number.isInteger(result.missing) ? result.missing : 0;
	const bytes =
		typeof result.bytes === "number"
			? result.bytes
			: files.reduce((sum, file) => sum + (typeof file.bytes === "number" ? file.bytes : 0), 0);
	let dir = "双语结果";
	const firstRel = files[0] && typeof files[0].relPath === "string" ? files[0].relPath : "";
	const slash = firstRel.lastIndexOf("/");
	if (slash > 0) dir = firstRel.slice(0, slash);
	const missingText = missing > 0 ? `，${missing} 段未翻译` : "";
	return `已导出：${dir}/（${documents} 份文档，${translated} 段已翻译${missingText}，${formatTranslationBytes(bytes)}）`;
}

export {
	TRANSLATION_FILE_STATUS_META,
	TRANSLATION_MAX_FILES,
	TRANSLATION_MAX_GLOSSARY_DESCRIPTION,
	TRANSLATION_MAX_GLOSSARY_ENTRIES,
	TRANSLATION_MAX_GLOSSARY_NAME,
	TRANSLATION_MAX_INSTRUCTION,
	TRANSLATION_MAX_TERM_SOURCE_LENGTH,
	TRANSLATION_MAX_TERM_TARGET_LENGTH,
	TRANSLATION_MIN_FILES,
	TRANSLATION_PARAGRAPH_FILTERS,
	TRANSLATION_PARAGRAPH_STATUS_META,
	TRANSLATION_SOURCE_LANGUAGES,
	TRANSLATION_STEPS,
	TRANSLATION_TARGET_LANGUAGES,
	TRANSLATION_TYPE_FILTERS,
	applyTranslationEvent,
	canProceedStep1,
	exportSummary,
	fileStatusLabel,
	fileStatusMeta,
	fileStatusTone,
	filterParagraphs,
	filterTranslationFiles,
	formatParagraphCounts,
	formatTranslationBytes,
	glossaryToDraft,
	jobProgressPercent,
	jobSummaryText,
	newGlossaryDraft,
	paragraphCounts,
	paragraphStatusLabel,
	paragraphStatusMeta,
	paragraphStatusTone,
	sampleToDraft,
	selectionSummary,
	translationFileKind,
	translationFileTypeLabel,
	translationLanguageLabel,
	validateGlossaryDraft,
};
