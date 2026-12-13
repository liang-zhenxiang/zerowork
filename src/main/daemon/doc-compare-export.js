/**
 * 文档对照审阅单导出（#669）：把一次对照的差异、AI 解释与出处汇成一份 `.docx`。
 *
 * 两段式，与 `report-compose.js` 同一套纪律：
 *
 *   对照记录 → 审阅单 HTML（纯字符串、全量转义）→ `resources/docx-engine` 的
 *   `html_to_docx` → 工作区文件（重名追加编号，不覆盖）
 *
 * ## 为什么要固定标题
 *
 * 审阅单是「可交付」的文件，不是一次性的调试输出：同一份记录反复导出，除
 * 「生成时间」外必须逐字一致，方便两次导出做比对，也避免正文里出现随机 id。
 * 重名靠文件名编号解决（`文档对照审阅单（2）.docx`），不靠内容里的随机串。
 *
 * ## 为什么不写正文进审计
 *
 * 审计是「发生过什么」的日志，不是文档副本。成功与失败各写一条，只写文件名、
 * 差异块数与说明条数 —— 文档正文与引文都不进日志。
 *
 * ## 失败面
 *
 * 记录不存在 / 运行时未就绪 / 引擎失败 / 产出为空都保持「没有留下半成品」：
 * 临时 HTML 一定清理，失败审计写明原因。
 */
