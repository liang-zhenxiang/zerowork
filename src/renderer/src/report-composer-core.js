/**
 * 成稿工作台的纯逻辑（#617）。
 *
 * 抽出来的理由与 `file-history-core.js` / `compare-view.js` 同一套：工作量在「哪一步
 * 可用、编辑后结构怎么变、哪些节缺来源、提示词长什么样」这些判断上，而不是 JSX。
 * 放在这里之后，单测可以逐条钉死；视图只负责摆位置与接线。
 *
 * 数据契约（父任务 design.md §2）：
 *   draft = { id, goal, template, sources[], sections[{ heading, points[{ text, sourceIds[] }] }], status }
 */

/** 工作台允许选择的扩展名（与 daemon 的 report-sources.js 同一清单）。 */
const REPORT_COMPOSER_EXTENSIONS = [".docx", ".xlsx", ".pptx", ".pdf", ".md", ".markdown", ".txt"];

/** 一次最多选几份资料（daemon 会再校验一次）。 */
const REPORT_COMPOSER_MAX_SOURCES = 5;

/** 三张模板卡：label 用于按钮，hint 说明适用场景。 */
const REPORT_TEMPLATES = [
	{ id: "brief", label: "简报", hint: "一页结论，适合快速同步" },
	{ id: "weekly", label: "周报", hint: "按进展 / 问题 / 下一步组织" },
	{ id: "analysis", label: "分析报告", hint: "结论先行，附数据与来源" },
];

function extensionOf(path) {
	const name = String(path).split(/[\\/]/u).pop() ?? "";
	const at = name.lastIndexOf(".");
	return at <= 0 ? "" : name.slice(at).toLowerCase();
}

function isReportSourcePath(path) {
	return REPORT_COMPOSER_EXTENSIONS.includes(extensionOf(path));
}

function fileNameOf(path) {
	const parts = String(path).split(/[\\/]/u);
	return parts[parts.length - 1] || String(path);
}

/** 绝对路径 → 工作区相对路径；不在工作区内时原样返回（daemon 还会再校验）。 */
function relativePath(cwd, path) {
	const root = String(cwd ?? "").replace(/[\\/]+$/u, "").replace(/\\/gu, "/");
	const target = String(path).replace(/\\/gu, "/");
	if (root === "") return target;
	return target.startsWith(`${root}/`) ? target.slice(root.length + 1) : target;
}

/** 草稿里的绝对来源路径 → 文件清单使用的相对路径（顺序不变）。 */
function relativeSourcePaths(cwd, sources) {
	return (Array.isArray(sources) ? sources : []).map((source) => relativePath(cwd, source.path));
}

/** 工作区文件清单 → 工作台可选清单（只留支持的扩展名，按路径排序）。 */
function selectableFiles(files) {
	const list = Array.isArray(files) ? files : [];
	return list
		.filter((path) => typeof path === "string" && isReportSourcePath(path))
		.map((path) => ({ path, name: fileNameOf(path), ext: extensionOf(path) }))
		.sort((a, b) => a.path.localeCompare(b.path, "zh-Hans-CN"));
}

/**
 * 点击一个文件：已选则移除，未选则追加；超过上限返回原数组与错误文案。
 * @returns {{ sources: string[], error?: string }}
 */
function toggleSource(sources, path) {
	const list = Array.isArray(sources) ? sources : [];
	if (list.includes(path)) {
		return { sources: list.filter((item) => item !== path) };
	}
	if (list.length >= REPORT_COMPOSER_MAX_SOURCES) {
		return { sources: list, error: `一次最多选择 ${REPORT_COMPOSER_MAX_SOURCES} 份资料` };
	}
	return { sources: [...list, path] };
}

