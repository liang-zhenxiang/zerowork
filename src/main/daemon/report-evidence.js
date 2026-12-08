/**
 * 成稿证据（#628）：把「要点引用了哪份文件」升级为「这句话确实在原文里」。
 *
 * ## 为什么只做字面子串匹配
 *
 * 目标是可核对，不是语义相似：用户打开来源文件能搜索到同一句话。模糊匹配会
 * 让「意思接近但原文没有」也通过，那等于把承诺又变回模型的自我声明。
 *
 * ## 规范化口径
 *
 * 引文与来源文本在比较前做同一套处理：CRLF → LF、去掉零宽字符、NFKC
 * （全角字母/数字/标点折成半角）、所有空白折叠成单空格、去首尾空白。
 * 只影响比较，不改草稿里保存的引文原文。
 *
 * 本模块不读文件：来源文本由调用方（工具/预览）通过 `texts` 传入，便于单测。
 */
/** 引文规范化后的最小/最大长度（字符）。 */
const EVIDENCE_MIN_CHARS = 8;
const EVIDENCE_MAX_CHARS = 300;

/** 单个要点最多几条证据。 */
const EVIDENCE_MAX_PER_POINT = 3;

const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/gu;

class ReportEvidenceError extends Error {
	constructor(code, message) {
		super(message);
		this.name = "ReportEvidenceError";
		this.code = code;
	}
}

/** 比较用的规范化；不改写草稿里保存的引文。 */
function normalizeQuote(text) {
	if (typeof text !== "string") return "";
	return text.normalize("NFKC")
		.replace(/\r\n?/gu, "\n")
		.replace(ZERO_WIDTH_RE, "")
		.replace(/\s+/gu, " ")
		.trim();
}

/**
 * 校验一份大纲里的全部证据。
 *
 * @param {object[]} sections 大纲章节（`points[].evidence`）
 * @param {Record<string, string>} texts sourceId → 来源全文
 * @returns {{ ok: boolean, errors: Array<{sectionIndex:number,pointIndex:number,sourceId:string,quote:string,reason:string}> }}
 */
function verifyEvidence(sections, texts) {
	const errors = [];
	const sourceTexts = texts !== null && typeof texts === "object" ? texts : {};
	const normalizedSources = new Map(
		Object.entries(sourceTexts).map(([id, text]) => [id, normalizeQuote(text)]),
	);
	(Array.isArray(sections) ? sections : []).forEach((section, sectionIndex) => {
		const points = Array.isArray(section?.points) ? section.points : [];
		points.forEach((point, pointIndex) => {
			const evidence = Array.isArray(point?.evidence) ? point.evidence : [];
			const pointSourceIds = new Set(Array.isArray(point?.sourceIds) ? point.sourceIds : []);
			for (const item of evidence) {
				const sourceId = typeof item?.sourceId === "string" ? item.sourceId : "";
				const quote = normalizeQuote(item?.quote);
				const where = `第 ${sectionIndex + 1} 节第 ${pointIndex + 1} 点`;
				if (sourceId === "" || !normalizedSources.has(sourceId)) {
					errors.push({
						sectionIndex,
						pointIndex,
						sourceId,
						quote,
						reason: `${where}的证据引用了不存在的来源：${sourceId || "(空)"}`,
					});
					continue;
				}
				if (pointSourceIds.size > 0 && !pointSourceIds.has(sourceId)) {
					errors.push({
						sectionIndex,
						pointIndex,
						sourceId,
						quote,
						reason: `${where}的证据来源 ${sourceId} 不在该点的 sourceIds 中`,
					});
					continue;
				}
				if (quote.length < EVIDENCE_MIN_CHARS) {
					errors.push({
						sectionIndex,
						pointIndex,
						sourceId,
						quote,
						reason: `${where}的证据太短（至少 ${EVIDENCE_MIN_CHARS} 个字符），无法核对`,
					});
					continue;
				}
				if (quote.length > EVIDENCE_MAX_CHARS) {
					errors.push({
						sectionIndex,
						pointIndex,
						sourceId,
						quote,
						reason: `${where}的证据超过 ${EVIDENCE_MAX_CHARS} 个字符，请截取关键句`,
					});
					continue;
				}
				const sourceText = normalizedSources.get(sourceId);
				if (!sourceText.includes(quote)) {
					const excerpt = quote.length > 40 ? `${quote.slice(0, 40)}…` : quote;
					errors.push({
						sectionIndex,
						pointIndex,
						sourceId,
						quote,
						reason: `${where}的证据不在来源 ${sourceId} 中：${excerpt}`,
					});
				}
			}
		});
	});
	return { ok: errors.length === 0, errors };
}

/** 把首条错误变成给模型/用户看的可诊断文本。 */
function formatEvidenceErrors(result, limit = 3) {
	if (result.ok === true) return "";
	const shown = result.errors.slice(0, limit).map((error) => error.reason);
	const rest = result.errors.length - shown.length;
	return rest > 0 ? `${shown.join("；")}；另有 ${rest} 条未列出` : shown.join("；");
}

/** 结构校验用：规范化后长度是否在允许范围内。 */
function isEvidenceQuoteLengthValid(quote) {
	const normalized = normalizeQuote(quote);
	return normalized.length >= EVIDENCE_MIN_CHARS && normalized.length <= EVIDENCE_MAX_CHARS;
}

export {
	EVIDENCE_MAX_CHARS,
	EVIDENCE_MAX_PER_POINT,
	EVIDENCE_MIN_CHARS,
	ReportEvidenceError,
	formatEvidenceErrors,
	isEvidenceQuoteLengthValid,
	normalizeQuote,
	verifyEvidence,
};
