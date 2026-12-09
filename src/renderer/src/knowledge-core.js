/**
 * 「资料问答」工作台的纯逻辑（#642）：索引状态文案、提问可用性、轮询匹配、
 * 引用片段展示。与 report-composer-core 同一分工：判断放这里，视图只摆位置。
 */

function formatCount(value) {
	return Number.isInteger(value) && value >= 0 ? String(value) : "0";
}

/** 索引状态摘要：建立时间、文件/片段、跳过数量。 */
function indexSummary(status) {
	if (status === null || typeof status !== "object") {
		return { ready: false, title: "索引状态未知", detail: "", skippedCount: 0, needsRebuild: true };
	}
	const skipped = Array.isArray(status.skipped) ? status.skipped : [];
	if (status.needsRebuild === true || !status.builtAt) {
		return {
			ready: false,
			title: "还没有建立索引",
			detail: "建立后即可在工作区资料里提问；索引只保存在本机。",
			skippedCount: skipped.length,
			needsRebuild: true,
		};
	}
	return {
		ready: true,
		title: `已索引 ${formatCount(status.fileCount)} 个文件 · ${formatCount(status.chunkCount)} 个片段`,
		detail: `建立于 ${new Date(status.builtAt).toLocaleString("zh-CN")}`,
		skippedCount: skipped.length,
		needsRebuild: false,
	};
}

/** 提问是否可用；不可用时给出原因。 */
function questionReadiness({ status, question, asking }) {
	if (asking === true) return { ready: false, reason: "正在查找资料…" };
	if (status === null || typeof status !== "object" || status.needsRebuild === true || !status.builtAt) {
		return { ready: false, reason: "先建立索引" };
	}
	if (!Number.isInteger(status.chunkCount) || status.chunkCount === 0) {
		return { ready: false, reason: "索引里还没有片段，先确认工作区有可读资料并重建" };
	}
	if (typeof question !== "string" || question.trim() === "") {
		return { ready: false, reason: "先写下要问的问题" };
	}
	return { ready: true, reason: "" };
}

/** 提问提示词：要求先 search 再 answer；回答会由工具保存，工作台轮询。 */
function buildQuestionPrompt(question) {
	return [
		"请回答下面关于工作区资料的问题。",
		`问题：${String(question).trim()}`,
		"步骤：先调用 knowledge_search 检索；再根据检索到的片段回答，并调用 knowledge_answer 保存回答与引用。",
		"要求：只用检索到的片段作答；资料里没有就明确说「资料里没有」，不要编造；每个事实性结论带引用。",
	].join("\n");
}

/** 轮询到的回答摘要是否是本次提问新产生的（按已有 id 排除旧回答）。 */
function answerArrived(entry, { knownIds }) {
	if (entry === null || typeof entry !== "object" || typeof entry.id !== "string") return false;
	return !Array.isArray(knownIds) || !knownIds.includes(entry.id);
}

/** 引用标签只放文件名：片段放在右侧面板与 hover 提示里，避免 chip 撑满一行。 */
function citationLabel(citation) {
	if (citation === null || typeof citation !== "object") return "引用";
	return typeof citation.name === "string" && citation.name !== "" ? citation.name : "来源";
}

/** 片段在文件中的位置文案（字符偏移 0-based）。 */
function citationRange(citation) {
	if (citation === null || typeof citation !== "object") return "";
	if (!Number.isInteger(citation.start) || !Number.isInteger(citation.end)) return "";
	return `第 ${citation.start + 1}–${citation.end} 字符`;
}

/** 右侧片段预览：超过 1600 字截断（工作台不需要一次渲染整章）。 */
function previewText(text, max = 1600) {
	const source = typeof text === "string" ? text : "";
	return source.length <= max ? source : `${source.slice(0, max)}…`;
}

/** 跳过文件说明（最多列 5 条）。 */
function skippedText(status) {
	const skipped = Array.isArray(status?.skipped) ? status.skipped : [];
	if (skipped.length === 0) return "";
	const shown = skipped.slice(0, 5).map((item) => `${item.path || "（工作区）"}：${item.reason}`);
	return skipped.length > 5 ? `${shown.join("；")}；另有 ${skipped.length - 5} 项` : shown.join("；");
}

export {
	answerArrived,
	buildQuestionPrompt,
	citationLabel,
	citationRange,
	formatCount,
	indexSummary,
	previewText,
	questionReadiness,
	skippedText,
};
