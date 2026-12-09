/**
 * `knowledge_search`（#641）：在本地工作区索引里检索片段。
 *
 * 结果同时做两件事：
 * 1. 回给模型（片段 + 文件名 + 分数）作为回答依据；
 * 2. 登记为本会话「最近一次检索」，`knowledge_answer` 只能引用这份结果里的 id。
 *
 * 工具只读工作区，不写用户文件。
 */
import { Type } from "typebox";
import { searchKnowledge } from "./knowledge-index.js";
import { rememberRetrieval } from "./knowledge-retrieval.js";

const KNOWLEDGE_SEARCH_TOOL_NAME = "knowledge_search";

function normalizeParams(params) {
	if (typeof params !== "object" || params === null) {
		throw new Error("knowledge_search 的参数必须是对象（query，可选 limit）");
	}
	const query = params.query;
	if (typeof query !== "string" || query.trim() === "") {
		throw new Error("knowledge_search 的 query 不能为空");
	}
	const limit = params.limit === void 0 ? void 0 : params.limit;
	if (limit !== void 0 && (!Number.isInteger(limit) || limit < 1 || limit > 12)) {
		throw new Error("knowledge_search 的 limit 必须是 1–12 的整数");
	}
	return { query: query.trim(), limit };
}

function createKnowledgeSearchTool(options) {
	const search = options.search ?? searchKnowledge;
	return (pi) => {
		pi.registerTool({
			name: KNOWLEDGE_SEARCH_TOOL_NAME,
			label: "检索工作区资料",
			description:
				"在工作区的本地知识库索引里检索与问题相关的原文片段。先用它找到依据，再用 knowledge_answer 作答并给出引用。索引为空时先提示用户到「资料问答」建立索引；不要凭记忆回答。",
			promptSnippet:
				"knowledge_search: 检索工作区资料的原文片段（query，可选 limit 1–12），结果可作为回答引用",
			promptGuidelines: [
				"回答资料问题前先调用本工具；一次只检索一个问题，查询用用户的原词。",
				"检索不到就如实说「资料里没有」，不要换关键词硬凑或编造。",
				"本工具的结果会登记为本次会话的最近检索；knowledge_answer 只能引用这些片段。",
			],
			parameters: Type.Object({
				query: Type.String({ description: "检索词；用户问题里的关键名词。" }),
				limit: Type.Optional(
					Type.Integer({ minimum: 1, maximum: 12, description: "返回片段数，默认 8。" }),
				),
			}),
			async execute(_toolCallId, params) {
				const input = normalizeParams(params);
				const sessionId = options.getSessionId?.() ?? "";
				const result = search(options.cwd, input.query, {
					dir: options.knowledgeDir,
					...(input.limit === void 0 ? {} : { limit: input.limit }),
				});
				if (result.reason === "empty-index") {
					throw new Error(
						"knowledge_search：工作区还没有知识库索引。请告诉用户到「资料问答」点「建立索引」后再问。",
					);
				}
				rememberRetrieval(sessionId, result.chunks);
				const payload = {
					type: "knowledge_search_result",
					query: input.query,
					chunks: result.chunks.map((chunk) => ({
						id: chunk.id,
						name: chunk.name,
						path: chunk.path,
						start: chunk.start,
						end: chunk.end,
						score: chunk.score,
						text: chunk.text,
					})),
					message:
						result.chunks.length === 0
							? "没有检索到相关片段。请如实告诉用户资料里没有相关内容。"
							: `找到 ${result.chunks.length} 个片段。请基于这些片段回答，并用 knowledge_answer 带上引用。`,
				};
				return {
					content: [{ type: "text", text: JSON.stringify(payload) }],
					details: { count: result.chunks.length },
				};
			},
		});
	};
}

export { KNOWLEDGE_SEARCH_TOOL_NAME, createKnowledgeSearchTool, normalizeParams };
