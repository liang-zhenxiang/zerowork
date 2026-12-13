/**
 * 文档对照的模型侧工具（#668）：`doc_compare_read` 与 `doc_compare_explain`。
 *
 * ## 为什么拆成「读」与「写」两个工具
 *
 * `doc_compare_read` 只回差异块（hunkId + 两侧原文），让模型先把「改了什么」看全；
 * `doc_compare_explain` 才保存解释。分成两步的好处是：模型在写引用之前，手里
 * 已经有一份**由程序给出**的原文，而不是凭记忆复述 —— 这是「可核验」的起点。
 *
 * ## 核验在存储层，不在这里
 *
 * 引文的逐字核验在 `doc-compare-store.appendExplanation` 里（纯函数，可单测）；
 * 本模块只做入参整形与错误文案。两个工具都声明为只读：它们不碰用户文件，
 * `explain` 只写配置目录里的对照记录 —— 与 `report_draft` / `knowledge_answer`
 * 同一档，不需要逐次审批。
 */
import { Type } from "typebox";
import { appendExplanation, readCompareRecord, segmentsText } from "./doc-compare-store.js";

const DOC_COMPARE_READ_TOOL_NAME = "doc_compare_read";
const DOC_COMPARE_EXPLAIN_TOOL_NAME = "doc_compare_explain";

function normalizeReadParams(params) {
	if (typeof params !== "object" || params === null) {
		throw new Error("doc_compare_read 的参数必须是对象（id）");
	}
	if (typeof params.id !== "string" || params.id.trim() === "") {
		throw new Error("doc_compare_read 的 id 不能为空");
	}
	return { id: params.id.trim() };
}

function normalizeExplainParams(params) {
	if (typeof params !== "object" || params === null) {
		throw new Error("doc_compare_explain 的参数必须是对象（id / summary / citations）");
	}
	if (typeof params.id !== "string" || params.id.trim() === "") {
		throw new Error("doc_compare_explain 的 id 不能为空");
	}
	if (typeof params.summary !== "string" || params.summary.trim() === "") {
		throw new Error("doc_compare_explain 的 summary 不能为空");
	}
	if (!Array.isArray(params.citations)) {
		throw new Error("doc_compare_explain 的 citations 必须是数组");
	}
	const citations = params.citations.map((citation, index) => {
		if (typeof citation !== "object" || citation === null) {
			throw new Error(`doc_compare_explain 的 citations[${index}] 必须是对象（hunkId / side / quote）`);
		}
		return { hunkId: citation.hunkId, side: citation.side, quote: citation.quote };
	});
	return { id: params.id.trim(), summary: params.summary, citations };
}

/** 把一条对照记录收敛成模型可读的差异块（只含非 equal 行）。 */
function toReadPayload(record) {
	return {
		type: "doc_compare_read_result",
		id: record.id,
		left: record.left,
		right: record.right,
		stats: record.stats,
		rows: record.rows.map((row) => ({
			hunkId: row.hunkId,
			kind: row.kind,
			leftText: segmentsText(row.left),
			rightText: segmentsText(row.right),
		})),
		message: record.rows.length === 0 ? "两份文档没有差异。" : `共 ${record.rows.length} 个差异块。`,
	};
}

function createDocCompareReadTool(options = {}) {
	return (pi) => {
		pi.registerTool({
			name: DOC_COMPARE_READ_TOOL_NAME,
			label: "读取文档对照差异",
			description:
				"读取一次已保存的文档对照的差异块。每个差异块有稳定 id（h0、h1…）与左右两侧原文，只含非相同行。为对照写解释之前，先调用本工具把差异看全，再用 doc_compare_explain 保存。",
			promptSnippet: "doc_compare_read: 读取文档对照的差异块（id），返回 hunkId 与两侧原文",
			promptGuidelines: [
				"先 doc_compare_read 再 doc_compare_explain；引用只能使用返回的 hunkId。",
				"引文必须是该差异块该侧原文的连续片段，不要改写、拼接或翻译。",
			],
			parameters: Type.Object({
				id: Type.String({ description: "对照记录的 id（cmp-…），由对照台提供。" }),
			}),
			async execute(_toolCallId, params) {
				const input = normalizeReadParams(params);
				const record = readCompareRecord(input.id, { dir: options.comparesDir });
				if (record === undefined) {
					throw new Error(
						`doc_compare_read：找不到对照记录 ${input.id}（可能已被清理）。请让用户在文档对照台重新对照一次。`,
					);
				}
				const payload = toReadPayload(record);
				return {
					content: [{ type: "text", text: JSON.stringify(payload) }],
					details: { hunkCount: payload.rows.length },
				};
			},
		});
	};
}

