/**
 * 批量文档工作台（#737）的真实 Electron 最小链路。
 *
 * 覆盖「只有真实启动 Electron 才暴露的那一层」：
 *   ① 命令面板「打开批量文档」与侧栏常驻入口；
 *   ② 第 1 步选文档：文件清单、搜索/类型筛选、2–30 校验；
 *   ③ 剧本页卡片「批量运行」：进入页面、预选剧本并自动到第 2 步；
 *   ④ 第 2 步自定义指令 + 审阅报告模式运行（mock 模型真的收到 2 次请求）；
 *   ⑤ 第 3 步结果与差异、逐份接受 / 拒绝；
 *   ⑥ report 模式原文件不变、导出汇总 Markdown 到工作区；
 *   ⑦ 浅色 / 深色截图与窄窗口不横向溢出。
 *
 * 纯逻辑（状态文案 / 过滤 / 前置校验 / 事件归并 / 差异摘要）在
 * `tests/unit/batch-docs-ui-core.test.mjs` 里钉死，这里不重复。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHarness, waitUntil } from "./lib/harness.mjs";
import { startMockModelServer } from "./mock-model-server.mjs";

const MOD = process.platform === "darwin" ? "Meta" : "Control";
const PROVIDER = "e2e-batch-docs";
const MODEL = "batch-mock";
const REPLY = "MOCK_BATCH_REVIEW\n\n- 要点：本季度完成了文档整理与回归测试。\n- 待办：补充风险说明。";
const FILE_A = "季度总结.md";
const FILE_B = "会议纪要.txt";
const ORIGINAL_A = "# 季度总结\n\n本季度完成了文档整理与回归测试。\n";
const ORIGINAL_B = "会议纪要：确认下周上线，并补充风险说明。\n";
const PLAYBOOK_NAME = "批量要点提炼";
const INSTRUCTION = "请提炼每份文档的要点，并列出待办。";

const h = createHarness({ name: "batch-docs" });
const mock = await startMockModelServer({ reply: REPLY, models: [MODEL] });
await h.launch();
const win = h.window();
await h.dismissWhatsNew();

const cwd = join(h.WORKSPACE_DIR, "批量文档工作区");
mkdirSync(cwd, { recursive: true });
writeFileSync(join(cwd, FILE_A), ORIGINAL_A, "utf8");
writeFileSync(join(cwd, FILE_B), ORIGINAL_B, "utf8");
await win.evaluate((target) => window.kami.newTask(target), cwd);
await waitUntil(
	() => win.evaluate(async (target) => (await window.kami.snapshot()).state.cwd === target, cwd),
	{ timeout: 15_000, desc: "切换到批量文档工作区" },
);

/* ── 通用小工具（与既有 e2e 同一套写法）───────────────────────────── */
const setInput = async (selector, value) => {
	await win.evaluate(
		({ selector, value }) => {
			const el = document.querySelector(selector);
			if (!el) throw new Error(`找不到输入框 ${selector}`);
			const proto =
				el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
			const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
			setter.call(el, value);
			el.dispatchEvent(new window.Event("input", { bubbles: true }));
		},
		{ selector, value },
	);
};

const clickText = async (selector, text) => {
	const clicked = await win.evaluate(
		({ selector, text }) => {
			const node = [...document.querySelectorAll(selector)].find(
				(el) => (el.textContent ?? "").trim() === text,
			);
			if (node === undefined || node.disabled === true) return false;
			node.click();
			return true;
		},
		{ selector, text },
	);
	return clicked;
};

const openNav = async (label) => {
	const clicked = await win.evaluate((text) => {
		const btn = [...document.querySelectorAll(".sidebar-nav button")].find(
			(el) => (el.textContent ?? "").trim() === text,
		);
		if (!btn) return false;
		btn.click();
		return true;
	}, label);
	assert.ok(clicked, `侧栏找不到「${label}」入口`);
};

const waitBatchPage = (step) =>
	waitUntil(
		() =>
			win.evaluate((step) => {
				const page = document.querySelector("[data-batch-page]");
				if (page === null) return null;
				if (step !== undefined && page.getAttribute("data-batch-step") !== String(step)) return null;
				return { step: page.getAttribute("data-batch-step") };
			}, step),
		{ timeout: 15_000, desc: step === undefined ? "批量文档页挂载（.batch-page）" : `批量文档第 ${step} 步` },
	);

