/**
 * 速令浮窗界面与交互的端到端测试（#708 / #709）。
 *
 * 覆盖「只有真实启动 Electron 才暴露的那一层」：
 *   ① 浮窗按 `?mode=quick` 挂载第二窗口，不渲染主界面壳（.app / .sidebar），
 *      560×420 内不横向溢出；
 *   ② 唤起时带入剪贴板文本（空剪贴板有明确提示），动作 chips / 自定义指令可用；
 *   ③ 执行速令：mock 模型真的收到请求、请求不带工具、不进会话列表、结果渲染到结果区；
 *   ④ 存入速记：文件写进 `<工作区>/速记/`，界面反馈含文件名；重复保存另存为（2）；
 *      审计有记录且不含正文；
 *   ⑤ 流式中停止：停止后保留已生成文本；
 *   ⑥ 在对话里继续：浮窗隐藏、主窗口输入框带入完整原文与结果；
 *   ⑦ 浅色 / 深色两张浮窗截图（带像素断言）；
 *   ⑧ 模型不可用时给出可读文案与逃生指引；
 *   ⑨ 入口可见：命令面板「打开速令浮窗」与设置 → 通用 → 桌面行为的热键状态行。
 *
 * 纯逻辑（就绪判断、事件归约、继续提示词）在 `tests/unit/quick-command-core.test.mjs`
 * 里逐条钉住，这里不重复。
 *
 * 第二窗口的取得：`electronApp.waitForEvent("window")` 捕获 quickToggle 懒创建的
 * BrowserWindow；剪贴板夹具通过 `app.evaluate(({ clipboard }) => ...)` 在主进程写入
 * （渲染层拿不到 electron 模块，这是 Playwright 的常规主进程求值口）。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHarness, waitUntil } from "./lib/harness.mjs";
import { startMockModelServer } from "./mock-model-server.mjs";
import { decodePng, imageStats } from "./lib/png.mjs";

const MOD = process.platform === "darwin" ? "Meta" : "Control";

const CLIP_TEXT = "速令测试原文：本周完成了三项交付，分别是文档整理、接口联调与回归测试。";
const STOP_TEXT = "第二段用于停止测试的原文：请生成一段足够长的内容。";
const FAST_REPLY = "MOCK_QUICK_已总结：三项交付已完成。";
// 足够长 + 每片 150ms，保证「停止」点在流式进行中（约 6 秒才自然跑完）。
const SLOW_REPLY = "MOCK_SLOW_" + "流式内容".repeat(80);

const FAST_PROVIDER = "e2e-quick-fast";
const FAST_MODEL = "mock-fast";
const SLOW_PROVIDER = "e2e-quick-slow";
const SLOW_MODEL = "mock-slow";

const h = createHarness({ name: "quick-command" });
mkdirSync(h.WORKSPACE_DIR, { recursive: true });

const mockFast = await startMockModelServer({ reply: FAST_REPLY });
const mockSlow = await startMockModelServer({ reply: SLOW_REPLY, delayMs: 150 });

await h.launch();
const win = h.window();
await h.dismissWhatsNew();

let quickWin;

async function ensureQuickShown() {
	const found = await h.app().evaluate(({ BrowserWindow }) => {
		const target = BrowserWindow.getAllWindows().find(
			(item) => !item.isDestroyed() && item.webContents.getURL().includes("mode=quick"),
		);
		if (target === undefined) return false;
		if (!target.isVisible()) target.show();
		return true;
	});
	assert.ok(found, "找不到速令浮窗（URL 带 mode=quick 的窗口）");
}

async function shootQuick(label) {
	const file = join(h.SHOT_DIR, `${label}.png`);
	await quickWin.screenshot({ path: file });
	const stats = imageStats(decodePng(readFileSync(file)));
	assert.ok(stats.stdDev >= 3, `${label} 截图几乎纯色（stdDev=${stats.stdDev}）`);
	assert.ok(stats.distinctColors >= 12, `${label} 截图颜色过少（${stats.distinctColors}）`);
	return file;
}

// ── 0. 准备：注册两台 mock provider，切到工作区 ──────────────────────
await h.check("准备：注册 mock 模型并切换工作区", async () => {
	const result = await win.evaluate(
		async ({ fastBase, slowBase, workspace, fastProvider, fastModel, slowProvider, slowModel }) => {
			const k = globalThis.kami;
			try {
				await k.saveCustomProvider(
					{
						id: fastProvider,
						name: "E2E Quick Fast",
						baseUrl: fastBase,
						api: "openai-completions",
						models: [
							{
								id: fastModel,
								name: "Mock Fast",
								reasoning: false,
								vision: false,
								contextWindow: 128000,
								maxTokens: 4096,
							},
						],
					},
					"sk-e2e-dummy",
				);
				await k.setApiKey(fastProvider, "sk-e2e-dummy");
				await k.saveCustomProvider(
					{
						id: slowProvider,
						name: "E2E Quick Slow",
						baseUrl: slowBase,
						api: "openai-completions",
						models: [
							{
								id: slowModel,
								name: "Mock Slow",
								reasoning: false,
								vision: false,
								contextWindow: 128000,
								maxTokens: 4096,
							},
						],
					},
					"sk-e2e-dummy",
				);
				await k.setApiKey(slowProvider, "sk-e2e-dummy");
				await k.setModel(`${fastProvider}/${fastModel}`);
				await k.setWorkspace(workspace);
				return { ok: true };
			} catch (error) {
				return { ok: false, error: String(error?.message ?? error).slice(0, 300) };
			}
		},
		{
			fastBase: mockFast.baseUrl,
			slowBase: mockSlow.baseUrl,
			workspace: h.WORKSPACE_DIR,
			fastProvider: FAST_PROVIDER,
			fastModel: FAST_MODEL,
			slowProvider: SLOW_PROVIDER,
			slowModel: SLOW_MODEL,
		},
	);
	assert.ok(result.ok, `准备失败：${result.error}`);
});

// ── 1. 用空剪贴板唤起浮窗（第二窗口）────────────────────────────────
await h.app().evaluate(({ clipboard }) => clipboard.writeText(""));

const quickWindowPromise = h.app().waitForEvent("window");
const toggleResult = await win.evaluate(() => window.kami.quickToggle());
assert.equal(toggleResult?.visible, true, "quickToggle 应显示浮窗");
quickWin = await quickWindowPromise;
quickWin.on("pageerror", (error) => h.pageErrors.push(`[quick] ${error}`));
await quickWin.waitForLoadState("domcontentloaded");
await waitUntil(() => quickWin.evaluate(() => document.querySelector(".quick-shell") !== null), {
	timeout: 30_000,
	desc: "速令浮窗挂载（.quick-shell 出现）",
});

await h.check("浮窗按 ?mode=quick 挂载，不渲染主界面壳，560×420 内不横向溢出", async () => {
	const info = await quickWin.evaluate(() => {
		const input = document.querySelector(".quick-input");
		return {
			mode: new window.URLSearchParams(window.location.search).get("mode"),
			hasShell: document.querySelector(".quick-shell") !== null,
			hasApp: document.querySelector(".app") !== null,
			hasSidebar: document.querySelector(".sidebar") !== null,
			title: document.querySelector(".quick-title")?.textContent?.trim() ?? "",
			hotkey: document.querySelector(".quick-hotkey")?.textContent?.trim() ?? "",
			width: window.innerWidth,
			height: window.innerHeight,
			scrollWidth: document.documentElement.scrollWidth,
			scrollHeight: document.documentElement.scrollHeight,
			hasInput: input !== null,
		};
	});
	assert.equal(info.mode, "quick");
	assert.equal(info.hasShell, true);
	assert.equal(info.hasApp, false, "浮窗不应渲染主界面壳 .app");
	assert.equal(info.hasSidebar, false, "浮窗不应渲染侧栏 .sidebar");
	assert.equal(info.title, "速令");
	assert.ok(info.hotkey.length > 0, "热键状态文案缺失");
	assert.equal(info.hasInput, true);
	assert.ok(info.width >= 540 && info.width <= 580, `浮窗宽度异常：${info.width}`);
	assert.ok(info.height >= 400 && info.height <= 440, `浮窗高度异常：${info.height}`);
	assert.ok(info.scrollWidth <= info.width + 1, `横向溢出：scrollWidth=${info.scrollWidth} innerWidth=${info.width}`);
	assert.ok(
		info.scrollHeight <= info.height + 1,
		`纵向溢出：scrollHeight=${info.scrollHeight} innerHeight=${info.height}`,
	);
});

await h.check("无剪贴板文本时给出提示且执行按钮禁用", async () => {
	await waitUntil(
		() =>
			quickWin.evaluate(() => {
				const tip = document.querySelector(".quick-tip")?.textContent ?? "";
				const button = document.querySelector(".quick-run-btn");
				return tip.includes("剪贴板") && button?.disabled === true;
			}),
		{ timeout: 10_000, desc: "空剪贴板提示出现且执行按钮禁用" },
	);
});

// ── 2. 写入剪贴板并重新唤起：文本应预填进输入框 ─────────────────────
await h.check("唤起时带入剪贴板文本（onQuickClipboard 覆盖输入）", async () => {
	await h.app().evaluate(({ clipboard }, text) => clipboard.writeText(text), CLIP_TEXT);
	// 若浮窗此刻可见且聚焦，第一次 toggle 是隐藏；再调一次才是显示并推送剪贴板。
	await win.evaluate(async () => {
		let result = await window.kami.quickToggle();
		if (!result?.visible) result = await window.kami.quickToggle();
		return result;
	});
	await waitUntil(
		() =>
			quickWin.evaluate((expected) => {
				const input = document.querySelector(".quick-input");
				return input !== null && input.value === expected;
			}, CLIP_TEXT),
		{ timeout: 10_000, desc: "剪贴板文本预填到输入框" },
	);
	const info = await quickWin.evaluate(() => ({
		count: document.querySelector(".quick-count")?.textContent?.trim() ?? "",
		tip: document.querySelector(".quick-tip")?.textContent ?? "",
		disabled: document.querySelector(".quick-run-btn")?.disabled,
	}));
	assert.equal(info.count, `${CLIP_TEXT.length} / 20000`);
	assert.ok(!info.tip.includes("剪贴板里没有文本"), `有文本时不应再提示空剪贴板：${info.tip}`);
	assert.equal(info.disabled, false, "有文本后执行按钮应可用");
});

// ── 3. 动作 chips 与自定义指令 ───────────────────────────────────────
await h.check("动作 chips 与自定义指令：缺指令时禁用并给出原因", async () => {
	const chips = await quickWin.evaluate(() =>
		[...document.querySelectorAll(".quick-action-chip")].map((el) => ({
			id: el.getAttribute("data-action"),
			label: el.textContent?.trim() ?? "",
			pressed: el.getAttribute("aria-pressed"),
		})),
	);
	assert.deepEqual(
		chips.map((item) => item.label),
		["总结", "翻译", "改写", "自定义"],
	);
	assert.equal(chips[0].pressed, "true", "默认应选中「总结」");
	await quickWin.evaluate(() => document.querySelector('.quick-action-chip[data-action="custom"]')?.click());
	await waitUntil(() => quickWin.evaluate(() => document.querySelector(".quick-instruction") !== null), {
		timeout: 5000,
		desc: "自定义指令输入框出现",
	});
	const missing = await quickWin.evaluate(() => ({
		disabled: document.querySelector(".quick-run-btn")?.disabled === true,
		tip: document.querySelector(".quick-tip")?.textContent ?? "",
	}));
	assert.equal(missing.disabled, true, "自定义缺指令时执行按钮应禁用");
	assert.ok(missing.tip.includes("指令"), `应说明缺指令原因：${missing.tip}`);
	await quickWin.evaluate(() => document.querySelector('.quick-action-chip[data-action="summarize"]')?.click());
	await waitUntil(() => quickWin.evaluate(() => document.querySelector(".quick-instruction") === null), {
		timeout: 5000,
		desc: "切回总结后指令输入框消失",
	});
});

// ── 4. 执行速令（Enter）→ mock 收到请求 → 结果渲染 ──────────────────
await h.check("Enter 执行速令：mock 收到请求且结果渲染到结果区", async () => {
	const beforeSessions = await win.evaluate(() => window.kami.listSessions());
	await quickWin.locator(".quick-input").focus();
	await quickWin.locator(".quick-input").press("Enter");
	await waitUntil(() => mockFast.requests.some((request) => request.url?.includes("/chat/completions")), {
		timeout: 30_000,
		desc: "mock 收到速令请求",
	});
	await waitUntil(
		() =>
			quickWin.evaluate((expected) => {
				const text = document.querySelector(".quick-result-text")?.textContent ?? "";
				return text.includes(expected);
			}, FAST_REPLY),
		{ timeout: 30_000, desc: "结果区出现完整回复" },
	);
	const request = mockFast.requests.find((item) => item.url?.includes("/chat/completions"));
	const body = JSON.stringify(request?.body ?? {});
	assert.ok(body.includes(CLIP_TEXT), "请求体应包含原文");
	assert.ok(body.includes("总结"), "请求体应包含总结动作的提示词");
	const tools = request?.body?.tools;
	assert.ok(
		tools === undefined || (Array.isArray(tools) && tools.length === 0),
		`速令请求不应携带任何工具定义：${JSON.stringify(tools)}`,
	);
	const afterSessions = await win.evaluate(() => window.kami.listSessions());
	assert.equal(
		afterSessions.length,
		beforeSessions.length,
		`一次性速令不应产生会话（前 ${beforeSessions.length} / 后 ${afterSessions.length}）`,
	);
});

await h.check("复制结果到剪贴板", async () => {
	await ensureQuickShown();
	await quickWin.evaluate(() => {
		const button = [...document.querySelectorAll(".quick-btn")].find(
			(el) => (el.textContent ?? "").trim() === "复制",
		);
		button?.click();
	});
	await waitUntil(
		() =>
			h.app().evaluate(
				({ clipboard }, expected) => clipboard.readText().then((text) => text === expected),
				FAST_REPLY,
			),
		{ timeout: 10_000, desc: "剪贴板内容变为速令结果" },
	);
});

// ── 5. 存入速记 → 文件写出 + 文件名反馈；重复保存另存为（2）──────────
await h.check("存入速记：写出文件并显示含文件名的成功反馈", async () => {
	await waitUntil(
		() =>
			quickWin.evaluate(() =>
				[...document.querySelectorAll(".quick-btn")].some(
					(el) => (el.textContent ?? "").trim() === "存入速记" && !el.disabled,
				),
			),
		{ timeout: 10_000, desc: "存入速记按钮可用" },
	);
	// 结果产出后继续编辑输入框：保存必须用产出该结果的原文快照，
	// 而不是界面上被改过的现值。
	const EDITED_TEXT = "编辑后的文本不应写进速记";
	await quickWin.fill(".quick-input", EDITED_TEXT);
	await quickWin.evaluate(() => {
		const button = [...document.querySelectorAll(".quick-btn")].find(
			(el) => (el.textContent ?? "").trim() === "存入速记",
		);
		button?.click();
	});
	const noteDir = join(h.WORKSPACE_DIR, "速记");
	await waitUntil(
		() => existsSync(noteDir) && readdirSync(noteDir).filter((name) => name.endsWith(".md")).length >= 1,
		{ timeout: 15_000, desc: "速记文件写出" },
	);
	const status = await waitUntil(
		() =>
			quickWin.evaluate(() => {
				const text = document.querySelector(".quick-status")?.textContent ?? "";
				return text.includes("已存入 速记/") ? text : null;
			}),
		{ timeout: 10_000, desc: "保存成功反馈含「已存入 速记/」" },
	);
	const files = readdirSync(noteDir).filter((name) => name.endsWith(".md"));
	assert.ok(files.length >= 1, "速记目录里没有 .md 文件");
	assert.ok(status.includes(files[0]), `成功反馈里应包含文件名 ${files[0]}：${status}`);
	const content = readFileSync(join(noteDir, files[0]), "utf8");
	assert.ok(content.includes(CLIP_TEXT), "速记文件应包含原文快照");
	assert.ok(!content.includes(EDITED_TEXT), "速记文件不应包含结果产出后改过的输入");
	assert.ok(content.includes(FAST_REPLY), "速记文件应包含结果");
	assert.ok(content.includes("总结"), "速记文件应包含动作");
});

await h.check("重复保存：同名速记另存为（2）并提示", async () => {
	await waitUntil(
		() =>
			quickWin.evaluate(() =>
				[...document.querySelectorAll(".quick-btn")].some(
					(el) => (el.textContent ?? "").trim() === "再存一份" && !el.disabled,
				),
			),
		{ timeout: 10_000, desc: "「再存一份」按钮可用" },
	);
	await quickWin.evaluate(() => {
		const button = [...document.querySelectorAll(".quick-btn")].find(
			(el) => (el.textContent ?? "").trim() === "再存一份",
		);
		button?.click();
	});
	const noteDir = join(h.WORKSPACE_DIR, "速记");
	await waitUntil(
		() => existsSync(noteDir) && readdirSync(noteDir).filter((name) => name.endsWith(".md")).length >= 2,
		{ timeout: 15_000, desc: "第二份速记写出（重名不覆盖）" },
	);
	const status = await waitUntil(
		() =>
			quickWin.evaluate(() => {
				const text = document.querySelector(".quick-status")?.textContent ?? "";
				return text.includes("（2）") ? text : null;
			}),
		{ timeout: 10_000, desc: "重名另存提示出现" },
	);
	assert.ok(status.includes("已另存为"), `重名提示应说明已另存：${status}`);
	const files = readdirSync(noteDir).filter((name) => name.endsWith(".md"));
	assert.ok(
		files.some((name) => name.includes("（2）.md")),
		`应生成带（2）的文件：${files.join(", ")}`,
	);
});

await h.check("速记审计：有记录且不写正文", async () => {
	const audit = await win.evaluate(() => window.kami.auditList("file"));
	const records = Array.isArray(audit?.records) ? audit.records : [];
	const quickRecords = records.filter(
		(record) => typeof record?.detail === "string" && record.detail.includes("生成速记"),
	);
	assert.ok(quickRecords.length >= 2, `应有至少两条速记审计，实际 ${quickRecords.length} 条`);
	assert.ok(
		quickRecords.some((record) => record.detail.includes("（2）")),
		`重名另存也应有审计：${quickRecords.map((record) => record.detail).join(" / ")}`,
	);
	assert.ok(
		quickRecords.some((record) => record.detail.includes("原文") && record.detail.includes("结果")),
		"审计应记字数而不是正文",
	);
	for (const record of quickRecords) {
		assert.ok(!record.detail.includes(CLIP_TEXT), `审计不应包含原文：${record.detail}`);
		assert.ok(!record.detail.includes(FAST_REPLY), `审计不应包含结果正文：${record.detail}`);
	}
});

// ── 6. 浅色 / 深色截图 ──────────────────────────────────────────────
await h.check("浅色 / 深色截图", async () => {
	await ensureQuickShown();
	// 前一步验证快照时改过输入框；截图前恢复成与结果对应的原文。
	await quickWin.fill(".quick-input", CLIP_TEXT);
	await quickWin.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
	await waitUntil(
		() => quickWin.evaluate(() => document.querySelector(".quick-shell") !== null),
		{ timeout: 5000, desc: "浮窗仍挂载" },
	);
	await shootQuick("quick-light");
	const lightBg = await quickWin.evaluate(
		() => getComputedStyle(document.querySelector(".quick-shell")).backgroundColor,
	);
	await quickWin.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
	await waitUntil(
		() =>
			quickWin.evaluate(
				(previous) => getComputedStyle(document.querySelector(".quick-shell")).backgroundColor !== previous,
				lightBg,
			),
		{ timeout: 5000, desc: "深色主题生效（浮窗底色变化）" },
	);
	// 主题切换有 150ms 过渡：等动画结束再截图，避免拍到文字已翻色、底色未到位的中间态。
	await quickWin.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)));
	await shootQuick("quick-dark");
	await quickWin.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
	await waitUntil(
		() =>
			quickWin.evaluate(
				(expected) => getComputedStyle(document.querySelector(".quick-shell")).backgroundColor === expected,
				lightBg,
			),
		{ timeout: 5000, desc: "恢复浅色主题" },
	);
});

// ── 7. 在对话里继续：隐藏浮窗 + 主窗口预填完整原文与结果 ─────────────
await h.check("在对话里继续：浮窗隐藏，主窗口输入框带入完整原文与结果", async () => {
	await ensureQuickShown();
	await quickWin.evaluate(() => {
		const button = [...document.querySelectorAll(".quick-btn")].find((el) =>
			(el.textContent ?? "").includes("在对话里继续"),
		);
		button?.click();
	});
	await waitUntil(
		() =>
			h.app().evaluate(({ BrowserWindow }) => {
				const target = BrowserWindow.getAllWindows().find(
					(item) => !item.isDestroyed() && item.webContents.getURL().includes("mode=quick"),
				);
				return target !== undefined && !target.isVisible();
			}),
		{ timeout: 10_000, desc: "「在对话里继续」后浮窗隐藏" },
	);
	const prefilled = await waitUntil(
		() =>
			win.evaluate(
				({ clip, reply }) => {
					const input = document.querySelector('[aria-label="消息输入框"]');
					const value = input?.value ?? "";
					return value.includes(clip) && value.includes(reply) ? { value } : null;
				},
				{ clip: CLIP_TEXT, reply: FAST_REPLY },
			),
		{ timeout: 15_000, desc: "主窗口输入框带入原文与结果" },
	);
	assert.ok(prefilled.value.includes("速令 · 总结"), "继续提示词应带动作标签");
});

// ── 8. 流式中停止：保留已生成文本 ───────────────────────────────────
await h.check("流式中停止：保留已生成文本并显示已停止", async () => {
	await h.app().evaluate(({ clipboard }, text) => clipboard.writeText(text), STOP_TEXT);
	await win.evaluate(async () => {
		let result = await window.kami.quickToggle();
		if (!result?.visible) result = await window.kami.quickToggle();
		return result;
	});
	await waitUntil(
		() =>
			quickWin.evaluate((expected) => {
				const input = document.querySelector(".quick-input");
				return input !== null && input.value === expected;
			}, STOP_TEXT),
		{ timeout: 10_000, desc: "重新唤起后预填新剪贴板文本" },
	);
	await win.evaluate((key) => window.kami.setModel(key), `${SLOW_PROVIDER}/${SLOW_MODEL}`);
	await quickWin.evaluate(() => document.querySelector(".quick-run-btn")?.click());
	await waitUntil(() => mockSlow.requests.some((request) => request.url?.includes("/chat/completions")), {
		timeout: 30_000,
		desc: "慢速 mock 收到请求",
	});
	await waitUntil(
		() =>
			quickWin.evaluate(() => (document.querySelector(".quick-result-text")?.textContent ?? "").length > 0),
		{ timeout: 15_000, desc: "流式结果开始出现" },
	);
	const hasStop = await quickWin.evaluate(() =>
		[...document.querySelectorAll(".quick-btn")].some((el) => (el.textContent ?? "").trim() === "停止"),
	);
	assert.equal(hasStop, true, "运行中应出现停止按钮");
	await quickWin.evaluate(() => {
		const button = [...document.querySelectorAll(".quick-btn")].find(
			(el) => (el.textContent ?? "").trim() === "停止",
		);
		button?.click();
	});
	await waitUntil(
		() =>
			quickWin.evaluate(() =>
				(document.querySelector(".quick-cancelled")?.textContent ?? "").includes("已停止"),
			),
		{ timeout: 15_000, desc: "停止后显示已停止状态" },
	);
	const kept = await quickWin.evaluate(
		() => document.querySelector(".quick-result-text")?.textContent ?? "",
	);
	assert.ok(kept.length > 0, "停止后应保留已生成文本");
	assert.ok(SLOW_REPLY.startsWith(kept), `保留的文本应是已生成的前缀：${kept.slice(0, 80)}`);
	assert.ok(kept.length < SLOW_REPLY.length, "应在流式进行中停止（夹具回复应尚未跑完）");
});

// ── 9. 模型不可用：可读文案 + 逃生指引 ───────────────────────────────
await h.check("模型不可用时给出可读文案与指引", async () => {
	await win.evaluate((provider) => window.kami.removeApiKey(provider), SLOW_PROVIDER);
	await h.app().evaluate(({ clipboard }, text) => clipboard.writeText(text), "无模型测试文本");
	await win.evaluate(async () => {
		let result = await window.kami.quickToggle();
		if (!result?.visible) result = await window.kami.quickToggle();
		return result;
	});
	await waitUntil(
		() =>
			quickWin.evaluate(
				(expected) => document.querySelector(".quick-input")?.value === expected,
				"无模型测试文本",
			),
		{ timeout: 10_000, desc: "预填无模型测试文本" },
	);
	await quickWin.evaluate(() => document.querySelector(".quick-run-btn")?.click());
	const message = await waitUntil(
		() =>
			quickWin.evaluate(() => {
				const text = document.querySelector(".quick-error")?.textContent ?? "";
				return text.trim() === "" ? null : text.trim();
			}),
		{ timeout: 15_000, desc: "显示模型不可用错误文案" },
	);
	assert.ok(message.includes("模型"), `错误文案应说明模型问题：${message}`);
	assert.ok(message.includes("设置"), `错误文案应给出到设置检查的指引：${message}`);
	await win.evaluate(({ provider, key }) => window.kami.setApiKey(provider, key), {
		provider: SLOW_PROVIDER,
		key: "sk-e2e-dummy",
	});
	await win.evaluate((key) => window.kami.setModel(key), `${FAST_PROVIDER}/${FAST_MODEL}`);
});

// ── 10. 入口可见：命令面板 + 设置热键状态 ────────────────────────────
await h.check("入口可见：命令面板「打开速令浮窗」与设置热键状态", async () => {
	const focusMainAndHideQuick = () =>
		h.app().evaluate(({ BrowserWindow }) => {
			for (const item of BrowserWindow.getAllWindows()) {
				if (item.isDestroyed()) continue;
				if (item.webContents.getURL().includes("mode=quick")) item.hide();
				else {
					item.show();
					item.focus();
				}
			}
		});
	await focusMainAndHideQuick();
	await win.keyboard.press(`${MOD}+k`);
	await waitUntil(
		() => win.evaluate(() => document.querySelector(".command-palette-input") !== null),
		{ timeout: 10_000, desc: "命令面板出现" },
	);
	await win.locator(".command-palette-input").fill("速令");
	const option = await waitUntil(
		() =>
			win.evaluate(() => {
				const hit = [...document.querySelectorAll('.command-palette [role="option"]')].find((el) =>
					(el.textContent ?? "").includes("打开速令浮窗"),
				);
				return hit === undefined ? null : (hit.textContent ?? "");
			}),
		{ timeout: 10_000, desc: "面板里出现「打开速令浮窗」" },
	);
	assert.ok(option.includes("打开速令浮窗"), `命令面板动作缺失：${option}`);
	await win.keyboard.press("Enter");
	await waitUntil(
		() =>
			h.app().evaluate(({ BrowserWindow }) => {
				const quick = BrowserWindow.getAllWindows().find(
					(item) => !item.isDestroyed() && item.webContents.getURL().includes("mode=quick"),
				);
				return quick !== undefined && quick.isVisible();
			}),
		{ timeout: 10_000, desc: "命令面板动作打开速令浮窗" },
	);
	await focusMainAndHideQuick();
	await win.evaluate(() => document.querySelector('[aria-label="设置"]')?.click());
	await waitUntil(() => win.evaluate(() => document.querySelector(".settings-card") !== null), {
		timeout: 15_000,
		desc: "设置对话框出现",
	});
	await win.evaluate(() => {
		const hit = [...document.querySelectorAll(".settings-nav-item")].find(
			(item) => (item.textContent ?? "").trim() === "通用",
		);
		hit?.click();
	});
	await h.waitForSettled();
	const statusRow = await waitUntil(
		() =>
			win.evaluate(() => {
				const row = document.querySelector(".desktop-status-row");
				if (row === null) return null;
				row.scrollIntoView({ block: "center" });
				return {
					title: row.querySelector(".desktop-toggle-title")?.textContent?.trim() ?? "",
					badge: row.querySelector(".provider-tag")?.textContent?.trim() ?? "",
					note: row.querySelector(".desktop-toggle-note")?.textContent?.trim() ?? "",
				};
			}),
		{ timeout: 15_000, desc: "桌面行为出现速令浮窗热键状态行" },
	);
	assert.equal(statusRow.title, "速令浮窗热键");
	assert.ok(["已就绪", "不可用"].includes(statusRow.badge), `状态徽标异常：${statusRow.badge}`);
	if (statusRow.badge === "已就绪") {
		assert.ok(statusRow.note.includes("Shift+Alt+Q"), `已就绪应显示加速键：${statusRow.note}`);
	} else {
		assert.ok(
			statusRow.note.includes("不可用") && statusRow.note.includes("命令面板"),
			`不可用应给原因与替代入口：${statusRow.note}`,
		);
	}
});

// 先关应用再关 mock（daemon 与 mock 之间的长连接才会断开，server.close 不会一直等）。
await h.app().close();
await mockFast.close();
await mockSlow.close();
await h.finish();
