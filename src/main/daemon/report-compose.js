/**
 * 成稿合成（#618）：把用户确认过的草稿变成工作区里的 `.docx`。
 *
 * 这一段刻意**不再调用模型**：大纲已经由用户在工作台里确认，合成必须是确定性的。
 * 流程：
 *
 *   草稿 → 模板 HTML（纯字符串、全量转义）→ `resources/docx-engine` 的
 *   `html_to_docx` → 工作区文件（重名追加后缀，不覆盖）
 *
 * 失败面：运行时未就绪、渲染失败、引擎拒绝、写盘失败都保持草稿为 `draft`，
 * 不留下半成品 HTML / docx；成功才标记 `composed` 并写一条不含正文的审计。
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join, relative, resolve } from "node:path";
import { clipAuditDetail, writeAuditRecord } from "./audit.js";
import { convertHtmlToDocx, defaultRun } from "./doc-extract.js";
import { markReportDraftComposed, readReportDraft } from "./report-drafts.js";
import { defaultPythonRuntimeOptions, defaultSpawn, ensurePythonRuntime } from "./runtimes.js";

/** 成稿只产出 docx。 */
const REPORT_COMPOSE_EXT = ".docx";

/** 标题最多取多少个字（文件名过长在 Windows 上会撞 260 路径）。 */
const REPORT_TITLE_MAX_CHARS = 60;