function formatBytes(bytes) {
	if (!Number.isFinite(bytes) || bytes < 0) return "";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 「生成大纲」是否可用；不可用时给出原因（按钮旁边要能读出来）。 */
function outlineReadiness({ sources, goal, template, generating }) {
	if (generating === true) return { ready: false, reason: "正在生成大纲…" };
	if (!Array.isArray(sources) || sources.length === 0) return { ready: false, reason: "先选择至少一份资料" };
	if (sources.length > REPORT_COMPOSER_MAX_SOURCES) {
		return { ready: false, reason: `一次最多 ${REPORT_COMPOSER_MAX_SOURCES} 份资料` };
	}
	if (typeof goal !== "string" || goal.trim() === "") return { ready: false, reason: "先写一句话目标" };
	if (!REPORT_TEMPLATES.some((item) => item.id === template)) return { ready: false, reason: "选择一个模板" };
	return { ready: true, reason: "" };
}

/** 生成大纲的提示词：把目标、模板与来源路径写成模型能照着做的结构化消息。 */
function buildOutlinePrompt({ goal, template, sourcePaths }) {
	const paths = Array.isArray(sourcePaths) ? sourcePaths : [];
	const templateLabel = REPORT_TEMPLATES.find((item) => item.id === template)?.label ?? template;
	return [
		"请为下面的目标生成成稿大纲，并调用 report_draft 保存。",
		`目标：${String(goal).trim()}`,
		`模板：${templateLabel}（${template}）`,
		"只能用这些资料（按顺序编号，第一份是 s1）：",
		...paths.map((path, index) => `s${index + 1}：${path}`),
		"要求：先逐个 read_document 读取；每个要点至少引用一个真实来源 id；资料里没有的数字、结论、人名不要编造。",
	].join("\n");
}

/**
 * 轮询到的草稿是否是本次请求产生的。
 *
 * `knownIds` 是发起请求前已有的草稿 id 集合 —— 不能只按 goal 匹配：同一个目标
 * 连续生成两次时，旧草稿会先被看到，界面会以为新结果已经回来了。
 */
function draftMatchesRequest(draft, { goal, template, knownIds }) {
	if (draft === null || typeof draft !== "object") return false;
	if (Array.isArray(knownIds) && knownIds.includes(draft.id)) return false;
	return draft.goal === String(goal).trim() && draft.template === template;
}

function cloneSections(sections) {
	return (Array.isArray(sections) ? sections : []).map((section) => ({
		heading: section.heading,
		points: (section.points ?? []).map((point) => ({
			text: point.text,
			sourceIds: [...(point.sourceIds ?? [])],
			evidence: (Array.isArray(point.evidence) ? point.evidence : []).map((item) => ({
				sourceId: item.sourceId,
				quote: item.quote,
			})),
		})),
	}));
}

function moveSection(sections, index, delta) {
	const list = cloneSections(sections);
	const target = index + delta;
	if (index < 0 || index >= list.length || target < 0 || target >= list.length) return list;
	const [section] = list.splice(index, 1);
	list.splice(target, 0, section);
	return list;
}

function removeSection(sections, index) {
	const list = cloneSections(sections);
	if (index >= 0 && index < list.length) list.splice(index, 1);
	return list;
}

function setSectionHeading(sections, index, heading) {
	const list = cloneSections(sections);
	if (index >= 0 && index < list.length) list[index].heading = heading;
	return list;
}

function setPointText(sections, sectionIndex, pointIndex, text) {
	const list = cloneSections(sections);
	const point = list[sectionIndex]?.points?.[pointIndex];
	if (point !== undefined) point.text = text;
	return list;
}

function addPoint(sections, sectionIndex, sourceId) {
	const list = cloneSections(sections);
	const section = list[sectionIndex];
	if (section === undefined) return list;
	section.points.push({ text: "", sourceIds: sourceId === undefined ? [] : [sourceId], evidence: [] });
	return list;
}

function removePoint(sections, sectionIndex, pointIndex) {
	const list = cloneSections(sections);
	const section = list[sectionIndex];
	if (section !== undefined && pointIndex >= 0 && pointIndex < section.points.length) {
		section.points.splice(pointIndex, 1);
	}
	return list;
}

/** 给某个要点追加来源；已存在则不变。 */
function addPointSource(sections, sectionIndex, pointIndex, sourceId) {
	const list = cloneSections(sections);
	const point = list[sectionIndex]?.points?.[pointIndex];
	if (point !== undefined && sourceId !== undefined && !point.sourceIds.includes(sourceId)) {
		point.sourceIds.push(sourceId);
	}
	return list;
}

/** 从某个要点移除来源；至少留一个（由调用方禁用最后一个 chip 的移除）。 */
function removePointSource(sections, sectionIndex, pointIndex, sourceId) {
	const list = cloneSections(sections);
	const point = list[sectionIndex]?.points?.[pointIndex];
	if (point === undefined) return list;
	if (point.sourceIds.length <= 1) return list;
	point.sourceIds = point.sourceIds.filter((id) => id !== sourceId);
	return list;
}

/** 缺来源的节（标题）与空要点的位置，生成前汇总提醒。 */
function sectionWarnings(sections) {
	const warnings = [];
	(Array.isArray(sections) ? sections : []).forEach((section, sectionIndex) => {
		if (typeof section.heading !== "string" || section.heading.trim() === "") {
			warnings.push(`第 ${sectionIndex + 1} 节标题为空`);
		}
		if (!Array.isArray(section.points) || section.points.length === 0) {
			warnings.push(`第 ${sectionIndex + 1} 节没有要点`);
			return;
		}
		section.points.forEach((point, pointIndex) => {
			if (typeof point.text !== "string" || point.text.trim() === "") {
				warnings.push(`第 ${sectionIndex + 1} 节第 ${pointIndex + 1} 点文字为空`);
			}
			if (!Array.isArray(point.sourceIds) || point.sourceIds.length === 0) {
				warnings.push(`第 ${sectionIndex + 1} 节第 ${pointIndex + 1} 点没有来源`);
			}
		});
	});
	return warnings;
}

/** 草稿 → 可编辑结构（视图直接拿来渲染）。 */
function draftSections(draft) {
	return cloneSections(draft?.sections ?? []);
}

/** 生成成功后的 toast 文案。 */
function composeSuccessText(receipt) {
	const name = receipt?.path === undefined ? "文档" : fileNameOf(receipt.path);
	const sections = Number.isInteger(receipt?.sectionCount) ? receipt.sectionCount : 0;
	return sections > 0 ? `已生成「${name}」（${sections} 节）` : `已生成「${name}」`;
}

/** 大纲 sections → Markdown 文本（#768 第六十二轮…不对，#789 第六十四轮 F3）。
 *  「复制为 Markdown」用——Word 导出之外给一个零依赖的轻量出口。 */
export function sectionsToMarkdown(sections, goal) {
	const parts = [];
	if (typeof goal === "string" && goal.trim() !== "") parts.push(`> 目标：${goal.trim()}`);
	(Array.isArray(sections) ? sections : []).forEach((section) => {
		parts.push(`## ${typeof section?.heading === "string" && section.heading !== "" ? section.heading : "未命名小节"}`);
		(Array.isArray(section?.points) ? section.points : []).forEach((point) => {
			if (typeof point?.text === "string" && point.text.trim() !== "") parts.push(`- ${point.text}`);
			(Array.isArray(point?.evidence) ? point.evidence : []).forEach((evidence) => {
				if (typeof evidence?.text === "string" && evidence.text.trim() !== "") parts.push(`  > ${evidence.text}`);
			});
		});
	});
	return parts.join("\n");
}

export {
	REPORT_COMPOSER_EXTENSIONS,
	REPORT_COMPOSER_MAX_SOURCES,
	REPORT_TEMPLATES,
	addPoint,
	addPointSource,
	buildOutlinePrompt,
	cloneSections,
	buildPolishPrompt,
	composeSuccessText,
	draftMatchesRequest,
	draftSections,
	extensionOf,
	fileNameOf,
	formatBytes,
	isReportSourcePath,
	evidenceCountOf,
	evidenceStats,
	moveSection,
	outlineReadiness,
	polishReadiness,
	revisionArrived,
	removePoint,
	removePointSource,
	relativePath,
	relativeSourcePaths,
	removeSection,
	sectionWarnings,
	selectableFiles,
	setPointText,
	setSectionHeading,
	toggleSource,
	versionChoices,
};

/** 一个要点的证据条数。 */
function evidenceCountOf(point) {
	return Array.isArray(point?.evidence) ? point.evidence.length : 0;
}

/** 整个大纲的证据统计：总条数 + 缺证据的要点位置。 */
function evidenceStats(sections) {
	let total = 0;
	const missing = [];
	(Array.isArray(sections) ? sections : []).forEach((section, sectionIndex) => {
		(Array.isArray(section?.points) ? section.points : []).forEach((point, pointIndex) => {
			const count = evidenceCountOf(point);
			total += count;
			if (count === 0) missing.push({ sectionIndex, pointIndex });
		});
	});
	return { total, missing };
}

/** 打磨是否可用：旧版草稿没有证据、正在打磨、指令为空时都不可用。 */
function polishReadiness({ draft, instruction, polishing }) {
	if (draft === undefined) return { ready: false, reason: "先生成大纲" };
	if (draft.schemaVersion !== 2) return { ready: false, reason: "旧版草稿没有原文证据，请重新生成大纲" };
	if (polishing === true) return { ready: false, reason: "正在打磨…" };
	if (typeof instruction !== "string" || instruction.trim() === "") {
		return { ready: false, reason: "写下要怎么改，例如「把结论压缩成两条」" };
	}
	return { ready: true, reason: "" };
}

/** 打磨提示词：把当前大纲与指令一起交给模型，要求它调用 report_revise。 */
function buildPolishPrompt({ draft, instruction }) {
	const payload = {
		goal: draft.goal,
		template: draft.template,
		sections: draft.sections.map((section) => ({
			heading: section.heading,
			points: section.points.map((point) => ({
				text: point.text,
				sourceIds: point.sourceIds,
				evidence: point.evidence,
			})),
		})),
	};
	return [
		"请按下面的指令打磨成稿大纲，并调用 report_revise 保存为新版本。",
		`草稿 id：${draft.id}`,
		`当前版本：${draft.version}`,
		`打磨指令：${String(instruction).trim()}`,
		"要求：来源不能换；未要求改动的章节、要点与证据原样保留；每个要点继续带原文引文。",
		"当前大纲（JSON）：",
		JSON.stringify(payload),
	].join("\n");
}

/** 轮询到的草稿是否产生了新版本。 */
function revisionArrived(entry, { id, baseVersion }) {
	return entry !== null && typeof entry === "object" && entry.id === id && Number.isInteger(entry.version) && entry.version > baseVersion;
}

/** 版本选择器：当前版本 + 历史快照（最新在前）。 */
function versionChoices(draft) {
	if (draft === null || typeof draft !== "object") return [];
	const history = (Array.isArray(draft.versions) ? draft.versions : []).map((snapshot) => ({
		version: snapshot.version,
		label: `版本 ${snapshot.version}${snapshot.instruction === void 0 ? "" : ` · ${snapshot.instruction}`}`,
		current: false,
		sections: snapshot.sections,
		goal: snapshot.goal,
		template: snapshot.template,
	}));
	const current = {
		version: draft.version,
		label: `版本 ${draft.version}（当前）`,
		current: true,
		sections: draft.sections,
		goal: draft.goal,
		template: draft.template,
	};
	return [current, ...history.reverse()];
}
