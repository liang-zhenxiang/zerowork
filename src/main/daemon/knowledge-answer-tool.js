/**
 * `knowledge_answer`（#641）：把模型基于检索片段的回答保存为记录。
 *
 * 引用校验的严格程度是本功能的核心：
 * - 每个 citation 的 chunkId 必须来自**本会话最近一次** knowledge_search；
 * - 允许 0 条引用（资料里没有时如实说没有），但一旦给出引用就必须真实；
 * - 记录里保存引用快照，索引重建后旧回答仍可核对。
 */
import { Type } from "typebox";
import { buildKnowledgeAnswer, saveKnowledgeAnswer } from "./knowledge-answers.js";
import { lastRetrieval } from "./knowledge-retrieval.js";

const KNOWLEDGE_ANSWER_TOOL_NAME = "knowledge_answer";

function normalizeParams(params) {
	if (typeof params !== "object" || params === null) {
		throw new Error("knowledge_answer 的参数必须是对象（question / answer / citations）");
	}
	if (typeof params.question !== "string" || params.question.trim() === "") {
		throw new Error("knowledge_answer 的 question 不能为空");
	}
	if (typeof params.answer !== "string" || params.answer.trim() === "") {
		throw new Error("knowledge_answer 的 answer 不能为空");
	}
	if (!Array.isArray(params.citations)) {
		throw new Error("knowledge_answer 的 citations 必须是数组（可为空）");
	}
	const citationIds = params.citations.map((citation, index) => {
		if (typeof citation !== "object" || citation === null || typeof citation.chunkId !== "string") {
			throw new Error(`knowledge_answer 的 citations[${index}] 缺少 chunkId`);
		}
		return citation.chunkId;
	});
	return { question: params.question, answer: params.answer, citationIds };
}

function createKnowledgeAnswerTool(options) {
	const save = options.saveAnswer ?? saveKnowledgeAnswer;
	return (pi) => {
		pi.registerTool({
			name: KNOWLEDGE_ANSWER_TOOL_NAME,
			label: "保存资料问答回答",
			description:
				"保存一条基于工作区资料的回答，并带上引用片段。必须先调用 knowledge_search；每条引用只能来自本次会话最近一次检索。资料不足时 citations 可以为空，正文明确说「资料里没有」。回答会在「资料问答」工作台显示。",
			promptSnippet:
				"knowledge_answer: 保存资料问答回答（question/answer/citations[chunkId]），引用必须来自最近一次检索",
			promptGuidelines: [
				"必须先 knowledge_search；不要引用未检索到的片段。",
				"每个事实性结论都带引用；资料里没有就明确说「资料里没有」，不要编造。",
				"引用用 knowledge_search 返回的 id（如 k3），不要自己造 id。",
			],
			parameters: Type.Object({
				question: Type.String({ description: "用户的问题。" }),
				answer: Type.String({ description: "基于检索片段的回答；≤8000 字。" }),
				citations: Type.Array(
					Type.Object({ chunkId: Type.String({ description: "knowledge_search 返回的片段 id。" }) }),
					{ maxItems: 12, description: "引用片段；资料不足时可为空。" },
				),
			}),
			async execute(_toolCallId, params) {
				const input = normalizeParams(params);
				const sessionId = options.getSessionId?.() ?? "";
				const retrieval = lastRetrieval(sessionId) ?? [];
				if (input.citationIds.length > 0 && retrieval.length === 0) {
					throw new Error(
						"knowledge_answer：本会话还没有检索记录。请先调用 knowledge_search，再引用它返回的片段。",
					);
				}
				const available = new Map(retrieval.map((chunk) => [chunk.id, chunk]));
				const unknown = input.citationIds.filter((id) => !available.has(id));
				if (unknown.length > 0) {
					throw new Error(
						`knowledge_answer：引用了本次检索中不存在的片段：${[...new Set(unknown)].join("、")}。请只使用 knowledge_search 返回的 id。`,
					);
				}
				let record;
				try {
					record = buildKnowledgeAnswer({
						question: input.question,
						answer: input.answer,
						chunks: retrieval,
						citationIds: input.citationIds,
						sessionId,
						at: options.now?.() ?? Date.now(),
					});
					save(record, { dir: options.answersDir });
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					throw new Error(`knowledge_answer：回答未保存（${message}）。`);
				}
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify({
								type: "knowledge_answer_result",
								id: record.id,
								citationCount: record.citations.length,
								message: "回答已保存，可在「资料问答」工作台查看。",
							}),
						},
					],
					details: { id: record.id, citationCount: record.citations.length },
				};
			},
		});
	};
}

export { KNOWLEDGE_ANSWER_TOOL_NAME, createKnowledgeAnswerTool, normalizeParams };
