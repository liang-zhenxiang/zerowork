/**
 * 会话级「最近一次检索」（#641）。
 *
 * `knowledge_answer` 的引用必须来自**本会话最近一次** `knowledge_search` 的结果；
 * 这份登记表只活在本进程里，不落盘：
 *
 * - 每会话只保留最后一次，避免旧检索的 chunk 被拿来当新答案的引用；
 * - 值里带 chunk 快照（路径 / 偏移 / 片段），回答落盘时直接复制，不依赖索引重建。
 */
const lastBySession = new Map();

function sessionKey(sessionId) {
	return typeof sessionId === "string" && sessionId !== "" ? sessionId : "(anonymous)";
}

/** 登记一次检索结果；`chunks` 是 searchKnowledge 的返回项。 */
function rememberRetrieval(sessionId, chunks) {
	lastBySession.set(sessionKey(sessionId), Array.isArray(chunks) ? [...chunks] : []);
}

function lastRetrieval(sessionId) {
	return lastBySession.get(sessionKey(sessionId));
}

function clearRetrieval(sessionId) {
	lastBySession.delete(sessionKey(sessionId));
}

export { clearRetrieval, lastRetrieval, rememberRetrieval, sessionKey };