function createDocCompareExplainTool(options = {}) {
	return (pi) => {
		pi.registerTool({
			name: DOC_COMPARE_EXPLAIN_TOOL_NAME,
			label: "保存文档对照说明",
			description:
				"为一次文档对照保存变更说明与逐字引用。引用必须来自 doc_compare_read 返回的差异块该侧原文；任何一条被改写、拼接或跨侧都会整体拒绝，不保存半份解释。",
			promptSnippet: "doc_compare_explain: 保存文档对照的变更说明与引用（id/summary/citations[hunkId,side,quote]）",
			promptGuidelines: [
				"先 doc_compare_read；只解释有实质意义的改动，没有把握就少写。",
				"每条结论至少一条引用；quote 必须是该 hunk 该侧原文的连续片段（8–300 字）。",
				"引用用 doc_compare_read 返回的 hunkId（如 h0），side 只能是 left 或 right。",
			],
			parameters: Type.Object({
				id: Type.String({ description: "对照记录的 id（cmp-…）。" }),
				summary: Type.String({ description: "变更说明；≤2000 字。" }),
				citations: Type.Array(
					Type.Object({
						hunkId: Type.String({ description: "doc_compare_read 返回的差异块 id，如 h0。" }),
						side: Type.Union([Type.Literal("left"), Type.Literal("right")], {
							description: "引文取自哪一侧。",
						}),
						quote: Type.String({ description: "该侧原文的连续片段，8–300 字。" }),
					}),
					{ minItems: 1, maxItems: 20, description: "每条解释 1–20 条引用。" },
				),
			}),
			async execute(_toolCallId, params) {
				const input = normalizeExplainParams(params);
				const result = appendExplanation(
					input.id,
					{
						summary: input.summary,
						citations: input.citations,
						model: typeof options.getModel === "function" ? options.getModel() : undefined,
					},
					{ dir: options.comparesDir },
				);
				if (result.ok !== true) {
					throw new Error(`doc_compare_explain：解释未保存（${result.message}）。`);
				}
				/*
				 * 审计只记「生成了对照说明」这一件事与引用数量，**不记 summary 正文**
				 * （PRD 的明确要求：解释正文不进审计日志）。
				 */
				if (typeof options.onAudit === "function") {
					options.onAudit({
						category: "file",
						outcome: "allowed",
						detail: `生成了文档对照说明：${result.explanation.id}（${result.explanation.citations.length} 条引用）`,
					});
				}
				const payload = {
					type: "doc_compare_explain_result",
					explanationId: result.explanation.id,
					citationCount: result.explanation.citations.length,
					message: "变更说明已保存，可在文档对照台查看。",
				};
				return {
					content: [{ type: "text", text: JSON.stringify(payload) }],
					details: { explanationId: payload.explanationId, citationCount: payload.citationCount },
				};
			},
		});
	};
}

/** 一次拿到两个工具工厂（注册进会话的扩展数组）。 */
function createDocCompareTools(options = {}) {
	return [createDocCompareReadTool(options), createDocCompareExplainTool(options)];
}

export {
	DOC_COMPARE_EXPLAIN_TOOL_NAME,
	DOC_COMPARE_READ_TOOL_NAME,
	createDocCompareExplainTool,
	createDocCompareReadTool,
	createDocCompareTools,
	normalizeExplainParams,
	normalizeReadParams,
	toReadPayload,
};
