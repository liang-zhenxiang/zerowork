/**
 * 资料问答工作台（#642）的真实 Electron 用例：入口、索引状态、建立索引、
 * 回答与可点引用。检索/回答工具链由单测与 #643 的 mock 模型覆盖。
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildKnowledgeAnswer, saveKnowledgeAnswer } from "../../src/main/daemon/knowledge-answers.js";
import { createHarness, waitUntil } from "./lib/harness.mjs";

const h = createHarness({ name: "knowledge-qa" });
mkdirSync(h.WORKSPACE_DIR, { recursive: true });
await h.launch();
const win = h.window();
await h.dismissWhatsNew();

const cwd = join(h.WORKSPACE_DIR, "资料工作区");
mkdirSync(cwd, { recursive: true });
await win.evaluate((target) => window.kami.newTask(target), cwd);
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
	assert.match(view.sourceRange, /第 1–30 字符/);
});

await h.finish();
