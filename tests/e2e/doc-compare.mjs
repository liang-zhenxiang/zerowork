/**
 * 文档对照台（#667）的真实 Electron 用例。
 *
 * 只验证「只有真跑起来才暴露」的那层接线：命令面板入口、两个来源选择器、双栏
 * 渲染、统计与引擎同口径、变更导航、同步滚动开关、浅色/深色截图、文件历史
 * 详情里的「和当前文件对照」入口，以及审阅单导出后的 docx 重新解析与重名不覆盖。
 *
 * 引擎的对齐 / 内联差异 / 上限由 `tests/unit/doc-compare.test.mjs` 覆盖；来源
 * 清单的递归 / 跳过目录 / 截断由 `tests/unit/doc-compare-sources.test.mjs` 覆盖。
 * 这里**用同一个引擎函数**算出期望值，再和 DOM 上的统计、行数、导航下标逐条比 ——
 * 「界面自己算了一遍」的漂移会当场变红。
 *
 * ## 版本夹具为什么直接调 recordVersion
 *
 * 「文件历史」入口需要一个版本快照。走 mock 模型 + write 工具要 3 轮对话、每轮
 * 1 秒以上，而这层测的不是「write 工具会不会留版本」（`file-history.mjs` 已覆盖），
 * 而是「从文件历史进入时两侧来源预填正确」。于是直接写 meta + 内容文件，把
 * 前置条件压到最小；`ZEROWORK_CONFIG_DIR` 与 Electron 进程共用同一个隔离目录。
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import JSZip from "jszip";
import { versionsDir } from "../../src/main/daemon/config-paths.js";
import { compareDocuments } from "../../src/main/daemon/doc-compare.js";
import { listVersionFiles, readVersionFile, recordVersion } from "../../src/main/daemon/version-store.js";
import { changeRows, statsText } from "../../src/renderer/src/doc-compare-core.js";
import { createHarness, waitUntil } from "./lib/harness.mjs";

/**
 * mock 模型（#668）：先调 doc_compare_read 拿差异块，再调 doc_compare_explain
 * 保存一条逐字引用，最后回文本。引文直接取自工具返回的该侧原文 —— 这样
 * 「界面能点开高亮」与「存储核验通过」是同一条数据。
 */