const toggleFile = async (name) => {
	const clicked = await win.evaluate((name) => {
		const row = [...document.querySelectorAll(".batch-file-row")].find(
			(el) => (el.querySelector(".batch-file-name")?.textContent ?? "").trim() === name,
		);
		const input = row?.querySelector('input[type="checkbox"]');
		if (input === undefined || input === null) return false;
		input.click();
		return true;
	}, name);
	assert.ok(clicked, `找不到文件行「${name}」`);
};

const waitFileNames = () =>
	waitUntil(
		() =>
			win.evaluate(() => {
				const names = [...document.querySelectorAll(".batch-file-row .batch-file-name")].map((el) =>
					(el.textContent ?? "").trim(),
				);
				return names.includes("季度总结.md") && names.includes("会议纪要.txt") ? names : null;
			}),
		{ timeout: 15_000, desc: "第 1 步列出工作区的两份文档" },
	);

const setTheme = async (theme) => {
	await win.evaluate((value) => {
		document.documentElement.setAttribute("data-theme", value);
	}, theme);
	await win.waitForTimeout(250);
};

/** 截图前确保「新功能速览」横幅已收起（它晚于首帧出现，harness 的早调用可能扑空）。 */
const closeWhatsNewBanner = async () => {
	const clicked = await win.evaluate(() => {
		const btn = document.querySelector(".whats-new-banner .welcome-banner-close");
		if (!btn) return false;
		btn.click();
		return true;
	});
	if (clicked) {
		await waitUntil(() => win.evaluate(() => document.querySelector(".whats-new-banner") === null), {
			timeout: 5_000,
			desc: "关闭新功能速览横幅",
		});
	}
};

const waitNoToast = () =>
	waitUntil(() => win.evaluate(() => document.querySelector(".toast-stack") === null), {
		timeout: 6_000,
		desc: "toast 消失后再截图",
	});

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

/* ── 准备：注册 mock provider 与工作区剧本 ─────────────────────────── */
let playbookId = "";
await h.check("准备：注册 mock 模型并保存一个工作区剧本", async () => {
	const saved = await win.evaluate(
		async ({ baseUrl, provider, model, name }) => {
			const k = globalThis.kami;
			await k.saveCustomProvider(
				{
					id: provider,
					name: "E2E Batch Docs",
					baseUrl,
					api: "openai-completions",
					models: [
						{
							id: model,
							name: "Mock Batch",
							reasoning: false,
							vision: false,
							contextWindow: 128000,
							maxTokens: 4096,
						},
					],
				},
				"sk-e2e-dummy",
			);
			await k.setModel(`${provider}/${model}`);
			return k.playbookSave({
				name,
				description: "提炼要点与待办",
				quick: false,
				inputs: [{ key: "focus", label: "关注点", required: true, placeholder: "例如：风险与待办" }],
				body: "请围绕 {{focus}} 提炼要点。",
			});
		},
		{ baseUrl: mock.baseUrl, provider: PROVIDER, model: MODEL, name: PLAYBOOK_NAME },
	);
	assert.equal(saved?.ok, true, `保存剧本失败：${JSON.stringify(saved)}`);
	playbookId = saved.playbook.id;
	assert.ok(playbookId, "保存剧本应返回 id");
});

/* ── ① 入口：命令面板 + 侧栏常驻 ───────────────────────────────────── */
await h.check("① 命令面板「打开批量文档」与侧栏常驻入口", async () => {
	await win.keyboard.press(`${MOD}+k`);
	await waitUntil(() => win.evaluate(() => document.querySelector(".command-palette-input") !== null), {
		timeout: 10_000,
		desc: "命令面板出现",
	});
	await win.locator(".command-palette-input").fill("批量文档");
	await waitUntil(
		() =>
			win.evaluate(() =>
				[...document.querySelectorAll('.command-palette [role="option"]')].some((el) =>
					(el.textContent ?? "").includes("打开批量文档"),
				),
			),
		{ timeout: 10_000, desc: "面板里出现「打开批量文档」" },
	);
	await win.keyboard.press("Enter");
	const page = await waitBatchPage();
	assert.equal(page.step, "1");
	assert.equal(await win.evaluate(() => document.querySelector(".batch-page h1")?.textContent ?? ""), "批量文档");

	await win.evaluate(() => document.querySelector('.batch-page .settings-head button[aria-label="返回"]')?.click());
	await waitUntil(() => win.evaluate(() => document.querySelector("[data-batch-page]") === null), {
		timeout: 10_000,
		desc: "返回离开批量文档页",
	});
	await openNav("批量文档");
	await waitBatchPage(1);
	await waitFileNames();
});

