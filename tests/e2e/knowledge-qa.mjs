/**
 * 资料问答工作台（#642）的真实 Electron 用例：入口、索引状态、建立索引、
 * 回答与可点引用。检索/回答工具链由单测与 #643 的 mock 模型覆盖。
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildKnowledgeAnswer, saveKnowledgeAnswer } from "../../src/main/daemon/knowledge-answers.js";
import { createHarness, waitUntil } from "./lib/harness.mjs";

/** mock 模型：第一轮调 knowledge_search，拿到片段后调 knowledge_answer，最后回文本。 */
function startKnowledgeServer() {
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			if (req.method === "GET" && (req.url ?? "").endsWith("/models")) {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ object: "list", data: [{ id: "mock-model", object: "model" }] }));
				return;
			}
			const parsed = (() => {
				try {
					return JSON.parse(body);
				} catch {
					return undefined;
				}
			})();
			res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
			const base = { id: `chatcmpl-knowledge-${Date.now()}`, object: "chat.completion.chunk", created: 0, model: "mock-model" };
			const send = (delta, finish = null) => {
				res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
			};
			const messages = parsed?.messages ?? [];
			send({ role: "assistant", content: "" });
			let intentIndex = -1;
			messages.forEach((message, index) => {
				if (message.role === "user" && JSON.stringify(message.content ?? "").includes("knowledge_search")) intentIndex = index;
			});
			const afterIntent = intentIndex === -1 ? [] : messages.slice(intentIndex + 1);
			const toolMessages = afterIntent.filter((message) => message.role === "tool");
			const userText = intentIndex === -1 ? "" : (Array.isArray(messages[intentIndex].content)
				? messages[intentIndex].content.map((part) => part?.text ?? "").join("\n")
				: String(messages[intentIndex].content ?? ""));
			const question = /问题：([^\n]+)/u.exec(userText)?.[1] ?? "问题";
			if (toolMessages.length === 0) {
				send({
					tool_calls: [{
						index: 0,
						id: "call_knowledge_search_1",
						type: "function",
						function: { name: "knowledge_search", arguments: JSON.stringify({ query: "营收增长" }) }
					}]
				}, "tool_calls");
				res.end();
				return;
			}
			if (toolMessages.length === 1) {
				const content = toolMessages[0].content;
				const text = Array.isArray(content) ? content.map((part) => part?.text ?? "").join("") : String(content ?? "");
				let chunkId = "k1";
				try {
					const payload = JSON.parse(text.replace(/^[^{]*/u, ""));
					chunkId = payload.chunks?.[0]?.id ?? "k1";
				} catch {
					chunkId = "k1";
				}
				send({
					tool_calls: [{
						index: 0,
						id: "call_knowledge_answer_1",
						type: "function",
						function: {
							name: "knowledge_answer",
							arguments: JSON.stringify({
								question,
								answer: "Q4 营收 1280 万，环比增长 12%。",
								citations: [{ chunkId }]
							})
						}
					}]
				}, "tool_calls");
				res.end();
				return;
			}
			send({ content: "已回答并保存引用。" }, "stop");
			res.end();
		});
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` }));
	});
}

const knowledgeMock = await startKnowledgeServer();
const h = createHarness({ name: "knowledge-qa" });
mkdirSync(h.WORKSPACE_DIR, { recursive: true });
await h.launch();
const win = h.window();
await h.dismissWhatsNew();

const cwd = join(h.WORKSPACE_DIR, "资料工作区");
mkdirSync(cwd, { recursive: true });
await win.evaluate((target) => window.kami.newTask(target), cwd);
await win.evaluate(async ({ baseUrl }) => {
	await window.kami.saveCustomProvider(
		{
			id: "e2e-knowledge",
			name: "E2E Knowledge",
			baseUrl,
			api: "openai-completions",
			models: [{ id: "mock-model", name: "Mock Model", reasoning: false, vision: false, contextWindow: 128000, maxTokens: 4096 }],
		},
		"sk-e2e-dummy",
	);
	await window.kami.setModel("e2e-knowledge/mock-model");
}, { baseUrl: knowledgeMock.baseUrl });
writeFileSync(join(cwd, "Q4 销售.md"), "# Q4 销售\n\nQ4 营收 1280 万，环比增长 12%。\n");
writeFileSync(join(cwd, "客户反馈.txt"), "客户最关心交付速度与售后响应。\n");

const answer = buildKnowledgeAnswer({
	question: "Q4 营收增长多少？",
	answer: "Q4 营收 1280 万，环比增长 12%。",
	chunks: [
		{
			id: "k1",
			path: "Q4 销售.md",
			name: "Q4 销售.md",
			start: 0,
			end: 30,
			text: "# Q4 销售\n\nQ4 营收 1280 万，环比增长 12%。",
		},
	],
	citationIds: ["k1"],
	sessionId: "sess-knowledge-e2e",
	at: Date.now(),
});
saveKnowledgeAnswer(answer, { dir: join(h.CONFIG_DIR, "knowledge-answers") });

async function setTheme(pref) {
	await win.evaluate(async (value) => {
		localStorage.setItem("zw:theme-pref", value);
		document.documentElement.setAttribute("data-theme", value);
		window.dispatchEvent(new CustomEvent("zw:theme-changed"));
		await window.kami.setThemePreference(value);
	}, pref);
	await waitUntil(
		() => win.evaluate((value) => document.documentElement.getAttribute("data-theme") === value, pref),
		{ timeout: 10_000, desc: `主题切到 ${pref}` },
	);
}

function readView() {
	return win.evaluate(() => {
		const root = document.querySelector(".knowledge-view");
		if (root === null) return null;
		return {
			indexTitle: (root.querySelector(".knowledge-index-title")?.textContent ?? "").trim(),
			indexDetail: (root.querySelector(".knowledge-index-detail")?.textContent ?? "").trim(),
			buildText: (root.querySelector(".knowledge-index-panel .primary-btn")?.textContent ?? "").trim(),
			answers: [...root.querySelectorAll(".knowledge-answer-item")].map((node) => ({
				question: node.querySelector(".knowledge-answer-question")?.textContent ?? "",
				meta: node.querySelector(".knowledge-answer-meta")?.textContent ?? "",
				selected: node.classList.contains("selected"),
			})),
			answerQuestion: (root.querySelector(".knowledge-answer h2")?.textContent ?? "").trim(),
			answerText: (root.querySelector(".knowledge-answer-text")?.textContent ?? "").trim(),
			citations: [...root.querySelectorAll(".knowledge-citation")].map((node) => ({
				text: (node.textContent ?? "").trim(),
				selected: node.classList.contains("selected"),
			})),
			sourceName: (root.querySelector(".knowledge-source-name")?.textContent ?? "").trim(),
			sourceRange: (root.querySelector(".knowledge-source-range")?.textContent ?? "").trim(),
			sourceText: (root.querySelector(".knowledge-source-text")?.textContent ?? "").trim(),
			questionDisabled: root.querySelector(".knowledge-question")?.disabled === true
		};
	});
}

await h.check("资料问答：入口、索引状态与回答引用", async () => {
	const clicked = await win.evaluate(() => {
		const button = [...document.querySelectorAll(".sidebar-nav button")].find(
			(node) => (node.textContent ?? "").trim() === "资料问答",
		);
		if (button === undefined) return false;
		button.click();
		return true;
	});
	assert.equal(clicked, true, "侧栏没有「资料问答」入口");
	await waitUntil(
		() => readView().then((state) => (state !== null && state.indexTitle !== "" ? state : null)),
		{ timeout: 15_000, desc: "资料问答挂载" },
	);
	const view = await readView();
	assert.equal(view.indexTitle, "还没有建立索引");
	assert.equal(view.buildText, "建立索引");
	assert.deepEqual(view.answers.map((item) => item.question), ["Q4 营收增长多少？"]);
	assert.equal(view.answers[0].meta, "1 条引用");
	assert.equal(view.answerQuestion, "Q4 营收增长多少？");
	assert.match(view.answerText, /1280/);
	assert.deepEqual(view.citations.map((item) => item.selected), [true]);
	assert.equal(view.sourceName, "Q4 销售.md");
	assert.match(view.sourceText, /Q4 营收 1280 万/);
	await h.shoot("knowledge-light");

	await setTheme("dark");
	await h.waitForSettled();
	await h.shoot("knowledge-dark");
	await setTheme("light");
});

await h.check("资料问答：建立索引后状态更新", async () => {
	const clicked = await win.evaluate(() => {
		const button = document.querySelector(".knowledge-index-panel .primary-btn");
		if (button === null || button.disabled) return false;
		button.click();
		return true;
	});
	assert.equal(clicked, true, "建立索引按钮不可点");
	const view = await waitUntil(
		() =>
			readView().then((state) =>
				state !== null && state.indexTitle.includes("已索引 2 个文件") ? state : null,
			),
		{ timeout: 90_000, interval: 500, desc: "索引建立完成" },
	);
	assert.match(view.indexDetail, /建立于/);
	assert.equal(view.buildText, "重建索引");
	assert.equal(view.questionDisabled, false);
	assert.deepEqual(view.answers.map((item) => item.question), ["Q4 营收增长多少？"]);
});

await h.check("资料问答：重建索引包含新文件", async () => {
	writeFileSync(join(cwd, "新增资料.md"), "# 新增\n\n新增资料里写了交付周期。\n");
	const clicked = await win.evaluate(() => {
		const button = document.querySelector(".knowledge-index-panel .primary-btn");
		if (button === null || button.disabled) return false;
		button.click();
		return true;
	});
	assert.equal(clicked, true);
	const view = await waitUntil(
		() => readView().then((state) => (state !== null && state.indexTitle.includes("已索引 3 个文件") ? state : null)),
		{ timeout: 90_000, interval: 500, desc: "重建后包含新文件" },
	);
	assert.equal(view.buildText, "重建索引");
});

await h.check("资料问答：mock 模型检索并回答，引用可点开", async () => {
	const sent = await win.evaluate(() => {
		const input = document.querySelector(".knowledge-question");
		if (input === null) return false;
		const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
		setter.call(input, "营收增长了多少？");
		input.dispatchEvent(new window.Event("input", { bubbles: true }));
		const button = [...document.querySelectorAll(".knowledge-ask button")].find(
			(node) => (node.textContent ?? "").trim() === "提问",
		);
		if (button === undefined || button.disabled) return false;
		button.click();
		return true;
	});
	assert.equal(sent, true, "提问按钮不可用");
	const view = await waitUntil(
		() =>
			readView().then((state) =>
				state !== null && state.answerQuestion === "营收增长了多少？" && state.answerText.includes("1280")
					? state
					: null,
			),
		{ timeout: 90_000, interval: 500, desc: "mock 模型回答出现" },
	);
	assert.ok(view.citations.length >= 1, "回答没有引用");
	const clicked = await win.evaluate(() => {
		const chip = document.querySelector(".knowledge-citation");
		if (chip === null) return false;
		chip.click();
		return true;
	});
	assert.equal(clicked, true);
	const source = await waitUntil(
		() => readView().then((state) => (state !== null && state.sourceText.includes("1280") ? state : null)),
		{ timeout: 10_000, desc: "引用片段可见" },
	);
	assert.match(source.sourceName, /销售/);
});

await h.check("资料问答：引用可点开原文片段", async () => {
	const clicked = await win.evaluate(() => {
		const chip = document.querySelector(".knowledge-citation");
		if (chip === null) return false;
		chip.click();
		return true;
	});
	assert.equal(clicked, true, "找不到引用 chip");
	const view = await waitUntil(
		() => readView().then((state) => (state !== null && state.sourceText !== "" ? state : null)),
		{ timeout: 10_000, desc: "右侧显示原文片段" },
	);
	assert.match(view.sourceText, /Q4 营收 1280 万/);
	assert.match(view.sourceRange, /第 1–\d+ 字符/);
});

await h.finish();
