/**
 * 知识库工具（#641）单测：检索登记、引用校验、回答落盘与会话隔离。
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildKnowledgeIndex } from "../../src/main/daemon/knowledge-index.js";
import { lastRetrieval } from "../../src/main/daemon/knowledge-retrieval.js";
import { listKnowledgeAnswers, readKnowledgeAnswer } from "../../src/main/daemon/knowledge-answers.js";
import { createKnowledgeSearchTool } from "../../src/main/daemon/knowledge-search-tool.js";
import { createKnowledgeAnswerTool } from "../../src/main/daemon/knowledge-answer-tool.js";

let roots = [];

function tempDir(prefix = "zerowork-knowledge-tools-") {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of roots) rmSync(dir, { recursive: true, force: true });
	roots = [];
});

async function setup() {
	const workspace = tempDir("zerowork-knowledge-tools-ws-");
	const knowledgeDir = tempDir("zerowork-knowledge-tools-index-");
	const answersDir = tempDir("zerowork-knowledge-tools-answers-");
	writeFileSync(join(workspace, "营收.md"), "Q4 营收 1280 万，环比增长 12%。客户反馈良好。");
	writeFileSync(join(workspace, "客户.md"), "客户最关心交付速度与售后响应。");
	await buildKnowledgeIndex({ workspace, dir: knowledgeDir });
	return { workspace, knowledgeDir, answersDir };
}

let sessionSeq = 0;
let clock = 1_700_000_000_000;

function makeTools(ctx, sessionId = `sess-knowledge-${++sessionSeq}`) {
	let search;
	let answer;
	createKnowledgeSearchTool({
		cwd: ctx.workspace,
		knowledgeDir: ctx.knowledgeDir,
		getSessionId: () => sessionId,
	})({ registerTool: (tool) => (search = tool) });
	createKnowledgeAnswerTool({
		answersDir: ctx.answersDir,
		getSessionId: () => sessionId,
		now: () => clock++,
	})({ registerTool: (tool) => (answer = tool) });
	return { search, answer, sessionId };
}

async function run(tool, params) {
	const result = await tool.execute("call-1", params);
	return JSON.parse(result.content[0].text);
}

async function capture(promise) {
	try {
		await promise;
		return null;
	} catch (error) {
		return error;
	}
}

describe("knowledge_search", () => {
	it("返回命中片段并登记本会话最近检索", async () => {
		const ctx = await setup();
		const tools = makeTools(ctx);
		const { search } = tools;
		const receipt = await run(search, { query: "营收增长" });
		expect(receipt.type).toBe("knowledge_search_result");
		expect(receipt.chunks.length).toBeGreaterThan(0);
		expect(receipt.chunks[0]).toMatchObject({ name: "营收.md" });
		expect(receipt.chunks[0].id).toMatch(/^k\d+$/u);
		const remembered = lastRetrieval(tools.sessionId);
		expect(remembered).toHaveLength(receipt.chunks.length);
		expect(remembered[0].text).toContain("1280");
	});

	it("空索引 / 空查询 / 参数面", async () => {
		const ctx = await setup();
		const { search } = makeTools(ctx);
		expect((await capture(run(search, { query: "" }))).message).toContain("query");
		expect((await capture(run(search, { query: "x", limit: 0 }))).message).toContain("limit");
		const empty = makeTools({ ...ctx, workspace: tempDir() });
		const error = await capture(run(empty.search, { query: "营收" }));
		expect(error.message).toContain("建立索引");
	});
});

describe("knowledge_answer", () => {
	it("引用来自本次检索 → 保存快照并可读回", async () => {
		const ctx = await setup();
		const { search, answer } = makeTools(ctx);
		const searchReceipt = await run(search, { query: "营收增长" });
		const chunk = searchReceipt.chunks[0];
		const receipt = await run(answer, {
			question: "Q4 营收多少？",
			answer: "Q4 营收 1280 万，环比增长 12%。[1]",
			citations: [{ chunkId: chunk.id }],
		});
		expect(receipt).toMatchObject({ type: "knowledge_answer_result", citationCount: 1 });
		const saved = readKnowledgeAnswer(receipt.id, { dir: ctx.answersDir });
		expect(saved.question).toBe("Q4 营收多少？");
		expect(saved.citations[0]).toMatchObject({ chunkId: chunk.id, path: "营收.md", start: chunk.start });
		expect(saved.citations[0].snippet).toContain("1280");
		expect(listKnowledgeAnswers({ dir: ctx.answersDir }).entries[0]).toMatchObject({
			id: receipt.id,
			citationCount: 1,
		});
	});

	it("未知 chunkId / 无检索记录 / 超长回答逐项拒绝", async () => {
		const ctx = await setup();
		const { search, answer } = makeTools(ctx);
		const noSearch = await capture(
			run(answer, { question: "q", answer: "a", citations: [{ chunkId: "k1" }] }),
		);
		expect(noSearch.message).toContain("还没有检索记录");
		await run(search, { query: "营收" });
		const unknown = await capture(
			run(answer, { question: "q", answer: "a", citations: [{ chunkId: "k999" }] }),
		);
		expect(unknown.message).toContain("不存在");
		const tooLong = await capture(run(answer, { question: "q", answer: "长".repeat(8001), citations: [] }));
		expect(tooLong.message).toContain("8000");
	});

	it("资料里没有时允许零引用", async () => {
		const ctx = await setup();
		const { search, answer } = makeTools(ctx);
		await run(search, { query: "完全无关" });
		const receipt = await run(answer, {
			question: "有吗？",
			answer: "资料里没有相关内容。",
			citations: [],
		});
		expect(receipt.citationCount).toBe(0);
		expect(readKnowledgeAnswer(receipt.id, { dir: ctx.answersDir }).citations).toEqual([]);
	});

	it("不同会话不共享检索记录", async () => {
		const ctx = await setup();
		const first = makeTools(ctx, "sess-a");
		await run(first.search, { query: "营收" });
		const second = makeTools(ctx, "sess-b");
		const error = await capture(
			run(second.answer, { question: "q", answer: "a", citations: [{ chunkId: "k1" }] }),
		);
		expect(error.message).toContain("还没有检索记录");
	});
});

describe("回答存储", () => {
	it("坏记录忽略；超过上限丢最旧", async () => {
		const ctx = await setup();
		const { search, answer } = makeTools(ctx);
		const searchReceipt = await run(search, { query: "营收" });
		const chunkId = searchReceipt.chunks[0].id;
		for (let index = 0; index < 52; index += 1) {
			await run(answer, {
				question: `问题 ${index}`,
				answer: `回答 ${index}`,
				citations: [{ chunkId }],
			});
		}
		writeFileSync(join(ctx.answersDir, "answer-bad-000000.json"), "{bad");
		const list = listKnowledgeAnswers({ dir: ctx.answersDir });
		expect(list.entries).toHaveLength(50);
		expect(list.skipped).toBe(1);
		expect(list.entries.some((entry) => entry.question === "问题 0")).toBe(false);
	});
});