/* ── ② 第 1 步：搜索、类型筛选与 2–30 校验 ─────────────────────────── */
await h.check("② 第 1 步：搜索 / 类型筛选 / 至少两份才能下一步", async () => {
	await waitFileNames();
	const nextDisabled = () =>
		win.evaluate(() => document.querySelector(".batch-step-actions .primary-btn")?.disabled === true);
	assert.equal(await nextDisabled(), true, "未选文档时「下一步」应禁用");
	assert.ok(
		await win.evaluate(() =>
			(document.querySelector(".batch-step-hint")?.textContent ?? "").includes("至少选择 2 份文档"),
		),
		"未选满 2 份时应给出说明",
	);

	// 类型筛选：只看 Markdown 时不含 .txt；切回全部恢复。
	assert.equal(await clickText('.batch-type-filter button', "Markdown"), true, "Markdown 筛选按钮不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const names = [...document.querySelectorAll(".batch-file-row .batch-file-name")].map((el) =>
					(el.textContent ?? "").trim(),
				);
				return names.length === 1 && names[0] === "季度总结.md" ? names : null;
			}),
		{ timeout: 5_000, desc: "Markdown 筛选只剩 .md" },
	);
	assert.equal(await clickText('.batch-type-filter button', "全部"), true, "全部筛选按钮不可点");
	await waitFileNames();

	// 搜索：按名称过滤，再清空。
	await setInput(".batch-search-input", "会议");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const names = [...document.querySelectorAll(".batch-file-row .batch-file-name")].map((el) =>
					(el.textContent ?? "").trim(),
				);
				return names.length === 1 && names[0] === "会议纪要.txt" ? names : null;
			}),
		{ timeout: 5_000, desc: "搜索「会议」只剩会议纪要.txt" },
	);
	await setInput(".batch-search-input", "");
	await waitFileNames();

	await toggleFile(FILE_A);
	await waitUntil(
		() =>
			win.evaluate(
				() =>
					(document.querySelector(".batch-selection-count")?.textContent ?? "").includes("已选 1 份（上限 30）"),
			),
		{ timeout: 5_000, desc: "选中 1 份" },
	);
	assert.equal(await nextDisabled(), true, "只选 1 份时「下一步」应禁用");
	await toggleFile(FILE_B);
	await waitUntil(
		() =>
			win.evaluate(() => {
				const count = (document.querySelector(".batch-selection-count")?.textContent ?? "").includes("已选 2 份（上限 30）");
				const next = document.querySelector(".batch-step-actions .primary-btn");
				return count && next !== null && next.disabled === false ? { ready: true } : null;
			}),
		{ timeout: 5_000, desc: "选满 2 份后「下一步」可用" },
	);
	await closeWhatsNewBanner();
	await h.shoot("batch-docs-step1-light");
});

