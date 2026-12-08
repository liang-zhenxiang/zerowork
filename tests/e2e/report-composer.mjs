/**
 * 成稿工作台（#617）的真实 Electron 用例。
 *
 * 只验证「只有真跑起来才暴露」的接线：侧栏入口、三步式布局、草稿回显、章节编辑
 * 保存、来源 chip 与亮暗截图。资料读取 / 引用校验由单测覆盖；生成 docx 在 #618
 * 的 e2e 里验证。
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildReportDraft, reviseReportDraft, saveReportDraft } from "../../src/main/daemon/report-drafts.js";
import { collectReportSources } from "../../src/main/daemon/report-sources.js";
import JSZip from "jszip";
import { createHarness, waitUntil } from "./lib/harness.mjs";

/** 只为了「打磨」这条 e2e：收到含打磨指令的消息时返回 report_revise 工具调用。 */
function startPolishServer() {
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
			const base = { id: `chatcmpl-report-${Date.now()}`, object: "chat.completion.chunk", created: 0, model: "mock-model" };
			const send = (delta, finish = null) => {
				res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
			};
			const messages = parsed?.messages ?? [];
			send({ role: "assistant", content: "" });
			let intentIndex = -1;
			messages.forEach((message, index) => {
				if (message.role === "user" && JSON.stringify(message.content ?? "").includes("打磨指令：")) intentIndex = index;
			});
			const afterIntent = intentIndex === -1 ? [] : messages.slice(intentIndex + 1);
			const rawContent = intentIndex === -1 ? "" : messages[intentIndex].content;
			const text = Array.isArray(rawContent)
				? rawContent.map((part) => part?.text ?? "").join("\n")
				: String(rawContent ?? "");
			if (afterIntent.some((message) => message.role === "tool")) {
				send({ content: "已打磨并保存为新版本。" }, "stop");
				res.end();
				return;
			}
			const id = /草稿 id：(report-[a-z0-9-]+)/u.exec(text)?.[1] ?? "";
			const instruction =
				text.split("\n").find((line) => line.startsWith("打磨指令："))?.slice("打磨指令：".length) ?? "打磨";
			const jsonAt = text.indexOf('{"goal"');
			let sections = [];
			if (jsonAt >= 0) {
				try {
					const payload = JSON.parse(text.slice(jsonAt).trim());
					sections = payload.sections ?? [];
				} catch {
					sections = [];
				}
			}
			if (sections.length > 0) sections[0].heading = `${sections[0].heading}（已打磨）`;
			send({
				tool_calls: [
					{
						index: 0,
						id: "call_report_revise_1",
						type: "function",
						function: {
							name: "report_revise",
							arguments: JSON.stringify({ id, instruction, sections }),
						},
					},
				],
			}, "tool_calls");
			res.end();
		});
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` }));
	});
}

const polishMock = await startPolishServer();
const h = createHarness({ name: "report-composer" });
mkdirSync(h.WORKSPACE_DIR, { recursive: true });

await h.launch();
const win = h.window();
await h.dismissWhatsNew();

/* 显式指定一个工作区内的目录：启动默认 cwd 为空，成稿需要真实的工作区文件。 */
await win.evaluate(async ({ baseUrl }) => {
	await window.kami.saveCustomProvider(
		{
			id: "e2e-report",
			name: "E2E Report",
			baseUrl,
			api: "openai-completions",
			models: [{ id: "mock-model", name: "Mock Model", reasoning: false, vision: false, contextWindow: 128000, maxTokens: 4096 }],
		},
		"sk-e2e-dummy",
	);
	await window.kami.setModel("e2e-report/mock-model");
}, { baseUrl: polishMock.baseUrl });

const cwd = join(h.WORKSPACE_DIR, "成稿工作区");
mkdirSync(cwd, { recursive: true });
await win.evaluate((target) => window.kami.newTask(target), cwd);

writeFileSync(join(cwd, "Q4 销售.md"), "# Q4 销售\n\nQ4 营收 1280 万，环比增长 12%。\n");
writeFileSync(join(cwd, "客户反馈.txt"), "客户最关心交付速度与售后响应。\n");
writeFileSync(join(cwd, "忽略我.exe"), "not a report source");

const collected = await collectReportSources({
	cwd,
	paths: ["Q4 销售.md", "客户反馈.txt"],
});
const seeded = buildReportDraft({
	goal: "整理 Q4 销售复盘，给管理层一页结论",
	template: "analysis",
	sources: collected.sources,
	sections: [
		{
			heading: "结论",
			points: [
				{
					text: "Q4 营收 1280 万，环比增长 12%。",
					sourceIds: ["s1"],
					evidence: [{ sourceId: "s1", quote: "Q4 营收 1280 万，环比增长 12%。" }],
				},
				{
					text: "客户最关心交付速度与售后响应。",
					sourceIds: ["s2"],
					evidence: [{ sourceId: "s2", quote: "客户最关心交付速度与售后响应。" }],
				},
			],
		},
		{
			heading: "下一步",
			points: [
				{
					text: "把交付周期作为下季度重点。",
					sourceIds: ["s2"],
					evidence: [{ sourceId: "s2", quote: "客户最关心交付速度与售后响应。" }],
				},
			],
		},
	],
	sessionId: "sess-report-e2e",
	at: Date.now(),
});
saveReportDraft(seeded, { dir: join(h.CONFIG_DIR, "reports") });
/* 造一个历史版本，验证工作台的版本切换；内容不变，避免影响后续断言。 */
reviseReportDraft(
	seeded.id,
	{ instruction: "初始校准", goal: seeded.goal, template: seeded.template, sections: seeded.sections },
	{ dir: join(h.CONFIG_DIR, "reports") },
);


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

async function openReport() {
	const clicked = await win.evaluate(() => {
		const button = [...document.querySelectorAll(".sidebar-nav button")].find(
			(node) => (node.textContent ?? "").trim() === "成稿",
		);
		if (button === undefined) return false;
		button.click();
		return true;
	});
	assert.equal(clicked, true, "侧栏没有「成稿」入口");
	return waitUntil(
		() => win.evaluate(() => document.querySelector(".report-composer-view") !== null),
		{ timeout: 10_000, desc: "成稿工作台挂载" },
	);
}

function readView() {
	return win.evaluate(() => {
		const root = document.querySelector(".report-composer-view");
		if (root === null) return null;
		return {
			steps: [...root.querySelectorAll(".report-step")].map((node) => ({
				text: (node.textContent ?? "").trim(),
				active: node.classList.contains("active"),
			})),
			chips: [...root.querySelectorAll(".report-source-chip .report-source-name")].map((node) => node.textContent),
			fileRows: [...root.querySelectorAll(".report-file-row")].map((node) => ({
				text: (node.textContent ?? "").trim(),
				selected: node.classList.contains("selected"),
			})),
			goal: root.querySelector(".report-goal-input")?.value ?? "",
			templates: [...root.querySelectorAll(".report-template-card")].map((node) => ({
				text: (node.querySelector("strong")?.textContent ?? "").trim(),
				selected: node.classList.contains("selected"),
			})),
			outlineGoal: (root.querySelector(".report-outline-meta strong")?.textContent ?? "").trim(),
			outlineMeta: (root.querySelector(".report-outline-meta span")?.textContent ?? "").trim(),
			sectionCards: [...root.querySelectorAll("[data-report-section]")].map((node) => ({
				heading: node.querySelector(".report-heading-input")?.value ?? "",
				points: [...node.querySelectorAll(".report-point-text")].map((point) => point.value),
				sources: [...node.querySelectorAll(".report-point-source")].map((source) =>
					(source.textContent ?? "").replace("×", "").trim(),
				),
			})),
			warnings: [...root.querySelectorAll(".report-warnings li")].map((node) => (node.textContent ?? "").trim()),
			evidenceCount: root.querySelectorAll(".report-evidence-quote").length,
			verifiedCount: [...root.querySelectorAll(".report-evidence-verified")].filter((node) => (node.textContent ?? "").trim() === "已核对").length,
			versionOptions: [...root.querySelectorAll(".report-version-select option")].map((node) => (node.textContent ?? "").trim()),
			legacyBadge: (root.querySelector(".report-legacy-badge")?.textContent ?? "").trim(),
			headingDisabled: root.querySelector(".report-heading-input")?.disabled === true,
			polishInput: root.querySelector(".report-polish-input") !== null,
			versionBanner: (root.querySelector(".report-version-banner")?.textContent ?? "").trim(),
			composeText: (root.querySelector(".report-compose-action .primary-btn")?.textContent ?? "").trim(),
		};
	});
}

async function readyPython() {
	const info = await win.evaluate(async () => {
		const snapshot = await globalThis.kami.runtimesSnapshot();
		const item = (snapshot?.items ?? []).find((entry) => entry.id === "python");
		return { kind: item?.status?.kind, exe: item?.executable };
	});
	return info.kind === "ready" && info.exe ? info : null;
}

async function clickCompose() {
	const clicked = await win.evaluate(() => {
		const button = document.querySelector(".report-compose-action .primary-btn");
		if (button === null || button.disabled) return false;
		button.click();
		return true;
	});
	assert.equal(clicked, true, "生成按钮不可点");
}

await h.check("成稿：侧栏入口、草稿回显与三步式布局", async () => {
	await openReport();
	await h.waitForSettled();
	const view = await waitUntil(
		() => readView().then((state) => (state !== null && state.sectionCards.length === 2 ? state : null)),
		{ timeout: 15_000, desc: "草稿回显出两节" },
	);
	assert.equal(view.steps.length, 3, "应有三步");
	assert.equal(view.steps[2].active, true, "已有草稿时应停在第 3 步");
	assert.deepEqual(view.chips, ["Q4 销售.md", "客户反馈.txt"], "来源 chip 不对");
	assert.equal(view.goal, "整理 Q4 销售复盘，给管理层一页结论");
	assert.equal(view.outlineGoal, "整理 Q4 销售复盘，给管理层一页结论");
	assert.match(view.outlineMeta, /来源 2 份 · 章节 2 节/);
	assert.deepEqual(
		view.templates.map((item) => [item.text, item.selected]),
		[["简报", false], ["周报", false], ["分析报告", true]],
		"模板选中态应回显 analysis",
	);
	assert.deepEqual(view.sectionCards[0], {
		heading: "结论",
		points: ["Q4 营收 1280 万，环比增长 12%。", "客户最关心交付速度与售后响应。"],
		sources: ["Q4 销售.md", "客户反馈.txt"],
	});
	assert.deepEqual(view.warnings, []);
	assert.equal(view.composeText, "生成 Word 文档");
	assert.equal(view.evidenceCount, 3, "每个要点的原文证据都应显示");
	assert.equal(view.verifiedCount, 3, "证据应标记为已核对");
	assert.deepEqual(view.versionOptions, ["版本 2（当前）", "版本 1 · 初始生成"], "版本选择器不对");
	assert.equal(view.legacyBadge, "", "v2 草稿不该显示旧版标记");
	assert.equal(view.polishInput, true, "应提供打磨输入");
	// 文件清单只出现支持的格式，且已选两项
	assert.equal(view.fileRows.some((row) => row.text.includes("忽略我.exe")), false);
	assert.equal(view.fileRows.filter((row) => row.selected).length, 2);
	await h.shoot("report-composer-light");

	await setTheme("dark");
	await h.waitForSettled();
	await h.shoot("report-composer-dark");
	await setTheme("light");
});

await h.check("成稿：历史版本只读预览与恢复", async () => {
	const switched = await win.evaluate(() => {
		const select = document.querySelector(".report-version-select");
		if (select === null) return false;
		const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value").set;
		setter.call(select, "1");
		select.dispatchEvent(new window.Event("change", { bubbles: true }));
		return true;
	});
	assert.equal(switched, true, "找不到版本选择器");
	const preview = await waitUntil(
		() => readView().then((state) => (state !== null && state.versionBanner.includes("版本 1") ? state : null)),
		{ timeout: 10_000, desc: "切到版本 1" },
	);
	assert.match(preview.versionBanner, /只读/);
	assert.equal(preview.headingDisabled, true, "历史版本应只读");
	const restored = await win.evaluate(() => {
		const button = [...document.querySelectorAll(".report-version-banner button")].find(
			(node) => (node.textContent ?? "").trim() === "恢复此版本",
		);
		if (button === undefined) return false;
		button.click();
		return true;
	});
	assert.equal(restored, true, "找不到恢复按钮");
	const back = await waitUntil(
		() => readView().then((state) => (state !== null && state.versionBanner === "" ? state : null)),
		{ timeout: 10_000, desc: "恢复后回到当前版本" },
	);
	assert.equal(back.headingDisabled, false);
	const list = await win.evaluate(() => window.kami.listReportDrafts());
	const entry = list.find((item) => item.goal === "整理 Q4 销售复盘，给管理层一页结论");
	const full = await win.evaluate(({ id }) => window.kami.readReportDraft(id), { id: entry.id });
	assert.equal(full.sections[0].heading, "结论", "恢复版本没有写回章节");
});

await h.check("成稿：一句指令打磨并保存新版本", async () => {
	const typed = await win.evaluate(() => {
		const input = document.querySelector(".report-polish-input");
		if (input === null) return false;
		const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
		setter.call(input, "把结论压缩成两条");
		input.dispatchEvent(new window.Event("input", { bubbles: true }));
		const button = [...document.querySelectorAll(".report-polish button")].find(
			(node) => (node.textContent ?? "").trim() === "打磨",
		);
		if (button === undefined || button.disabled) return false;
		button.click();
		return true;
	});
	assert.equal(typed, true, "打磨按钮不可用");
	const polished = await waitUntil(
		() =>
			readView().then((state) =>
				state !== null && state.versionOptions[0] === "版本 3（当前）" ? state : null,
			),
		{ timeout: 90_000, interval: 500, desc: "打磨后出现版本 3" },
	);
	assert.equal(polished.sectionCards[0].heading, "结论（已打磨）", "打磨后的章节没有刷新");
	assert.equal(polished.evidenceCount, 3, "打磨后证据不应丢失");
	assert.deepEqual(polished.versionOptions.slice(0, 2), ["版本 3（当前）", "版本 2 · 初始校准"]);
});

await h.check("成稿：编辑章节后自动保存回草稿", async () => {
	await h.waitForSettled();
	const typed = await win.evaluate(() => {
		const input = document.querySelector(".report-heading-input");
		if (input === null) return false;
		const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
		setter.call(input, "本周结论");
		input.dispatchEvent(new window.Event("input", { bubbles: true }));
		return true;
	});
	assert.equal(typed, true, "找不到章节标题输入框");
	const full = await waitUntil(
		async () => {
			const list = await win.evaluate(() => window.kami.listReportDrafts());
			const entry = list.find((item) => item.id !== undefined && item.goal === "整理 Q4 销售复盘，给管理层一页结论");
			if (entry === undefined) return null;
			const draft = await win.evaluate(({ id }) => window.kami.readReportDraft(id), { id: entry.id });
			return draft?.sections?.[0]?.heading === "本周结论" ? draft : null;
		},
		{ timeout: 15_000, interval: 400, desc: "章节标题保存回草稿" },
	);
	assert.equal(full.sections[0].heading, "本周结论", "编辑没有保存回草稿");
	assert.equal(full.sections[1].heading, "下一步", "其它章节被误改");
});

await h.check("成稿：生成 Word、来源附录与重名不覆盖", async () => {
	const label = "成稿：生成 Word、来源附录与重名不覆盖";
	const py = await readyPython();
	if (py === null) {
		h.skip(label, "Python 运行时未就绪：成稿生成需要内置运行时");
	}
	await clickCompose();
	const first = join(cwd, "整理 Q4 销售复盘，给管理层一页结论.docx");
	await waitUntil(() => (existsSync(first) ? true : null), {
		timeout: 90_000,
		interval: 500,
		desc: "第一份成稿写入工作区",
	});
	const bytes = readFileSync(first);
	const zip = await JSZip.loadAsync(bytes);
	const xml = await zip.file("word/document.xml").async("string");
	/* docx 会把一句话拆进多个 w:t；先拼回纯文本再断言。 */
	const text = [...xml.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/gu)].map((match) => match[1]).join("");
	assert.match(text, /本周结论/, "编辑后的章节标题没有进成稿");
	assert.match(text, /资料来源/, "成稿缺少来源附录");
	assert.match(text, /Q4 销售\.md/, "来源附录没有列出原文");
	assert.match(text, /附：证据摘录/, "成稿缺少证据摘录附录");
	assert.match(text, /“Q4 营收 1280 万，环比增长 12%。”/, "证据摘录没有列出原文引文");
	const composedName = await waitUntil(
		() => win.evaluate(() => document.querySelector(".report-composed-name")?.textContent ?? "").then((value) => (value === "" ? null : value)),
		{ timeout: 15_000, interval: 300, desc: "界面显示已生成的文档名" },
	);
	assert.match(composedName, /整理 Q4 销售复盘，给管理层一页结论\.docx/);
	await h.shoot("report-composer-composed");

	/* 再点一次：不覆盖旧文件，追加「（成稿 2）」。 */
	await clickCompose();
	const second = join(cwd, "整理 Q4 销售复盘，给管理层一页结论（成稿 2）.docx");
	await waitUntil(() => (existsSync(second) ? true : null), {
		timeout: 90_000,
		interval: 500,
		desc: "第二次生成追加新文件",
	});
	assert.equal(existsSync(first), true, "第二次生成覆盖/删除了旧文件");
});

await h.finish();
