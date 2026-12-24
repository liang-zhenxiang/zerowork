/**
 * 批量文档工作台（#737 / #738）的真实 Electron 链路。
 *
 * 覆盖「只有真实启动 Electron 才暴露的那一层」：
 *   ① 命令面板「打开批量文档」与侧栏常驻入口；
 *   ② 第 1 步选文档：文件清单、搜索/类型筛选、2–30 校验；
 *   ③ 剧本页卡片「批量运行」：进入页面、预选剧本并自动到第 2 步；
 *   ④ 第 2 步自定义指令 + 审阅报告模式运行（mock 模型真的收到 2 次请求）；
 *   ⑤ 第 3 步结果与差异、逐份接受 / 拒绝；
 *   ⑥ report 模式原文件不变、导出汇总 Markdown（重名追加编号）；
 *   ⑦ 浅色 / 深色截图与窄窗口不横向溢出；
 *   ⑧ rewrite 模式 + 工作区剧本来源、接受写回存旧版本 / 拒绝不改 / 过期拒写；
 *   ⑨ 无可用模型：开始前给出可读错误，不创建作业；
 *   ⑩ 取消运行：不再发起后续请求，未完成份标为已取消。
 *
 * 纯逻辑（状态文案 / 过滤 / 前置校验 / 事件归并 / 差异摘要）在
 * `tests/unit/batch-docs-ui-core.test.mjs` 里钉死，这里不重复。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { versionsDir } from "../../src/main/daemon/config-paths.js";
import { listVersionFiles, readVersionContent, readVersionFile } from "../../src/main/daemon/version-store.js";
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
const FILE_C = "备注.txt";
const ORIGINAL_C = "备注原文：待复核。\n";
const EXTERNAL_C = "外部改动后的备注，不应被覆盖。\n";
const PLAYBOOK_FOCUS = "风险与待办";
const SLOW_PROVIDER = "e2e-batch-docs-slow";
const SLOW_MODEL = "batch-slow";
const SLOW_REPLY = "慢速改写结果。".repeat(40);

const h = createHarness({ name: "batch-docs" });
process.env.ZEROWORK_CONFIG_DIR = h.CONFIG_DIR;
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

/** 等按钮可点再点：状态事件先于 actionBusy 复位到达时，直接 click 会扑空。 */
const clickTextWhenEnabled = async (selector, text, desc = `「${text}」可点`) => {
	await waitUntil(
		() =>
			win.evaluate(
				({ selector, text }) => {
					const node = [...document.querySelectorAll(selector)].find(
						(el) => (el.textContent ?? "").trim() === text,
					);
					if (node === undefined || node.disabled === true) return false;
					node.click();
					return true;
				},
				{ selector, text },
			),
		{ timeout: 10_000, desc },
	);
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

const waitThreeFileNames = () =>
	waitUntil(
		() =>
			win.evaluate(() => {
				const names = [...document.querySelectorAll(".batch-file-row .batch-file-name")].map((el) =>
					(el.textContent ?? "").trim(),
				);
				return ["季度总结.md", "会议纪要.txt", "备注.txt"].every((name) => names.includes(name))
					? names
					: null;
			}),
		{ timeout: 15_000, desc: "第 1 步列出工作区三份文档" },
	);

const clickJobFile = async (name) => {
	const clicked = await win.evaluate((name) => {
		const row = [...document.querySelectorAll(".batch-job-file")].find(
			(el) => (el.querySelector(".batch-job-file-name")?.textContent ?? "").trim() === name,
		);
		if (!row) return false;
		row.click();
		return true;
	}, name);
	assert.ok(clicked, `找不到作业文件行「${name}」`);
	await waitUntil(
		() =>
			win.evaluate(
				(name) => (document.querySelector(".batch-detail-name")?.textContent ?? "").trim() === name,
				name,
			),
		{ timeout: 5_000, desc: `详情切到「${name}」` },
	);
};

const clickDetailAction = async (label) => {
	await clickTextWhenEnabled(".batch-detail-actions button", label, `详情操作「${label}」可点`);
};

const waitJobFileStatus = (name, status) =>
	waitUntil(
		() =>
			win.evaluate(
				({ name, status }) => {
					const row = [...document.querySelectorAll(".batch-job-file")].find(
						(el) => (el.querySelector(".batch-job-file-name")?.textContent ?? "").trim() === name,
					);
					return row?.getAttribute("data-status") === status ? { status } : null;
				},
				{ name, status },
			),
		{ timeout: 20_000, desc: `「${name}」状态变为 ${status}` },
	);

const ensurePlaybookSelected = async (name) => {
	const current = await win.evaluate(
		() => (document.querySelector(".batch-playbook-field .provider-select-trigger")?.textContent ?? "").trim(),
	);
	if (current === name) return;
	await win.evaluate(() => document.querySelector(".batch-playbook-field .provider-select-trigger")?.click());
	await waitUntil(
		() =>
			win.evaluate(
				(name) => {
					const opt = [...document.querySelectorAll(".batch-playbook-field .provider-option")].find(
						(el) => (el.querySelector(".provider-option-name")?.textContent ?? "").trim() === name,
					);
					if (!opt) return false;
					opt.click();
					return true;
				},
				name,
			),
		{ timeout: 8_000, desc: `选择工作区剧本「${name}」` },
	);
	await waitUntil(
		() =>
			win.evaluate(
				(name) =>
					(document.querySelector(".batch-playbook-field .provider-select-trigger")?.textContent ?? "").trim() ===
					name,
				name,
			),
		{ timeout: 5_000, desc: `剧本下拉显示「${name}」` },
	);
};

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
await h.check("⑥ 导出汇总：工作区出现汇总 Markdown，重名追加编号，界面显示路径与 toast", async () => {
	await win.evaluate(() => {
		const first = document.querySelectorAll(".batch-job-file")[0];
		if (first) first.click();
	});
	const before = new Set(readdirSync(cwd));
	await clickTextWhenEnabled(".batch-job-foot-actions .primary-btn", "导出汇总");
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

	// 同一分钟内再导出一次：重名不覆盖，追加（2）。
	await clickTextWhenEnabled(".batch-job-foot-actions .primary-btn", "导出汇总", "第二次「导出汇总」可点");
	const exportedSecond = await waitUntil(
		() => {
			const fresh = readdirSync(cwd).filter(
				(name) => name.startsWith("批量审阅-") && name.endsWith(".md") && !before.has(name) && name !== exported,
			);
			return fresh.length > 0 ? fresh[0] : null;
		},
		{ timeout: 15_000, desc: "第二次导出生成新文件" },
	);
	assert.ok(exportedSecond.includes("（2）"), `重名导出应追加编号，实际 ${exportedSecond}`);
	assert.ok(existsSync(join(cwd, exported)), "第一次导出的汇总文件不应被覆盖");
	await waitUntil(
		() =>
			win.evaluate(
				(name) => (document.querySelector(".batch-export-result")?.textContent ?? "").includes(name),
				exportedSecond,
			),
		{ timeout: 5_000, desc: "页面显示第二次导出结果" },
	);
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

/* ── ⑧ rewrite 模式 + 工作区剧本：接受写回 / 拒绝不改 / 过期拒写 ────── */
await h.check("⑧ rewrite + 工作区剧本：接受写回并存旧版本、拒绝不改、过期拒写", async () => {
	writeFileSync(join(cwd, FILE_C), ORIGINAL_C, "utf8");
	await clickTextWhenEnabled(".batch-job-head-actions .mini-btn", "新建批量任务");
	await waitBatchPage(1);
	await waitThreeFileNames();
	// 新建批量任务保留上一批已选文档与筛选。
	const keptSelection = await win.evaluate(
		() => document.querySelector(".batch-selection-count")?.textContent ?? "",
	);
	assert.ok(keptSelection.includes("已选 2 份（上限 30）"), `应保留已选两份，实际：${keptSelection}`);
	await toggleFile(FILE_C);
	await waitUntil(
		() =>
			win.evaluate(() =>
				(document.querySelector(".batch-selection-count")?.textContent ?? "").includes("已选 3 份（上限 30）")
					? { selected: 3 }
					: null,
			),
		{ timeout: 5_000, desc: "补选第三份文档" },
	);
	assert.equal(await clickText(".batch-step-actions .primary-btn", "下一步"), true, "下一步不可点");
	await waitBatchPage(2);

	assert.equal(
		await clickText('.batch-card [aria-label="运行模式"] .seg-toggle-btn', "改写"),
		true,
		"切到改写模式失败",
	);
	assert.equal(
		await clickText('.batch-card [aria-label="指令来源"] .seg-toggle-btn', "工作区剧本"),
		true,
		"切到工作区剧本失败",
	);
	await ensurePlaybookSelected(PLAYBOOK_NAME);
	await waitUntil(() => win.evaluate(() => document.querySelector("#batch-playbook-focus") !== null), {
		timeout: 8_000,
		desc: "剧本输入项「关注点」出现",
	});
	assert.ok(
		await win.evaluate(() =>
			(document.querySelector(".batch-mode-desc")?.textContent ?? "").includes("先保存旧版本"),
		),
		"改写模式应说明写回语义",
	);
	await setInput("#batch-playbook-focus", PLAYBOOK_FOCUS);
	const beforeRequests = mock.requests.length;
	await waitUntil(
		() =>
			win.evaluate(() => {
				const btn = [...document.querySelectorAll(".batch-step-actions .primary-btn")].find(
					(el) => (el.textContent ?? "").trim() === "开始运行（3 份）",
				);
				return btn !== undefined && btn.disabled === false ? { ready: true } : null;
			}),
		{ timeout: 8_000, desc: "填完剧本必填输入后「开始运行」可用" },
	);
	assert.equal(await clickText(".batch-step-actions .primary-btn", "开始运行（3 份）"), true, "开始按钮不可点");
	await waitBatchPage(3);
	await waitUntil(
		() =>
			win.evaluate(() => {
				const statuses = [...document.querySelectorAll(".batch-job-file")].map((el) =>
					el.getAttribute("data-status"),
				);
				return statuses.length === 3 && statuses.every((status) => status === "done") ? statuses : null;
			}),
		{ timeout: 60_000, desc: "三份文档状态都变为完成" },
	);
	const bodies = mock.requests.slice(beforeRequests).map((item) => JSON.stringify(item?.body ?? {}));
	assert.equal(bodies.length, 3, `rewrite 应恰有 3 次请求，实际 ${bodies.length}`);
	assert.ok(
		bodies.every((body) => body.includes(`请围绕 ${PLAYBOOK_FOCUS} 提炼要点。`)),
		"请求应包含工作区剧本插值后的提示词",
	);
	assert.ok(
		bodies.every((body) => body.includes("只输出改写后的完整文档正文")),
		"请求应包含改写模式的输出要求",
	);
	assert.ok(
		await win.evaluate(() => (document.querySelector(".batch-job-counts")?.textContent ?? "").includes("模式：改写")),
		"作业头部应标注改写模式",
	);

	// 接受第一份：写回原文件，并把旧内容存进文件历史。
	await clickJobFile(FILE_A);
	await clickDetailAction("接受");
	await waitJobFileStatus(FILE_A, "accepted");
	const expectedRewrite = REPLY.trim();
	await waitUntil(
		() => (readFileSync(join(cwd, FILE_A), "utf8") === expectedRewrite ? { written: true } : null),
		{ timeout: 8_000, desc: `${FILE_A} 被改写结果覆盖` },
	);
	const historyEntry = listVersionFiles({ dir: versionsDir() }).files.find((file) => file.name === FILE_A);
	assert.ok(historyEntry !== undefined, "文件历史里应出现被接受改写的文档");
	const meta = readVersionFile(historyEntry.key, { dir: versionsDir() });
	assert.ok(meta !== undefined && meta.versions.length > 0, "版本元数据里应至少有一条旧版");
	const savedOld = meta.versions
		.map((version) => readVersionContent(historyEntry.key, version.id, { dir: versionsDir() }))
		.find((entry) => entry.ok === true && entry.content === ORIGINAL_A);
	assert.ok(savedOld !== undefined, "文件历史里应保存改写前的旧内容");
	await waitUntil(
		() =>
			win.evaluate(() =>
				(document.querySelector(".batch-job-foot")?.textContent ?? "").includes("已接受：季度总结.md")
					? { notice: true }
					: null,
			),
		{ timeout: 8_000, desc: "接受成功提示出现" },
	);

	// 拒绝第二份：原文件保持不变。
	await clickJobFile(FILE_B);
	await clickDetailAction("拒绝");
	await waitJobFileStatus(FILE_B, "rejected");
	assert.equal(readFileSync(join(cwd, FILE_B), "utf8"), ORIGINAL_B, "被拒绝的文档不应被修改");

	// 运行后外部改动第三份：接受应标过期并拒写，不覆盖外部改动。
	writeFileSync(join(cwd, FILE_C), EXTERNAL_C, "utf8");
	await clickJobFile(FILE_C);
	await clickDetailAction("接受");
	const staleError = await waitUntil(
		() =>
			win.evaluate(() => {
				const text = document.querySelector(".batch-error-box")?.textContent ?? "";
				return text.includes("原文在批量运行后已被修改") ? { text } : null;
			}),
		{ timeout: 15_000, desc: "过期拒写的错误提示出现" },
	);
	assert.ok(staleError.text.includes("请重新生成后再接受"), `过期原因应可诊断：${staleError.text}`);
	await waitJobFileStatus(FILE_C, "stale");
	assert.equal(readFileSync(join(cwd, FILE_C), "utf8"), EXTERNAL_C, "过期文档不应被覆盖");
	await waitUntil(
		() =>
			win.evaluate(() =>
				(document.querySelector(".batch-job-counts")?.textContent ?? "").includes("已过期 1")
					? { counts: true }
					: null,
			),
		{ timeout: 8_000, desc: "作业计数显示已过期 1" },
	);
});

/* ── ⑨ 无可用模型：开始前给出可读错误，不创建作业 ───────────────────── */
await h.check("⑨ 模型不可用：开始前显示可读错误与设置指引，不发请求", async () => {
	await clickTextWhenEnabled(".batch-job-head-actions .mini-btn", "新建批量任务");
	await waitBatchPage(1);
	await waitThreeFileNames();
	assert.equal(await clickText(".batch-step-actions .primary-btn", "下一步"), true, "下一步不可点");
	await waitBatchPage(2);
	await win.evaluate((provider) => window.kami.removeApiKey(provider), PROVIDER);
	const beforeRequests = mock.requests.length;
	assert.equal(await clickText(".batch-step-actions .primary-btn", "开始运行（3 份）"), true, "开始按钮不可点");
	const message = await waitUntil(
		() =>
			win.evaluate(() => {
				const text = document.querySelector(".batch-error-box")?.textContent ?? "";
				return text.trim() === "" ? null : text.trim();
			}),
		{ timeout: 15_000, desc: "模型不可用错误文案出现" },
	);
	assert.ok(message.includes("模型"), `错误文案应说明模型问题：${message}`);
	assert.ok(message.includes("设置"), `错误文案应给出到设置检查的指引：${message}`);
	const page = await waitBatchPage();
	assert.equal(page.step, "2", "模型不可用时不应进入第 3 步");
	assert.equal(mock.requests.length, beforeRequests, "模型不可用时不应发出任何请求");
	await win.evaluate(({ provider, key }) => window.kami.setApiKey(provider, key), {
		provider: PROVIDER,
		key: "sk-e2e-dummy",
	});
	await win.evaluate((key) => window.kami.setModel(key), `${PROVIDER}/${MODEL}`);
});

/* ── ⑩ 取消运行：不再发起后续请求，未完成份标为已取消 ───────────────── */
let slowMock;
await h.check("⑩ 取消运行：中止当前请求、不再发起下一份，未完成份标为已取消", async () => {
	slowMock = await startMockModelServer({
		reply: SLOW_REPLY,
		models: [SLOW_MODEL],
		delayMs: 250,
	});
	{
		const saved = await win.evaluate(
			async ({ baseUrl, provider, model }) => {
				const k = globalThis.kami;
				await k.saveCustomProvider(
					{
						id: provider,
						name: "E2E Batch Docs Slow",
						baseUrl,
						api: "openai-completions",
						models: [
							{
								id: model,
								name: "Slow Batch",
								reasoning: false,
								vision: false,
								contextWindow: 128000,
								maxTokens: 4096,
							},
						],
					},
					"sk-e2e-slow",
				);
				await k.setModel(`${provider}/${model}`);
				return true;
			},
			{ baseUrl: slowMock.baseUrl, provider: SLOW_PROVIDER, model: SLOW_MODEL },
		);
		assert.equal(saved, true);
		// 仍在第 2 步：来源与剧本输入保持上一轮状态，直接开始。
		assert.equal(await clickText(".batch-step-actions .primary-btn", "开始运行（3 份）"), true, "开始按钮不可点");
		await waitBatchPage(3);
		await waitUntil(
			() =>
				win.evaluate(() => {
					const status = document.querySelector(".batch-job-status")?.getAttribute("data-status") ?? "";
					return status === "running" ? { running: true } : null;
				}),
			{ timeout: 15_000, desc: "批量作业进入运行中" },
		);
		await waitUntil(() => (slowMock.requests.length >= 1 ? { started: true } : null), {
			timeout: 30_000,
			desc: "慢速 mock 收到第一份文档请求",
		});
		assert.equal(await clickText(".batch-job-head-actions .mini-btn.danger", "取消运行"), true, "「取消运行」不可点");
		await waitUntil(
			() =>
				win.evaluate(() =>
					(document.querySelector(".batch-confirm-text")?.textContent ?? "").includes("确认取消正在运行的批量任务")
						? { confirm: true }
						: null,
				),
			{ timeout: 5_000, desc: "取消确认提示出现" },
		);
		assert.equal(await clickText(".batch-job-head-actions .mini-btn.danger", "确认取消"), true, "「确认取消」不可点");
		await waitUntil(
			() =>
				win.evaluate(() => {
					const status = document.querySelector(".batch-job-status")?.getAttribute("data-status") ?? "";
					const statuses = [...document.querySelectorAll(".batch-job-file")].map((el) =>
						el.getAttribute("data-status"),
					);
					return status === "cancelled" && statuses.length === 3 && statuses.every((item) => item === "cancelled")
						? { statuses }
						: null;
				}),
			{ timeout: 20_000, desc: "作业与全部文档状态变为已取消" },
		);
		// 作业已终态（取消并收尾）后才算这一步：此前已中止当前宿主、后续份不再发起。
		assert.equal(slowMock.requests.length, 1, `取消后不应发起剩余文档的请求，实际 ${slowMock.requests.length}`);
		assert.equal(
			await win.evaluate(() => document.querySelector(".batch-job-status")?.textContent ?? ""),
			"已取消",
		);
		assert.ok(
			await win.evaluate(() =>
				(document.querySelector(".batch-job-counts")?.textContent ?? "").includes("模式：改写"),
			),
			"取消后的作业仍保留模式说明",
		);
	}
});

/* 先关应用再关 mock（daemon 与 mock 的长连接才会断开）。 */
await h.app().close();
await mock.close();
await slowMock.close();
await h.finish();