/* ── ③ 剧本页卡片「批量运行」预选入口 ─────────────────────────────── */
await h.check("③ 剧本页卡片「批量运行」：预选剧本并自动到第 2 步", async () => {
	await openNav("剧本");
	await waitUntil(
		() =>
			win.evaluate(
				(name) =>
					[...document.querySelectorAll(".playbook-card-name")].some(
						(el) => (el.textContent ?? "").trim() === name,
					),
				PLAYBOOK_NAME,
			),
		{ timeout: 15_000, desc: "剧本页加载出刚保存的剧本卡片" },
	);
	const clicked = await win.evaluate((name) => {
		const card = [...document.querySelectorAll(".playbook-card")].find(
			(el) => (el.querySelector(".playbook-card-name")?.textContent ?? "").trim() === name,
		);
		const btn = [...(card?.querySelectorAll("button") ?? [])].find(
			(el) => (el.textContent ?? "").trim() === "批量运行",
		);
		if (!btn) return false;
		btn.click();
		return true;
	}, PLAYBOOK_NAME);
	assert.ok(clicked, "剧本卡片上找不到「批量运行」按钮");

	await waitBatchPage(2);
	await waitUntil(
		() =>
			win.evaluate(
				(name) =>
					(document.querySelector(".batch-playbook-field .provider-select-trigger")?.textContent ?? "").trim() ===
						name && document.querySelector("#batch-playbook-focus") !== null
						? { playbook: name }
						: null,
				PLAYBOOK_NAME,
			),
		{ timeout: 15_000, desc: "第 2 步预选剧本并渲染输入项" },
	);
	const sourcePressed = await win.evaluate(
		() =>
			document
				.querySelector('.batch-card [aria-label="指令来源"] .seg-toggle-active')
				?.textContent?.trim() ?? "",
	);
	assert.equal(sourcePressed, "工作区剧本", "从剧本卡片进入后来源应预选为「工作区剧本」");

	// 回到第 1 步选文档（跨页面进入时本页还没有选择）；再进第 2 步剧本来源应保留。
	assert.equal(await clickText(".batch-step-actions .mini-btn", "上一步"), true, "上一步不可点");
	await waitBatchPage(1);
	await waitFileNames();
	await toggleFile(FILE_A);
	await toggleFile(FILE_B);
	await waitUntil(
		() =>
			win.evaluate(() =>
				(document.querySelector(".batch-selection-count")?.textContent ?? "").includes("已选 2 份（上限 30）")
					? { selected: 2 }
					: null,
			),
		{ timeout: 5_000, desc: "第 1 步选中两份文档" },
	);
	assert.equal(await clickText(".batch-step-actions .primary-btn", "下一步"), true, "下一步不可点");
	await waitBatchPage(2);
	const stillSource = await win.evaluate(
		() => document.querySelector('.batch-card [aria-label="指令来源"] .seg-toggle-active')?.textContent?.trim() ?? "",
	);
	assert.equal(stillSource, "工作区剧本", "再次进入第 2 步仍保留剧本来源");
});

/* ── ④ 自定义指令 + 审阅报告模式运行 ─────────────────────────────── */
await h.check("④ 自定义指令 + 审阅报告运行：mock 收到两份文档请求", async () => {
	assert.equal(
		await clickText('.batch-card [aria-label="指令来源"] .seg-toggle-btn', "自定义指令"),
		true,
		"切到自定义指令失败",
	);
	assert.equal(
		await clickText('.batch-card [aria-label="运行模式"] .seg-toggle-btn', "审阅报告"),
		true,
		"切到审阅报告失败",
	);
	assert.ok(
		await win.evaluate(() =>
			(document.querySelector(".batch-mode-desc")?.textContent ?? "").includes("不改原文件"),
		),
		"审阅报告模式应说明不改原文件",
	);
	const beforeRequests = mock.requests.length;
	assert.equal(await clickText(".batch-step-actions .primary-btn", "开始运行（2 份）"), false, "空指令时开始按钮不应可点");
	assert.ok(
		await win.evaluate(() => (document.querySelector(".batch-validation")?.textContent ?? "").includes("请输入要执行的指令")),
		"空指令应给出说明",
	);
	await setInput("#batch-instruction", INSTRUCTION);
	await waitUntil(
		() =>
			win.evaluate(() => {
				const btn = [...document.querySelectorAll(".batch-step-actions .primary-btn")].find(
					(el) => (el.textContent ?? "").trim() === "开始运行（2 份）",
				);
				return btn !== undefined && btn.disabled === false ? { ready: true } : null;
			}),
		{ timeout: 5_000, desc: "填写指令后「开始运行」可用" },
	);
	await closeWhatsNewBanner();
	await h.shoot("batch-docs-step2-light");
	assert.equal(await clickText(".batch-step-actions .primary-btn", "开始运行（2 份）"), true, "开始按钮不可点");
	await waitBatchPage(3);
	await waitUntil(() => mock.requests.length >= beforeRequests + 2, {
		timeout: 60_000,
		desc: "mock 收到两份文档的批量请求",
	});
	const bodies = mock.requests.slice(beforeRequests).map((item) => JSON.stringify(item?.body ?? {}));
	assert.equal(bodies.length, 2, `应恰有 2 次请求，实际 ${bodies.length}`);
	assert.ok(
		bodies.every((body) => body.includes(INSTRUCTION)),
		"每次请求都应包含自定义指令",
	);
	assert.ok(
		bodies.some((body) => body.includes("本季度完成了文档整理与回归测试")),
		"请求应包含第一份文档原文",
	);
	assert.ok(
		bodies.some((body) => body.includes("确认下周上线")),
		"请求应包含第二份文档原文",
	);
});