function startExplainServer() {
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
			const base = { id: `chatcmpl-doc-compare-${Date.now()}`, object: "chat.completion.chunk", created: 0, model: "mock-model" };
			const send = (delta, finish = null) => {
				res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
			};
			const messages = parsed?.messages ?? [];
			send({ role: "assistant", content: "" });
			let intentIndex = -1;
			messages.forEach((message, index) => {
				if (message.role === "user" && JSON.stringify(message.content ?? "").includes("doc_compare_read")) intentIndex = index;
			});
			const intentText = intentIndex === -1
				? ""
				: Array.isArray(messages[intentIndex].content)
					? messages[intentIndex].content.map((part) => part?.text ?? "").join("\n")
					: String(messages[intentIndex].content ?? "");
			const compareId = /对照 id：([^\s]+)/u.exec(intentText)?.[1] ?? "";
			const afterIntent = intentIndex === -1 ? [] : messages.slice(intentIndex + 1);
			const toolMessages = afterIntent.filter((message) => message.role === "tool");
			if (toolMessages.length === 0) {
				send({
					tool_calls: [{
						index: 0,
						id: "call_doc_compare_read_1",
						type: "function",
						function: { name: "doc_compare_read", arguments: JSON.stringify({ id: compareId }) }
					}]
				}, "tool_calls");
				res.end();
				return;
			}
			if (toolMessages.length === 1) {
				const content = toolMessages[0].content;
				const text = Array.isArray(content) ? content.map((part) => part?.text ?? "").join("") : String(content ?? "");
				let row;
				try {
					const payload = JSON.parse(text.replace(/^[^{]*/u, ""));
					row = payload.rows?.[0];
				} catch {
					row = undefined;
				}
				const side = row?.leftText?.trim().length >= 8 ? "left" : "right";
				const source = side === "left" ? row?.leftText ?? "" : row?.rightText ?? "";
				const quote = source.slice(0, Math.min(12, source.length));
				send({
					tool_calls: [{
						index: 0,
						id: "call_doc_compare_explain_1",
						type: "function",
						function: {
							name: "doc_compare_explain",
							arguments: JSON.stringify({
								id: compareId,
								summary: "这一处把旧的说法改写成了新的说法。",
								citations: [{ hunkId: row?.hunkId ?? "h0", side, quote }]
							})
						}
					}]
				}, "tool_calls");
				res.end();
				return;
			}
			send({ content: "已保存变更说明。" }, "stop");
			res.end();
		});
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` }));
	});
}

const explainMock = await startExplainServer();

const h = createHarness({ name: "doc-compare" });
/*
 * 与 Electron 进程共用同一个隔离配置目录：版本存储（versions/）必须落在同一处，
 * 否则渲染层调 listFileHistory 会读到空的真实家目录。
 */
process.env.ZEROWORK_CONFIG_DIR = h.CONFIG_DIR;

const LEFT_NAME = "销售复盘-初稿.md";
const RIGHT_NAME = "销售复盘-终稿.md";
const LEFT_TEXT = "# 销售复盘\n\nQ4 营收 1280 万。\n\n团队保持稳定。\n\n下一步：扩招。\n";
const RIGHT_TEXT = "# 销售复盘\n\nQ4 营收 1680 万。\n\n团队保持稳定。\n\n下一步：扩招渠道。\n";

/** macOS 用 ⌘（Meta），Windows/Linux 用 Ctrl —— 与 app.js 的 PALETTE_MOD 同口径。 */
const MOD = process.platform === "darwin" ? "Meta" : "Control";

await h.launch();
const win = h.window();
await h.dismissWhatsNew();

const cwd = join(h.WORKSPACE_DIR, "对照工作区");
mkdirSync(cwd, { recursive: true });
await win.evaluate((target) => window.kami.newTask(target), cwd);
writeFileSync(join(cwd, LEFT_NAME), LEFT_TEXT, "utf8");
writeFileSync(join(cwd, RIGHT_NAME), RIGHT_TEXT, "utf8");

/** 引擎对同一对夹具给出的权威结果 —— 下面所有统计断言都以它为准。 */
const expected = await compareDocuments({
	left: { kind: "file", path: LEFT_NAME },
	right: { kind: "file", path: RIGHT_NAME },
	workspaceDir: cwd,
});
assert.equal(expected.ok, true, `夹具对照失败：${JSON.stringify(expected)}`);
const expectedStats = statsText(expected.result.stats);
const expectedChangeIndices = changeRows(expected.result.rows);
assert.ok(expectedChangeIndices.length >= 2, `夹具应至少有 2 处变更，实际 ${expectedChangeIndices.length}`);

const clickByText = (selector, text) =>
	win.evaluate(
		({ selector, text }) => {
			const node = [...document.querySelectorAll(selector)].find((el) => (el.textContent ?? "").includes(text));
			if (node === undefined || node.disabled === true) return false;
			node.click();
			return true;
		},
		{ selector, text },
	);

const clickTrigger = (index) =>
	win.evaluate((i) => {
		const node = document.querySelectorAll(".dc-picker-trigger")[i];
		if (node === undefined || node.disabled === true) return false;
		node.click();
		return true;
	}, index);

const activeRowIndex = () =>
	win.evaluate(() => {
		const node = document.querySelector(".dc-row-active");
		if (node === null) return null;
		return Number(node.getAttribute("data-dc-row"));
	});

const setTheme = async (pref) => {
	await win.evaluate((value) => {
		void window.kami?.setThemePreference?.(value);
		document.documentElement.setAttribute("data-theme", value);
	}, pref);
	await h.waitForSettled();
	await waitUntil(
		() => win.evaluate((value) => document.documentElement.getAttribute("data-theme") === value, pref),
		{ timeout: 5_000, desc: `data-theme 切到 ${pref}` },
	);
};

/** 内置 Python 运行时是否就绪（审阅单导出需要它；未就绪时整条 check 跳过）。 */
async function readyPython() {
	const info = await win.evaluate(async () => {
		const snapshot = await globalThis.kami.runtimesSnapshot();
		const item = (snapshot?.items ?? []).find((entry) => entry.id === "python");
		return { kind: item?.status?.kind, exe: item?.executable };
	});
	return info.kind === "ready" && info.exe ? info : null;
}

/** 改窗口尺寸并等布局稳定（与 gui-library-gallery 同一手法）。 */
async function resizeWindow(width, height) {
	return win.evaluate(
		({ w, h: h2 }) =>
			new Promise((resolve) => {
				window.resizeTo(w, h2);
				let last = "";
				let stable = 0;
				const onResize = () => {
					stable = 0;
				};
				const tick = () => {
					const now = `${window.innerWidth}x${window.innerHeight}`;
					stable = now === last ? stable + 1 : 0;
					last = now;
					if (stable >= 2) {
						window.removeEventListener("resize", onResize);
						resolve({ width: window.innerWidth, height: window.innerHeight });
						return;
					}
					window.requestAnimationFrame(tick);
				};
				window.addEventListener("resize", onResize);
				window.requestAnimationFrame(tick);
			}),
		{ w: width, h: height },
	);
}

/* ══ ① 命令面板入口 ══════════════════════════════════════════════════ */
await h.check("① 命令面板「打开文档对照」进入对照台", async () => {
	await win.keyboard.press(`${MOD}+k`);
	await waitUntil(() => win.evaluate(() => document.querySelector(".command-palette-input") !== null), {
		timeout: 10_000,
		desc: "命令面板出现",
	});
	await win.locator(".command-palette-input").fill("文档对照");
	await waitUntil(
		() =>
			win.evaluate(() =>
				[...document.querySelectorAll('.command-palette [role="option"]')].some((el) =>
					(el.textContent ?? "").includes("打开文档对照"),
				),
			),
		{ timeout: 10_000, desc: "面板里出现「打开文档对照」" },
	);
	await win.keyboard.press("Enter");
	const mounted = await waitUntil(
		() => win.evaluate(() => document.querySelector("[data-doc-compare]") !== null),
		{ timeout: 15_000, desc: "对照台挂载" },
	);
	assert.equal(mounted, true, "对照台没有挂载");
	const title = await win.evaluate(() => document.querySelector(".dc-title h1")?.textContent ?? "");
	assert.equal(title, "文档对照");
});

/* ══ ② 两侧来源选择器 ═════════════════════════════════════════════════ */
await h.check("② 两个来源选择器：工作区文件 tab 能选中左右两侧", async () => {
	await waitUntil(
		() => win.evaluate(() => document.querySelectorAll(".dc-picker-trigger").length === 2),
		{ timeout: 15_000, desc: "两个来源选择器挂载" },
	);
	assert.equal(await clickTrigger(0), true, "左侧来源按钮不可点");
	await waitUntil(
		() => win.evaluate(() => [...document.querySelectorAll(".dc-picker-row")].length >= 2),
		{ timeout: 15_000, desc: "来源清单加载完成" },
	);
	assert.equal(await clickByText(".dc-picker-pop .dc-picker-row", LEFT_NAME), true, "选不中左侧文件");
	await waitUntil(
		() => win.evaluate((name) => (document.querySelectorAll(".dc-picker-value")[0]?.textContent ?? "") === name, LEFT_NAME),
		{ timeout: 5_000, desc: "左侧来源回填" },
	);
	assert.equal(await clickTrigger(1), true, "右侧来源按钮不可点");
	assert.equal(await clickByText(".dc-picker-pop .dc-picker-row", RIGHT_NAME), true, "选不中右侧文件");
	await waitUntil(
		() => win.evaluate((name) => (document.querySelectorAll(".dc-picker-value")[1]?.textContent ?? "") === name, RIGHT_NAME),
		{ timeout: 5_000, desc: "右侧来源回填" },
	);
});

/* ══ ③ 对照：双栏、统计与引擎一致 ═══════════════════════════════════ */
await h.check("③ 开始对照：双栏渲染，统计与引擎同一口径", async () => {
	assert.equal(await clickByText(".dc-head .primary-btn", "开始对照"), true, "「开始对照」不可点");
	await waitUntil(
		() => win.evaluate(() => document.querySelector(".dc-stats") !== null),
		{ timeout: 20_000, desc: "对照结果出现" },
	);
	const view = await win.evaluate(() => ({
		stats: document.querySelector(".dc-stats")?.textContent ?? "",
		rows: document.querySelectorAll(".dc-row").length,
		del: document.querySelectorAll(".dc-seg-del").length,
		ins: document.querySelectorAll(".dc-seg-ins").length,
		identical: document.querySelector(".dc-banner-ok") !== null,
	}));
	assert.equal(view.stats, expectedStats, `统计应与引擎一致：引擎 ${expectedStats}，界面 ${view.stats}`);
	assert.equal(view.rows, expected.result.rows.length, `行数应与引擎一致：引擎 ${expected.result.rows.length}`);
	assert.ok(view.del > 0, "应有删除片段（.dc-seg-del）");
	assert.ok(view.ins > 0, "应有新增片段（.dc-seg-ins）");
	assert.equal(view.identical, false, "两份文档不同，不该显示 identical 横幅");
	await h.shoot("doc-compare-light");
});

/* ══ ④ 变更导航 ══════════════════════════════════════════════════════ */
await h.check("④ 上一处 / 下一处：跳到引擎给出的变更行并高亮", async () => {
	const total = expectedChangeIndices.length;
	// 结果出来时自动落在第一处，而不是「0 / N」的无落点状态。
	await waitUntil(async () => (await activeRowIndex()) === expectedChangeIndices[0], {
		timeout: 5_000,
		desc: `初始应落在第一处变更（期望行 ${expectedChangeIndices[0]}）`,
	});
	const initialCount = await win.evaluate(() => document.querySelector(".dc-nav-count")?.textContent ?? "");
	assert.equal(initialCount, `1 / ${total}`, `初始导航计数应为 1 / ${total}，实际 ${initialCount}`);

	assert.equal(await clickByText(".dc-nav .mini-btn", "下一处"), true, "「下一处」不可点");
	await waitUntil(async () => (await activeRowIndex()) === expectedChangeIndices[1 % total], {
		timeout: 5_000,
		desc: `第二处变更高亮（期望行 ${expectedChangeIndices[1 % total]}）`,
	});
	assert.equal(await clickByText(".dc-nav .mini-btn", "上一处"), true, "「上一处」不可点");
	await waitUntil(async () => (await activeRowIndex()) === expectedChangeIndices[0], {
		timeout: 5_000,
		desc: "回到第一处变更",
	});
	// 两端循环：再往前应回到最后一处。
	assert.equal(await clickByText(".dc-nav .mini-btn", "上一处"), true, "第二次「上一处」不可点");
	await waitUntil(async () => (await activeRowIndex()) === expectedChangeIndices[total - 1], {
		timeout: 5_000,
		desc: "从第一处往前回绕到最后一处",
	});
	const count = await win.evaluate(() => document.querySelector(".dc-nav-count")?.textContent ?? "");
	assert.equal(count, `${total} / ${total}`, `回绕后导航计数应为 ${total} / ${total}，实际 ${count}`);
});

/* ══ ⑤ 同步滚动开关 ══════════════════════════════════════════════════ */
await h.check("⑤ 同步滚动可开关：开是单网格，关是两个独立窗格", async () => {
	assert.equal(await clickByText(".dc-toolbar .mini-btn", "同步滚动：开"), true, "同步滚动开关不可点");
	await waitUntil(
		() => win.evaluate(() => document.querySelectorAll(".dc-pane").length === 2),
		{ timeout: 5_000, desc: "关闭后出现两个独立窗格" },
	);
	const state = await win.evaluate(() => ({
		grid: document.querySelector('[data-dc-scroll="sync"]') !== null,
		panes: document.querySelectorAll(".dc-pane").length,
		label: [...document.querySelectorAll(".dc-toolbar .mini-btn")].map((el) => el.textContent ?? "").join("|"),
	}));
	assert.equal(state.grid, false, "关闭后不该还有单网格");
	assert.equal(state.panes, 2, "关闭后应有两个独立窗格");
	assert.ok(state.label.includes("同步滚动：关"), `开关文案应变成「关」，实际 ${state.label}`);
	assert.equal(await clickByText(".dc-toolbar .mini-btn", "同步滚动：关"), true, "无法重新开启同步滚动");
	await waitUntil(
		() => win.evaluate(() => document.querySelector('[data-dc-scroll="sync"]') !== null),
		{ timeout: 5_000, desc: "重新开启后回到单网格" },
	);
});

/* ══ ⑥ 深色主题 ══════════════════════════════════════════════════════ */
await h.check("⑥ 深色主题下对照台可读（截图 + 像素断言）", async () => {
	await setTheme("dark");
	await h.shoot("doc-compare-dark");
	await setTheme("light");
});

/* ══ ⑦ 文件历史入口 ══════════════════════════════════════════════════ */
await h.check("⑦ 文件历史入口：选中版本与当前文件预填正确", async () => {
	const historyName = "周报.md";
	const historyPath = join(cwd, historyName);
	const oldText = "# 周报\n\n旧版：营收 900 万。\n";
	writeFileSync(historyPath, oldText, "utf8");
	const recorded = recordVersion({ path: historyPath, content: oldText }, { dir: versionsDir() });
	assert.equal(recorded.recorded, true, `版本记录失败：${JSON.stringify(recorded)}`);
	writeFileSync(historyPath, "# 周报\n\n新版：营收 1280 万。\n", "utf8");

	const versionFiles = listVersionFiles({ dir: versionsDir() });
	const entry = versionFiles.files.find((file) => file.name === historyName);
	assert.ok(entry !== undefined, "版本清单里应有周报.md");
	const meta = readVersionFile(entry.key, { dir: versionsDir() });
	const versionId = meta.versions[0].id;
	const expectedHistory = await compareDocuments({
		left: { kind: "version", key: entry.key, versionId },
		right: { kind: "file", path: historyName },
		workspaceDir: cwd,
	});
	assert.equal(expectedHistory.ok, true, `文件历史夹具对照失败：${JSON.stringify(expectedHistory)}`);

	/* 先回到侧栏，再从「文件历史」进 —— 与用户真实路径一致。 */
	await win.evaluate(() => {
		const btn = [...document.querySelectorAll(".sidebar-nav button")].find(
			(node) => (node.textContent ?? "").trim() === "文件历史",
		);
		btn?.click();
	});
	await waitUntil(
		() => win.evaluate(() => document.querySelectorAll(".fh-file-row").length > 0),
		{ timeout: 15_000, desc: "文件历史清单加载" },
	);
	await waitUntil(
		() =>
			win.evaluate(() => {
				const btn = [...document.querySelectorAll(".fh-preview-actions .mini-btn")].find((node) =>
					(node.textContent ?? "").includes("和当前文件对照"),
				);
				return btn !== undefined && btn.disabled !== true;
			}),
		{ timeout: 15_000, desc: "「和当前文件对照」可用" },
	);
	assert.equal(await clickByText(".fh-preview-actions .mini-btn", "和当前文件对照"), true, "点不动「和当前文件对照」");

	await waitUntil(
		() => win.evaluate(() => document.querySelector(".dc-stats") !== null),
		{ timeout: 20_000, desc: "从文件历史进入后自动对照" },
	);
	const view = await win.evaluate(() => ({
		left: document.querySelectorAll(".dc-picker-value")[0]?.textContent ?? "",
		right: document.querySelectorAll(".dc-picker-value")[1]?.textContent ?? "",
		stats: document.querySelector(".dc-stats")?.textContent ?? "",
	}));
	assert.ok(
		view.left.startsWith(`历史快照 · ${historyName} · `) && /· \d{2}-\d{2} \d{2}:\d{2}/.test(view.left),
		`左侧应预填「历史快照 · 文件名 · 时间」（同一文件的两版需要可区分），实际 ${view.left}`,
	);
	assert.equal(view.right, historyName, `右侧应预填当前文件，实际 ${view.right}`);
	assert.equal(
		view.stats,
		statsText(expectedHistory.result.stats),
		`文件历史入口的统计应与引擎一致：引擎 ${statsText(expectedHistory.result.stats)}，界面 ${view.stats}`,
	);
	await h.shoot("doc-compare-history-light");
});

/* ══ ⑧ 窄窗口布局 ════════════════════════════════════════════════════ */
await h.check("⑧ 窄窗口（<900px）：每行上下堆叠，无横向溢出", async () => {
	const before = await win.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
	const actual = await resizeWindow(860, before.height);
	try {
		if (actual.width > 900) {
			// CI 的物理屏可能把窗口钳制在 900 以上 —— 这不是产品缺陷，这一档没验到。
			h.skip("⑧ 窄窗口（<900px）：每行上下堆叠，无横向溢出", `窗口被钳制到 ${actual.width}px，> 900px 断点`);
		}
		const state = await win.evaluate(() => {
			const row = document.querySelector(".dc-row");
			return {
				columns: row === null ? "" : getComputedStyle(row).gridTemplateColumns,
				overflow: document.documentElement.scrollWidth - window.innerWidth,
			};
		});
		// 单列时 grid-template-columns 只有一个轨道；两栏是「A B」两个。
		assert.ok(
			state.columns.split(" ").length <= 1,
			`窄窗下每行应堆叠成单列，实际 ${JSON.stringify(state.columns)}`,
		);
		assert.ok(state.overflow <= 1, `窄窗下不应出现横向溢出，实际多出 ${state.overflow}px`);
	} finally {
		await resizeWindow(before.width, before.height);
	}
});

/* ══ ⑨ AI 变更说明 ══════════════════════════════════════════════════ */
await h.check("⑨ AI 变更说明：mock 模型生成解释，引用可点击高亮", async () => {
	await win.evaluate(
		async ({ baseUrl }) => {
			await window.kami.saveCustomProvider(
				{
					id: "e2e-doc-compare",
					name: "E2E Doc Compare",
					baseUrl,
					api: "openai-completions",
					models: [
						{
							id: "mock-model",
							name: "Mock Model",
							reasoning: false,
							vision: false,
							contextWindow: 128000,
							maxTokens: 4096,
						},
					],
				},
				"sk-e2e-dummy",
			);
			await window.kami.setModel("e2e-doc-compare/mock-model");
		},
		{ baseUrl: explainMock.baseUrl },
	);

	// 默认折叠：先展开说明面板。
	assert.equal(
		await win.evaluate(() => {
			const toggle = document.querySelector(".dc-explain-toggle");
			if (toggle === null) return false;
			toggle.click();
			return true;
		}),
		true,
		"找不到「AI 变更说明」折叠按钮",
	);
	await waitUntil(() => win.evaluate(() => document.querySelector(".dc-explain-body") !== null), {
		timeout: 5_000,
		desc: "说明面板展开",
	});
	const empty = await win.evaluate(() => document.querySelector(".dc-explain-body")?.textContent ?? "");
	assert.match(empty, /还没有解释/u, `空态应显示「还没有解释」，实际 ${empty}`);

	assert.equal(await clickByText(".dc-explain-actions .mini-btn", "让 AI 解释"), true, "「让 AI 解释」不可点");
	const item = await waitUntil(
		() =>
			win.evaluate(() => {
				const node = document.querySelector(".dc-explain-item");
				return node === null
					? null
					: {
							summary: node.querySelector(".dc-explain-summary")?.textContent ?? "",
							citation: node.querySelector(".dc-explain-citation")?.textContent ?? "",
						};
			}),
		{ timeout: 90_000, interval: 500, desc: "mock 模型生成解释" },
	);
	assert.match(item.summary, /改写/u);
	assert.match(item.citation, /^h0 · (左|右) · /u);

	// 落盘可核验：解释确实写进了配置目录，引用是原文连续片段。
	const dir = join(h.CONFIG_DIR, "doc-compares");
	const files = readdirSync(dir).filter((name) => name.endsWith(".json"));
	assert.ok(files.length >= 1, "对照记录没有落盘");
	const records = files.map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")));
	const record = records.find((entry) => Array.isArray(entry.explanations) && entry.explanations.length > 0);
	assert.ok(record !== undefined, "解释没有落盘");
	const citation = record.explanations[0].citations[0];
	const hunk = record.rows.find((row) => row.hunkId === citation.hunkId);
	const sideText = (hunk?.[citation.side] ?? []).map((segment) => segment.text).join("");
	assert.ok(sideText.includes(citation.quote), `引文不在该侧原文中：${citation.quote}`);

	// 点击引用：跳到 hunk 对应行，并高亮该侧原文。
	assert.equal(
		await win.evaluate(() => {
			const chip = document.querySelector(".dc-explain-citation");
			if (chip === null) return false;
			chip.click();
			return true;
		}),
		true,
		"引用不可点",
	);
	const marked = await waitUntil(
		() =>
			win.evaluate(() => {
				const mark = document.querySelector(".dc-quote-mark");
				const active = document.querySelector(".dc-row-active");
				return mark === null || active === null
					? null
					: { text: mark.textContent ?? "", row: active.getAttribute("data-dc-row") };
			}),
		{ timeout: 10_000, desc: "引用高亮出现" },
	);
	assert.ok(marked.text.length > 0, "高亮片段为空");
	assert.ok(Number(marked.row) >= 0, `当前行下标不合法：${marked.row}`);
	await h.shoot("doc-compare-explain-light");
	/* 浅色 / 深色各一张，都带上引用高亮与解释（PRD #669 的截图要求）。 */
	await setTheme("dark");
	await h.shoot("doc-compare-explain-dark");
	await setTheme("light");
});

/* ══ ⑩ 审阅单导出 ════════════════════════════════════════════════════ */
await h.check("⑩ 导出审阅单：docx 可重新解析，重名不覆盖", async () => {
	const label = "⑩ 导出审阅单：docx 可重新解析，重名不覆盖";
	const py = await readyPython();
	if (py === null) {
		h.skip(label, "Python 运行时未就绪：审阅单导出需要内置运行时");
	}

	const before = await win.evaluate(() => ({
		stats: document.querySelector(".dc-stats")?.textContent ?? "",
		summary: document.querySelector(".dc-explain-summary")?.textContent ?? "",
	}));
	assert.notEqual(before.stats, "", "导出前应已有对照统计");
	assert.match(before.summary, /改写/u, "导出前应已有 AI 变更说明");

	assert.equal(await clickByText(".dc-head .mini-btn", "导出审阅单"), true, "「导出审阅单」不可点");
	const first = join(cwd, "文档对照审阅单.docx");
	await waitUntil(() => (existsSync(first) ? true : null), {
		timeout: 90_000,
		interval: 500,
		desc: "审阅单写入工作区",
	});
	const zip = await JSZip.loadAsync(readFileSync(first));
	const xml = await zip.file("word/document.xml").async("string");
	/* docx 会把一句话拆进多个 w:t；先拼回纯文本再断言。 */
	const text = [...xml.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/gu)].map((match) => match[1]).join("");
	/*
	 * 引擎会在中文与拉丁字符之间补空格（字体切换），断言前先去掉全部空白 ——
	 * 否则「周报.md」会被读成「周报 .md」，测试守的是内容而不是排版。
	 */
	const flat = text.replace(/\s+/gu, "");
	const flatStats = before.stats.replace(/\s+/gu, "");
	assert.match(flat, /文档对照审阅单/u, "审阅单缺少标题");
	assert.match(flat, /周报\.md/u, "审阅单缺少来源文件名");
	assert.ok(flat.includes(flatStats), `审阅单统计应与对照台一致：期望 ${before.stats}`);
	assert.match(flat, /旧版：营收900万。/u, "审阅单缺少差异原文");
	assert.ok(flat.includes(before.summary.replace(/\s+/gu, "")), "审阅单缺少 AI 变更说明");
	assert.match(flat, /h0·(左侧|右侧)/u, "审阅单缺少引用出处");

	/* PRD 的验收口径：用项目既有的 officeparser 再读一遍（不能只有 ZIP 能解）。 */
	const { parseOffice } = await import("officeparser");
	const ast = await parseOffice(first);
	const { value } = await ast.to("text");
	const parsed = String(value).replace(/\s+/gu, "");
	assert.match(parsed, /文档对照审阅单/u, "officeparser 重新解析应能读出标题");
	assert.match(parsed, /周报\.md/u, "officeparser 重新解析应能读出两侧来源");

	/* 审计真的写了导出事件，且没有把正文 / 引文抄进日志。 */
	const auditText = await waitUntil(
		() => {
			try {
				const dir = join(h.CONFIG_DIR, "logs", "audit");
				const content = readdirSync(dir)
					.filter((name) => name.endsWith(".jsonl"))
					.map((name) => readFileSync(join(dir, name), "utf8"))
					.join("");
				return content.includes("生成文档对照审阅单") ? content : null;
			} catch {
				return null;
			}
		},
		{ timeout: 10_000, interval: 300, desc: "导出审计写入" },
	);
	assert.ok(!auditText.includes("这一处把旧的说法"), "审计不应包含正文或引文");

	/* 等按钮恢复（文件先于 IPC 返回落盘），再导出第二份。 */
	await waitUntil(
		() =>
			win.evaluate(() =>
				[...document.querySelectorAll(".dc-head .mini-btn")].some(
					(node) => (node.textContent ?? "").includes("导出审阅单") && node.disabled !== true,
				),
			),
		{ timeout: 30_000, desc: "导出按钮恢复可用" },
	);
	assert.equal(await clickByText(".dc-head .mini-btn", "导出审阅单"), true, "第二次「导出审阅单」不可点");
	const second = join(cwd, "文档对照审阅单（2）.docx");
	await waitUntil(() => (existsSync(second) ? true : null), {
		timeout: 90_000,
		interval: 500,
		desc: "第二次导出追加（2）",
	});
	assert.equal(existsSync(first), true, "第二次导出覆盖/删除了第一份审阅单");
	await h.shoot("doc-compare-export-light");
});

await h.finish();