/** 文件名里不允许出现的字符（Windows 的保留集合 + 控制字符）。 */
const UNSAFE_FILENAME_RE = /[<>:"/\\|?*\u0000-\u001f]/gu;

const TEMPLATE_LABELS = { brief: "简报", weekly: "周报", analysis: "分析报告" };

function escapeHtml(text) {
	return String(text)
		.replace(/&/gu, "&amp;")
		.replace(/</gu, "&lt;")
		.replace(/>/gu, "&gt;")
		.replace(/"/gu, "&quot;")
		.replace(/'/gu, "&#39;");
}

/** 目标 → 安全文件名（不含扩展名）。空/全被清洗时退回「成稿」。 */
function safeTitle(goal) {
	const cleaned = String(goal ?? "")
		.replace(UNSAFE_FILENAME_RE, " ")
		.replace(/\s+/gu, " ")
		.trim();
	const sliced = cleaned.slice(0, REPORT_TITLE_MAX_CHARS).trim();
	return sliced === "" ? "成稿" : sliced;
}

/** 工作区里不重名的输出路径：`标题.docx`、`标题（成稿 2）.docx`…… */
function uniqueDocxPath(cwd, title) {
	const root = resolve(cwd);
	const base = safeTitle(title);
	let candidate = join(root, `${base}${REPORT_COMPOSE_EXT}`);
	let index = 2;
	while (existsSync(candidate)) {
		candidate = join(root, `${base}（成稿 ${index}）${REPORT_COMPOSE_EXT}`);
		index += 1;
	}
	return candidate;
}

function templateStyles(template) {
	const shared = `
		body { font-family: "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", sans-serif; color: #1f2933; line-height: 1.7; font-size: 11pt; }
		h1 { font-size: 22pt; margin: 0 0 6pt; }
		.meta { color: #6b7280; font-size: 9pt; margin-bottom: 18pt; }
		h2 { font-size: 14pt; margin: 18pt 0 6pt; }
		ul { margin: 0 0 8pt 18pt; padding: 0; }
		li { margin: 4pt 0; }
		.source { color: #6b7280; font-size: 9pt; margin: 2pt 0 14pt; }
		.appendix { margin-top: 24pt; border-top: 1px solid #d1d5db; padding-top: 10pt; }
		.appendix h2 { font-size: 12pt; }
		.appendix li { color: #4b5563; font-size: 10pt; }
		.evidence { margin-top: 18pt; border-top: 1px solid #d1d5db; padding-top: 10pt; }
		.evidence h2 { font-size: 12pt; }
		.evidence h3 { font-size: 10.5pt; margin: 10pt 0 4pt; color: #374151; }
		.evidence li { color: #4b5563; font-size: 10pt; }
	`;
	if (template === "weekly") {
		return `${shared}\n\t\th1 { color: #0f766e; }\n\t\th2 { border-left: 3pt solid #0f766e; padding-left: 8pt; }`;
	}
	if (template === "analysis") {
		return `${shared}\n\t\th1 { color: #1f2933; }\n\t\th2 { color: #0f766e; }\n\t\tli { margin: 6pt 0; }`;
	}
	return `${shared}\n\t\th1 { color: #111827; }\n\t\th2 { color: #374151; font-size: 13pt; }`;
}

/** 引文在成稿里最多展示多少字（超出截断）。 */
const EVIDENCE_APPENDIX_MAX_CHARS = 200;

function evidenceAppendixHtml(draft) {
	const sourceName = (id) => draft.sources.find((source) => source.id === id)?.name ?? id;
	const blocks = draft.sections
		.map((section) => {
			const items = section.points.flatMap((point) =>
				Array.isArray(point.evidence)
					? point.evidence.map((item) => {
							const quote =
								item.quote.length > EVIDENCE_APPENDIX_MAX_CHARS
									? `${item.quote.slice(0, EVIDENCE_APPENDIX_MAX_CHARS)}…`
									: item.quote;
							return `<li>“${escapeHtml(quote)}” —— ${escapeHtml(sourceName(item.sourceId))}</li>`;
						})
					: [],
			);
			if (items.length === 0) return "";
			return `<h3>${escapeHtml(section.heading)}</h3>\n<ul>\n${items.join("\n")}\n</ul>`;
		})
		.filter((block) => block !== "");
	if (blocks.length === 0) return "";
	return `<div class="evidence">\n<h2>附：证据摘录</h2>\n${blocks.join("\n")}\n</div>`;
}

/**
 * 渲染成稿 HTML（纯函数，便于单测）。
 *
 * @param {object} input
 * @param {object} input.draft
 * @param {string} [input.cwd] 用于把来源路径转成相对路径
 * @param {number} [input.now]
 */
function renderReportHtml({ draft, cwd = "", now = Date.now() }) {
	const title = safeTitle(draft.goal);
	const date = new Date(now).toLocaleDateString("zh-CN");
	const templateLabel = TEMPLATE_LABELS[draft.template] ?? draft.template;
	const sourceName = (id) => draft.sources.find((source) => source.id === id)?.name ?? id;
	const sections = draft.sections
		.map((section) => {
			const points = section.points
				.map((point) => `<li>${escapeHtml(point.text)}</li>`)
				.join("\n");
			const names = [...new Set(section.points.flatMap((point) => point.sourceIds))]
				.map(sourceName)
				.join("、");
			return `<h2>${escapeHtml(section.heading)}</h2>\n<ul>\n${points}\n</ul>\n<p class="source">来源：${escapeHtml(names)}</p>`;
		})
		.join("\n");
	const appendix = draft.sources
		.map((source) => {
			const shown = cwd === "" ? source.path : relative(cwd, source.path);
			return `<li>${escapeHtml(source.name)}（${escapeHtml(shown)}，${source.bytes} 字节）</li>`;
		})
		.join("\n");
	return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<title>${escapeHtml(title)}</title>
<style>${templateStyles(draft.template)}</style>
</head>
<body>
<h1>${escapeHtml(title)}</h1>
<p class="meta">${escapeHtml(templateLabel)} · ${date} · 由 ZeroWork 基于 ${draft.sources.length} 份本地资料生成</p>
${sections}
<div class="appendix">
<h2>资料来源</h2>
<ol>
${appendix}
</ol>
</div>
${evidenceAppendixHtml(draft)}
</body>
</html>
`;
}

function audit(options, outcome, detail) {
	const record = { category: "file", outcome, detail: clipAuditDetail(detail) };
	if (typeof options.onAudit === "function") {
		options.onAudit(record);
		return;
	}
	writeAuditRecord(record, options.auditDir);
}

/**
 * 按草稿生成 docx。
 *
 * @param {string} id
 * @param {object} options
 * @param {string} options.cwd 会话工作目录（输出落在这里）
 * @param {string} options.engineDir
 * @param {string} [options.reportsDir]
 * @param {Function} [options.ensure] 运行时安装/探测（测试注入）
 * @param {Function} [options.convert] HTML→docx（测试注入）
 * @param {number} [options.now]
 */
async function composeReportDraft(id, options = {}) {
	const draft = readReportDraft(id, { dir: options.reportsDir });
	if (draft === undefined) {
		throw new Error(`找不到成稿草稿（或它的记录已损坏）：${String(id)}；没有生成任何文件。`);
	}
	if (typeof options.cwd !== "string" || options.cwd === "") {
		throw new Error("缺少工作目录，无法确定成稿输出位置；没有生成任何文件。");
	}
	if (typeof options.engineDir !== "string" || options.engineDir === "") {
		throw new Error("缺少 docx 引擎目录，无法生成成稿；没有生成任何文件。");
	}

	const ensure = options.ensure ?? ensurePythonRuntime;
	const runtimeOptions = defaultPythonRuntimeOptions({
		engineDir: options.engineDir,
		homeDir: options.homeDir,
		platform: options.platform ?? process.platform,
	});
	const env = await ensure(runtimeOptions, defaultSpawn);
	if (env?.status !== "ready") {
		audit(options, "failed", `成稿生成中止：docx 运行时未就绪（${env?.phase ?? "unknown"}）：${env?.error ?? "未知原因"}`);
		throw new Error(
			`docx 运行时未就绪（${env?.phase ?? "unknown"}）：${env?.error ?? "未知原因"}\n请到「设置 → 内置运行时」安装后再试；草稿仍保留，可以稍后重新生成。`,
		);
	}

	const html = renderReportHtml({ draft, cwd: options.cwd, now: options.now?.() ?? Date.now() });
	const htmlPath = join(
		resolve(options.cwd),
		`.report-${randomBytes(4).toString("hex")}.html`,
	);
	writeFileSync(htmlPath, html, "utf8");
	const outputPath = uniqueDocxPath(options.cwd, draft.goal);
	const convert = options.convert ?? convertHtmlToDocx;
	try {
		await convert(
			{
				python: env.python,
				engineDir: options.engineDir,
				inputPath: htmlPath,
				outputPath,
				options: { pageSize: "A4" },
			},
			options.run ?? defaultRun,
		);
	} catch (error) {
		rmSync(htmlPath, { force: true });
		const detail = error instanceof Error ? error.message : String(error);
		audit(options, "failed", `成稿生成失败（${basename(outputPath)}）：${detail}`);
		throw new Error(`成稿生成失败：${detail}；草稿仍保留，没有留下半成品文件。`, { cause: error });
	} finally {
		rmSync(htmlPath, { force: true });
	}
	if (!existsSync(outputPath)) {
		audit(options, "failed", `成稿生成失败：引擎没有产出目标文件（${basename(outputPath)}）`);
		throw new Error("引擎报告成功但没有产出目标文件；草稿仍保留。");
	}
	const bytes = statSync(outputPath).size;
	if (bytes === 0) {
		rmSync(outputPath, { force: true });
		audit(options, "failed", `成稿生成失败：目标文件为空（${basename(outputPath)}）`);
		throw new Error("引擎产出的文件为空；草稿仍保留。");
	}
	markReportDraftComposed(id, outputPath, { dir: options.reportsDir });
	audit(
		options,
		"allowed",
		`成稿生成（${id}）：${basename(outputPath)}，${draft.sections.length} 节 / ${draft.sources.length} 份资料，${bytes} 字节`,
	);
	return {
		type: "report_compose_result",
		path: outputPath,
		bytes,
		sectionCount: draft.sections.length,
		sourceCount: draft.sources.length,
	};
}

export {
	REPORT_COMPOSE_EXT,
	REPORT_TITLE_MAX_CHARS,
	composeReportDraft,
	escapeHtml,
	evidenceAppendixHtml,
	renderReportHtml,
	safeTitle,
	templateStyles,
	uniqueDocxPath,
};