/* ── ⑤ 结果与差异、逐份接受 / 拒绝 ───────────────────────────────── */
await h.check("⑤ 第 3 步：结果与差异出现，逐份接受 / 拒绝生效", async () => {
	await waitUntil(
		() =>
			win.evaluate(() => {
				const statuses = [...document.querySelectorAll(".batch-job-file")].map((el) =>
					el.getAttribute("data-status"),
				);
				return statuses.length === 2 && statuses.every((status) => status === "done")
					? { statuses }
					: null;
			}),
		{ timeout: 30_000, desc: "两份文档状态都变为完成" },
	);
	const head = await win.evaluate(() => ({
		status: document.querySelector(".batch-job-status")?.textContent ?? "",
		count: document.querySelector(".batch-progress-count")?.textContent ?? "",
	}));
	assert.equal(head.status, "处理完成");
	// 完成态只显示「处理完成 + 100% + 各状态计数」，不再重复显示「已完成 2 / 2」。
	assert.equal(head.count, "", "完成态不应再显示重复的进度计数");

	await waitUntil(
		() =>
			win.evaluate((reply) => {
				const text = document.querySelector(".batch-result-text")?.textContent ?? "";
				return text.includes(reply) ? { text } : null;
			}, "MOCK_BATCH_REVIEW"),
		{ timeout: 15_000, desc: "结果视图出现 mock 回复" },
	);

	assert.equal(await clickText(".batch-detail-tabs .seg-toggle-btn", "差异"), true, "「差异」视图不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const rows = document.querySelectorAll(".batch-diff-row");
				const stats = document.querySelector(".batch-diff-stats")?.textContent ?? "";
				return rows.length > 0 && stats.includes("+") ? { rows: rows.length, stats } : null;
			}),
		{ timeout: 10_000, desc: "差异视图渲染出行与统计" },
	);
	await closeWhatsNewBanner();
	await h.shoot("batch-docs-diff-light");
	assert.equal(await clickText(".batch-detail-tabs .seg-toggle-btn", "结果"), true, "「结果」视图不可点");
	await waitUntil(() => win.evaluate(() => document.querySelector(".batch-result-text") !== null), {
		timeout: 5_000,
		desc: "切回结果视图",
	});

	// 逐份接受 / 拒绝（report 模式只改状态，不写原文件）。
	const firstAccept = await win.evaluate(() => {
		const btn = [...document.querySelectorAll(".batch-detail-actions button")].find(
			(el) => (el.textContent ?? "").trim() === "接受",
		);
		if (!btn || btn.disabled === true) return false;
		btn.click();
		return true;
	});
	assert.ok(firstAccept, "第一份文档的「接受」按钮不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const first = document.querySelectorAll(".batch-job-file")[0];
				return first?.getAttribute("data-status") === "accepted" ? { status: "accepted" } : null;
			}),
		{ timeout: 15_000, desc: "第一份文档状态变为已接受" },
	);
	// 切到第二份并拒绝。
	assert.equal(await win.evaluate(() => {
		const rows = document.querySelectorAll(".batch-job-file");
		const second = rows[1];
		if (!second) return false;
		second.click();
		return true;
	}), true, "第二份文档行不可点");
	await waitUntil(
		() =>
			win.evaluate(
				(name) => (document.querySelector(".batch-detail-name")?.textContent ?? "").trim() === name ? { name } : null,
				FILE_B,
			),
		{ timeout: 5_000, desc: "详情切到第二份文档" },
	);
	const secondReject = await win.evaluate(() => {
		const btn = [...document.querySelectorAll(".batch-detail-actions button")].find(
			(el) => (el.textContent ?? "").trim() === "拒绝",
		);
		if (!btn || btn.disabled === true) return false;
		btn.click();
		return true;
	});
	assert.ok(secondReject, "第二份文档的「拒绝」按钮不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const rows = document.querySelectorAll(".batch-job-file");
				return rows[1]?.getAttribute("data-status") === "rejected" ? { status: "rejected" } : null;
			}),
		{ timeout: 15_000, desc: "第二份文档状态变为已拒绝" },
	);

	// 审阅报告模式不改原文件。
	assert.equal(readFileSync(join(cwd, FILE_A), "utf8"), ORIGINAL_A, "report 模式不应修改第一份原文件");
	assert.equal(readFileSync(join(cwd, FILE_B), "utf8"), ORIGINAL_B, "report 模式不应修改第二份原文件");
});