import { randomBytes } from "node:crypto";
import { existsSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { clipAuditDetail, writeAuditRecord } from "./audit.js";
import { convertHtmlToDocx, defaultRun } from "./doc-extract.js";
import { readCompareRecord, segmentsText } from "./doc-compare-store.js";
import { escapeHtml, safeTitle } from "./report-compose.js";
import { defaultPythonRuntimeOptions, defaultSpawn, ensurePythonRuntime } from "./runtimes.js";

/** 审阅单固定标题：文件名与文档标题共用，保证重复导出内容稳定。 */
const REVIEW_TITLE = "文档对照审阅单";

/** 审阅单只产出 docx。 */
const REVIEW_EXT = ".docx";

const HUNK_MARKERS = { delete: "−", insert: "+", change: "~" };

const HUNK_LABELS = { delete: "删除", insert: "新增", change: "改写" };

/**
 * 与界面（`docCompareTruncatedText`）同一句话：审阅单里也必须如实说明
 * 「只对照了一部分」，不能让一份被截断的结果看起来像完整对照。
 */
const TRUNCATED_TEXTS = {
	"text-limit": "正文超过 2 MiB，只对照了前 2 MiB。",
	"paragraph-limit": "段落超过 4000 段，只对照了前 4000 段。",
	"diff-budget": "文档差异过大，已退化为按段落位置配对；内联高亮可能不精确。",
};

function truncatedText(reason) {
	return TRUNCATED_TEXTS[reason] ?? "结果已被截断，只对照了文档的一部分。";
}

function resolveNow(value) {
	if (typeof value === "function") return value();
	if (Number.isFinite(value)) return Math.trunc(value);
	return Date.now();
}

function pad2(value) {
	return value < 10 ? `0${value}` : String(value);
}

/** 审阅单里的时间统一用「YYYY-MM-DD HH:mm:ss」，不依赖运行环境的 locale。 */
function formatTime(at) {
	const date = new Date(at);
	return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

/** 单元格文本：转义后把换行保留成 `<br>`（否则多行原文会被渲染成一行）。 */
function cellText(text) {
	return escapeHtml(text === null || text === undefined ? "" : String(text)).replace(/\r?\n/gu, "<br>");
}

function countOf(value) {
	return Number.isInteger(value) && value >= 0 ? value : 0;
}

/** `+N −M ~K`，与对照台的统计同一字形与口径。 */
function statsText(stats) {
	return `+${countOf(stats?.added)} −${countOf(stats?.removed)} ~${countOf(stats?.changed)}`;
}

function sideRow(label, left, right) {
	return `<tr><th>${escapeHtml(label)}</th><td>${cellText(left)}</td><td>${cellText(right)}</td></tr>`;
}

function sourceTable(record) {
	const left = record.left ?? {};
	const right = record.right ?? {};
	const nameCell = (meta) => (meta.name === "" ? "（未知）" : meta.name);
	const shaCell = (meta) => (meta.sha256 === "" ? "（未知）" : `<code>${escapeHtml(meta.sha256)}</code>`);
	return `<table class="sources">
<tr><th>项目</th><th>左侧</th><th>右侧</th></tr>
<tr><th>文件名</th><td>${cellText(nameCell(left))}</td><td>${cellText(nameCell(right))}</td></tr>
<tr><th>大小</th><td>${countOf(left.size)} 字节</td><td>${countOf(right.size)} 字节</td></tr>
<tr><th>SHA-256</th><td>${shaCell(left)}</td><td>${shaCell(right)}</td></tr>
</table>`;
}

function hunkTable(record) {
	const rows = Array.isArray(record.rows) ? record.rows : [];
	if (rows.length === 0) return `<p class="note">这次对照没有差异块。</p>`;
	const body = rows
		.map((hunk) => {
			const marker = HUNK_MARKERS[hunk.kind] ?? "~";
			const label = HUNK_LABELS[hunk.kind] ?? "变更";
			const leftText = segmentsText(hunk.left);
			const rightText = segmentsText(hunk.right);
			return `<tr>
<td class="hunk-id">${escapeHtml(hunk.hunkId)}</td>
<td class="hunk-kind">${escapeHtml(label)} ${marker}</td>
<td class="hunk-side">${cellText(leftText)}</td>
<td class="hunk-side">${cellText(rightText)}</td>
</tr>`;
		})
		.join("\n");
	return `<table class="hunks">
<tr><th>编号</th><th>类型</th><th>左侧原文</th><th>右侧原文</th></tr>
${body}
</table>`;
}

function explanationSection(record) {
	const explanations = Array.isArray(record.explanations) ? record.explanations : [];
	if (explanations.length === 0) return `<p class="note">本次对照还没有 AI 变更说明。</p>`;
	return explanations
		.map((explanation, index) => {
			const citations = (Array.isArray(explanation.citations) ? explanation.citations : [])
				.map(
					(citation) =>
						`<li>${escapeHtml(citation.hunkId)} · ${citation.side === "left" ? "左侧" : "右侧"} · “${cellText(citation.quote)}”</li>`,
				)
				.join("\n");
			const model = typeof explanation.model === "string" && explanation.model !== "" ? ` · ${escapeHtml(explanation.model)}` : "";
			return `<section class="explanation">
<h3>说明 ${index + 1} · ${escapeHtml(formatTime(explanation.at))}${model}</h3>
<p>${cellText(explanation.summary)}</p>
<ul>
${citations}
</ul>
</section>`;
		})
		.join("\n");
}

const REVIEW_STYLES = `
body { font-family: "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", sans-serif; color: #1f2933; line-height: 1.7; font-size: 11pt; }
h1 { font-size: 22pt; margin: 0 0 6pt; }
h2 { font-size: 14pt; margin: 18pt 0 6pt; }
h3 { font-size: 11pt; margin: 12pt 0 4pt; color: #374151; }
.meta { color: #6b7280; font-size: 9pt; margin-bottom: 14pt; }
.note { color: #6b7280; font-size: 10pt; }
table { border-collapse: collapse; width: 100%; margin: 6pt 0 12pt; }
th, td { border: 1px solid #d1d5db; padding: 4pt 6pt; text-align: left; vertical-align: top; font-size: 10pt; }
th { background: #f3f4f6; font-weight: 600; }
.hunk-id { width: 8%; color: #6b7280; }
.hunk-kind { width: 12%; }
.hunk-side { width: 40%; }
code { font-family: Consolas, "Courier New", monospace; font-size: 9pt; word-break: break-all; }
.explanation ul { margin: 0 0 8pt 18pt; padding: 0; }
.explanation li { color: #4b5563; font-size: 10pt; margin: 3pt 0; }
.footer { margin-top: 22pt; border-top: 1px solid #d1d5db; padding-top: 8pt; color: #6b7280; font-size: 9pt; }
`;

/**
 * 渲染审阅单 HTML（纯函数，便于单测）。
 *
 * @param {object} record `readCompareRecord` 的形状
 * @param {object} [options]
 * @param {number|Function} [options.now]
 */
function buildReviewHtml(record, options = {}) {
	const now = resolveNow(options.now);
	const hunkCount = Array.isArray(record?.rows) ? record.rows.length : 0;
	const explanationCount = Array.isArray(record?.explanations) ? record.explanations.length : 0;
	const truncated =
		record?.truncated === true
			? `<p class="note">${escapeHtml(truncatedText(record.truncatedReason))}</p>`
			: "";
	return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<title>${escapeHtml(REVIEW_TITLE)}</title>
<style>${REVIEW_STYLES}</style>
</head>
<body>
<h1>${escapeHtml(REVIEW_TITLE)}</h1>
<p class="meta">生成时间：${escapeHtml(formatTime(now))} · 对照时间：${escapeHtml(formatTime(Number.isFinite(record?.at) ? record.at : now))} · 对照编号：${escapeHtml(record?.id ?? "")} · 共 ${hunkCount} 处差异 / ${explanationCount} 条说明</p>
<h2>对照来源</h2>
${sourceTable(record ?? {})}
<h2>统计</h2>
<p>${escapeHtml(statsText(record?.stats))}</p>
${truncated}
<h2>逐条变更</h2>
${hunkTable(record ?? {})}
<h2>AI 变更说明</h2>
${explanationSection(record ?? {})}
<p class="footer">由 ZeroWork 生成。审阅单只记录差异与解释，不包含自动修改建议。</p>
</body>
</html>
`;
}

/**
 * 工作区里不重名的输出路径：`文档对照审阅单.docx`、`文档对照审阅单（2）.docx`……
 *
 * 标题固定，编号只出现在文件名里 —— 重复导出不覆盖旧件，正文仍然一致。
 */
function uniqueReviewPath(cwd, base = REVIEW_TITLE) {
	const root = resolve(cwd);
	const safe = safeTitle(base);
	let candidate = join(root, `${safe}${REVIEW_EXT}`);
	let index = 2;
	while (existsSync(candidate)) {
		candidate = join(root, `${safe}（${index}）${REVIEW_EXT}`);
		index += 1;
	}
	return candidate;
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
 * 导出一条对照的审阅单。
 *
 * @param {string} id
 * @param {object} options
 * @param {string} options.cwd 会话工作目录（审阅单落在这里）
 * @param {string} options.engineDir `resources/docx-engine`
 * @param {string} [options.dir] 对照记录目录（测试注入；与 `comparesDir` 同义）
 * @param {string} [options.comparesDir] 对照记录目录（测试注入）
 * @param {string} [options.homeDir] 内置运行时目录
 * @param {NodeJS.Platform} [options.platform]
 * @param {Function} [options.ensure] 运行时探测（测试注入）
 * @param {Function} [options.convert] HTML→docx（测试注入）
 * @param {Function} [options.run]
 * @param {number|Function} [options.now]
 * @param {Function} [options.onAudit]
 */
async function exportCompareReview(id, options = {}) {
	const record = readCompareRecord(id, { dir: options.dir ?? options.comparesDir });
	if (record === undefined) {
		throw new Error(
			`找不到对照记录（或它的记录已损坏）：${String(id)}；没有生成任何文件。请回到「文档对照」重新对照一次。`,
		);
	}
	if (typeof options.cwd !== "string" || options.cwd === "") {
		throw new Error("缺少工作目录，无法确定审阅单输出位置；没有生成任何文件。");
	}
	if (typeof options.engineDir !== "string" || options.engineDir === "") {
		throw new Error("缺少 docx 引擎目录，无法生成审阅单；没有生成任何文件。");
	}

	const ensure = options.ensure ?? ensurePythonRuntime;
	const runtimeOptions = defaultPythonRuntimeOptions({
		engineDir: options.engineDir,
		homeDir: options.homeDir,
		platform: options.platform ?? process.platform,
	});
	const env = await ensure(runtimeOptions, defaultSpawn);
	if (env?.status !== "ready") {
		audit(
			options,
			"failed",
			`生成文档对照审阅单中止（${record.id}）：docx 运行时未就绪（${env?.phase ?? "unknown"}）：${env?.error ?? "未知原因"}`,
		);
		throw new Error(
			`docx 运行时未就绪（${env?.phase ?? "unknown"}）：${env?.error ?? "未知原因"}\n请到「设置 → 内置运行时」安装后再试；没有生成任何文件。`,
		);
	}

	const html = buildReviewHtml(record, { now: options.now });
	const htmlPath = join(resolve(options.cwd), `.doc-compare-review-${randomBytes(4).toString("hex")}.html`);
	writeFileSync(htmlPath, html, "utf8");
	const outputPath = uniqueReviewPath(options.cwd);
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
		audit(options, "failed", `生成文档对照审阅单失败（${record.id}，${basename(outputPath)}）：${detail}`);
		throw new Error(`审阅单生成失败：${detail}；没有留下半成品文件。`, { cause: error });
	} finally {
		rmSync(htmlPath, { force: true });
	}
	if (!existsSync(outputPath)) {
		audit(options, "failed", `生成文档对照审阅单失败（${record.id}）：引擎没有产出目标文件（${basename(outputPath)}）`);
		throw new Error("引擎报告成功但没有产出目标文件；没有生成任何文件。");
	}
	const bytes = statSync(outputPath).size;
	if (bytes === 0) {
		rmSync(outputPath, { force: true });
		audit(options, "failed", `生成文档对照审阅单失败（${record.id}）：目标文件为空（${basename(outputPath)}）`);
		throw new Error("引擎产出的审阅单为空；没有留下半成品文件。");
	}

	audit(
		options,
		"allowed",
		`生成文档对照审阅单（${record.id}）：${basename(outputPath)}，${record.rows.length} 个差异块 / ${record.explanations.length} 条说明，${bytes} 字节`,
	);
	return {
		type: "doc_compare_export_result",
		path: outputPath,
		bytes,
		hunkCount: record.rows.length,
		explanationCount: record.explanations.length,
	};
}

export {
	HUNK_LABELS,
	HUNK_MARKERS,
	REVIEW_EXT,
	REVIEW_TITLE,
	buildReviewHtml,
	exportCompareReview,
	statsText,
	truncatedText,
	uniqueReviewPath,
};