/* ── ⑥ 导出汇总 ───────────────────────────────────────────────────── */
await h.check("⑥ 导出汇总：工作区出现汇总 Markdown，界面显示路径与 toast", async () => {
	await win.evaluate(() => {
		const first = document.querySelectorAll(".batch-job-file")[0];
		if (first) first.click();
	});
	const before = new Set(readdirSync(cwd));
	assert.equal(await clickText(".batch-job-foot-actions .primary-btn", "导出汇总"), true, "「导出汇总」不可点");
	const result = await waitUntil(
		() =>
			win.evaluate(() => {
				const node = document.querySelector(".batch-export-result");
				return node === null ? null : { text: (node.textContent ?? "").trim() };
			}),
		{ timeout: 15_000, desc: "导出结果显示在页面上" },
	);
	assert.ok(result.text.includes("已导出汇总：批量审阅-"), `导出文案异常：${result.text}`);
	const exported = readdirSync(cwd).find(
		(name) => name.startsWith("批量审阅-") && name.endsWith(".md") && !before.has(name),
	);
	assert.ok(exported, `工作区里找不到新导出的汇总报告：${readdirSync(cwd).join(", ")}`);
	const markdown = readFileSync(join(cwd, exported), "utf8");
	assert.ok(markdown.includes("# 批量审阅报告"), "汇总报告缺少标题");
	assert.ok(markdown.includes(INSTRUCTION), "汇总报告应包含指令");
	assert.ok(markdown.includes("MOCK_BATCH_REVIEW"), "汇总报告应包含审阅结果");
	await waitUntil(
		() =>
			win.evaluate(() =>
				(document.querySelector(".toast-stack")?.textContent ?? "").includes("已导出汇总：批量审阅-"),
			),
		{ timeout: 5_000, desc: "导出成功 toast 出现" },
	);
	assert.ok(existsSync(join(cwd, exported)), "导出的汇总文件应存在");
});

/* ── ⑦ 浅 / 深色截图与窄窗口 ──────────────────────────────────────── */
await h.check("⑦ 浅色 / 深色截图，窄窗口折列不横向溢出", async () => {
	await win.evaluate(() => {
		const first = document.querySelectorAll(".batch-job-file")[0];
		if (first) first.click();
	});
	await h.waitForSettled();
	await closeWhatsNewBanner();
	await waitNoToast();
	await setTheme("light");
	await h.shoot("batch-docs-light");
	await setTheme("dark");
	await h.shoot("batch-docs-dark");
	await setTheme("light");

	const before = await win.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
	const actual = await resizeWindow(860, before.height);
	try {
		if (actual.width > 900) {
			h.skip("⑦ 浅色 / 深色截图，窄窗口折列不横向溢出", `窗口被钳制到 ${actual.width}px，> 900px 断点`);
		}
		const layout = await win.evaluate(() => {
			const grid = document.querySelector(".batch-review-grid");
			const overflow = document.documentElement.scrollWidth - window.innerWidth;
			return {
				columns: grid === null ? "" : getComputedStyle(grid).gridTemplateColumns,
				overflow,
			};
		});
		assert.ok(
			layout.columns.split(" ").length <= 1,
			`窄窗下审阅区应折成单列，实际 ${JSON.stringify(layout.columns)}`,
		);
		assert.ok(layout.overflow <= 1, `窄窗下不应横向溢出，实际多出 ${layout.overflow}px`);
	} finally {
		await resizeWindow(before.width, before.height);
	}
});

/* 先关应用再关 mock（daemon 与 mock 的长连接才会断开）。 */
await h.app().close();
await mock.close();
await h.finish();
