/**
 * 文档审阅规则台（#784）的真实 Electron 最小链路。
 *
 * 覆盖「只有真实启动 Electron 才暴露的那一层」：
 *   ① 命令面板「打开审阅规则台」与侧栏常驻入口；
 *   ② 第 1 步：文档搜索 / 类型筛选 / 多选；规则包编辑器校验与保存；套用示例；
 *      删除二次确认；浅 / 深色截图与窄窗不横向溢出；
 *   ③ 第 2 步：文档与规则回顾、补充说明、开始审阅（mock 真的收到 2 次请求，
 *      且请求体含规则口径与文档原文）；
 *   ④ 第 3 步：发现卡片（严重级别 / 规则 / 引文核对状态 / 问题 / 建议）、
 *      采纳 / 忽略切换与筛选、导出 Markdown、重名追加编号不覆盖；
 *      浅 / 深色截图与窄窗；原文档不变。
 *
 * 纯逻辑（筛选 / 草稿校验 / 状态文案 / 发现计数 / 事件归并 / 导出摘要）在
 * `tests/unit/rules-review-ui-core.test.mjs` 里钉死，这里不重复。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHarness, waitUntil } from "./lib/harness.mjs";
import { startMockModelServer } from "./mock-model-server.mjs";

const MOD = process.platform === "darwin" ? "Meta" : "Control";
const PROVIDER = "e2e-rules-review";
const MODEL = "rules-review-mock";
const CONTRACT_NAME = "采购合同";
const OTHER_NAME = "补充协议";
const ORIGINAL_A =
	"采购合同\n甲方：甲公司\n乙方：乙公司\n合同总金额：1,234.50 元\n付款周期为 90 日，明显超过行业惯例。\n";
const ORIGINAL_B =
	"补充协议\n甲方：甲公司\n乙方：乙公司\n本合同自双方签字盖章之日起生效，未尽事宜另行协商。\n";
const VERIFIED_COMMENT = "付款周期明显偏长，建议明确逾期利息与付款节点";
const VERIFIED_SUGGESTION = "建议将付款周期缩短至 30 日并约定逾期违约金";
const IGNORED_COMMENT = "这一条问题说明不应出现在报告里";
const UNVERIFIED_COMMENT = "这条引文在原文里找不到，应标记待核对";

const REPLY = JSON.stringify({
	findings: [
		{
			rule_id: "payment_terms",
			quote: "付款周期为 90 日，明显超过行业惯例。",
			comment: VERIFIED_COMMENT,
			suggestion: VERIFIED_SUGGESTION,
		},
		{
			rule_id: "liability",
			quote: "原文没有这一句违约条款",
			comment: UNVERIFIED_COMMENT,
			suggestion: "建议补充对等的违约责任条款",
		},
	],
});

const h = createHarness({ name: "rules-review" });
process.env.ZEROWORK_CONFIG_DIR = h.CONFIG_DIR;
const mock = await startMockModelServer({ reply: REPLY, models: [MODEL] });
await h.launch();
const win = h.window();
await h.dismissWhatsNew();

const cwd = join(h.WORKSPACE_DIR, "审阅规则工作区");
mkdirSync(cwd, { recursive: true });
writeFileSync(join(cwd, `${CONTRACT_NAME}.md`), ORIGINAL_A, "utf8");
writeFileSync(join(cwd, `${OTHER_NAME}.txt`), ORIGINAL_B, "utf8");
await win.evaluate((target) => window.kami.newTask(target), cwd);
await waitUntil(
	() => win.evaluate(async (target) => (await window.kami.snapshot()).state.cwd === target, cwd),
	{ timeout: 15_000, desc: "切换到审阅规则工作区" },
);

/* ── 通用小工具 ───────────────────────────────────────────────────── */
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

const clickSelector = async (selector) =>
	win.evaluate((selector) => {
		const el = document.querySelector(selector);
		if (!el || el.disabled === true) return false;
		el.click();
		return true;
	}, selector);

const clickText = async (selector, text) =>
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
	);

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

const waitRulesPage = (step) =>
	waitUntil(
		() =>
			win.evaluate((step) => {
				const page = document.querySelector("[data-rules-review-page]");
				if (page === null) return null;
				if (step !== undefined && page.getAttribute("data-rules-review-step") !== String(step)) return null;
				return { step: page.getAttribute("data-rules-review-step") };
			}, step),
		{ timeout: 15_000, desc: step === undefined ? "审阅规则台页面挂载" : `审阅规则台第 ${step} 步` },
	);

const waitFileNames = () =>
	waitUntil(
		() =>
			win.evaluate(() => {
				const names = [...document.querySelectorAll(".rules-review-file-row .rules-review-file-name")].map((el) =>
					(el.textContent ?? "").trim(),
				);
				return names.includes("采购合同.md") && names.includes("补充协议.txt") ? names : null;
			}),
		{ timeout: 15_000, desc: "第 1 步列出两份工作区文档" },
	);

const waitSamples = () =>
	waitUntil(
		() =>
			win.evaluate(() => {
				const names = [...document.querySelectorAll(".rules-review-sample-card .rules-review-sample-name")].map((el) =>
					(el.textContent ?? "").trim(),
				);
				return names.includes("合同风险审阅") && names.includes("公文规范审阅") ? names : null;
			}),
		{ timeout: 15_000, desc: "第 1 步列出两个内置示例规则包" },
	);

const toggleFile = async (name) => {
	const clicked = await win.evaluate((name) => {
		const row = [...document.querySelectorAll(".rules-review-file-row")].find(
			(el) => (el.querySelector(".rules-review-file-name")?.textContent ?? "").trim() === name,
		);
		const input = row?.querySelector('input[type="checkbox"]');
		if (input === undefined || input === null) return false;
		input.click();
		return true;
	}, name);
	assert.ok(clicked, `找不到文件行「${name}」`);
};

const setTheme = async (theme) => {
	await win.evaluate((value) => document.documentElement.setAttribute("data-theme", value), theme);
	await win.waitForTimeout(250);
};

const closeWhatsNewBanner = async () => {
	await win.evaluate(() => {
		try {
			const version = window.kami?.appVersion;
			if (typeof version === "string" && version !== "") localStorage.setItem("zw:seen-version", version);
		} catch {
			// localStorage 不可用时下面的点击仍会关闭当前横幅
		}
		const btn = document.querySelector(".whats-new-banner .welcome-banner-close");
		if (btn) btn.click();
	});
	await waitUntil(() => win.evaluate(() => document.querySelector(".whats-new-banner") === null), {
		timeout: 5_000,
		desc: "关闭新功能速览横幅",
	});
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

let stepTwoFileOrder = [];

/* ── 准备：注册 mock 模型 ─────────────────────────────────────────── */
await h.check("准备：注册 mock 模型并设为当前模型", async () => {
	const saved = await win.evaluate(
		async ({ baseUrl, provider, model }) => {
			const k = globalThis.kami;
			await k.saveCustomProvider(
				{
					id: provider,
					name: "E2E Rules Review",
					baseUrl,
					api: "openai-completions",
					models: [
						{
							id: model,
							name: "Mock Review",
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
			return k.snapshot();
		},
		{ baseUrl: mock.baseUrl, provider: PROVIDER, model: MODEL },
	);
	assert.equal(saved?.state?.modelId, `${PROVIDER}/${MODEL}`, "当前模型应切到 mock 模型");
});

/* ── ① 入口 ───────────────────────────────────────────────────────── */
await h.check("① 命令面板「打开审阅规则台」与侧栏常驻入口", async () => {
	await win.keyboard.press(`${MOD}+k`);
	await waitUntil(() => win.evaluate(() => document.querySelector(".command-palette-input") !== null), {
		timeout: 10_000,
		desc: "命令面板出现",
	});
	await win.locator(".command-palette-input").fill("审阅规则台");
	await waitUntil(
		() =>
			win.evaluate(() =>
				[...document.querySelectorAll('.command-palette [role="option"]')].some((el) =>
					(el.textContent ?? "").includes("打开审阅规则台"),
				),
			),
		{ timeout: 10_000, desc: "面板里出现「打开审阅规则台」" },
	);
	await win.keyboard.press("Enter");
	const page = await waitRulesPage(1);
	assert.equal(page.step, "1");
	assert.equal(await win.evaluate(() => document.querySelector(".rules-review-page h1")?.textContent ?? ""), "审阅规则台");
	await win.evaluate(() => document.querySelector('.rules-review-page .settings-head button[aria-label="返回"]')?.click());
	await waitUntil(() => win.evaluate(() => document.querySelector("[data-rules-review-page]") === null), {
		timeout: 10_000,
		desc: "返回离开审阅规则台",
	});
	await openNav("审阅规则台");
	await waitRulesPage(1);
	await waitFileNames();
	await waitSamples();
});

/* ── ② 第 1 步 ────────────────────────────────────────────────────── */
await h.check("② 第 1 步：文档筛选 / 多选；规则包编辑器校验与保存；删除确认；浅深截图与窄窗", async () => {
	const nextDisabled = () =>
		win.evaluate(() => document.querySelector(".rules-review-next-btn")?.disabled === true);
	assert.equal(await nextDisabled(), true, "未选文档与规则包时「下一步」应禁用");
	assert.ok(
		await win.evaluate(() =>
			(document.querySelector(".rules-review-footer-hint")?.textContent ?? "").includes("至少选择 1 份文档"),
		),
		"未选文档时应给出说明",
	);

	// 搜索与类型筛选。
	await setInput(".rules-review-search-input", "补充");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const names = [...document.querySelectorAll(".rules-review-file-row .rules-review-file-name")].map((el) =>
					(el.textContent ?? "").trim(),
				);
				return names.length === 1 && names[0] === "补充协议.txt" ? names : null;
			}),
		{ timeout: 5_000, desc: "搜索「补充」只剩补充协议.txt" },
	);
	await setInput(".rules-review-search-input", "");
	await waitFileNames();
	assert.equal(await clickText(".rules-review-type-filter button", "PDF"), true, "PDF 筛选不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const rows = document.querySelectorAll(".rules-review-file-row").length;
				const empty = document.querySelector(".rules-review-files-card .state-empty-title");
				return rows === 0 && empty !== null ? { rows } : null;
			}),
		{ timeout: 5_000, desc: "PDF 筛选为空态" },
	);
	assert.equal(await clickText(".rules-review-type-filter button", "全部"), true, "全部筛选不可点");
	await waitFileNames();

	// 规则包编辑器：空名称就地报错。
	assert.equal(await clickSelector(".rules-review-new-ruleset-btn"), true, "「新建规则包」不可点");
	await waitUntil(() => win.evaluate(() => document.querySelector("[data-rules-review-editor]") !== null), {
		timeout: 8_000,
		desc: "规则包编辑器出现",
	});
	assert.equal(await clickSelector(".rules-review-ruleset-save"), true, "「保存规则包」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const err = document.querySelector("[data-rules-review-editor] .rules-review-error-box")?.textContent ?? "";
				return err.includes("规则包名称") ? { err } : null;
			}),
		{ timeout: 8_000, desc: "空名称保存时给出就地错误" },
	);
	await clickText("[data-rules-review-editor] .rules-review-step-actions .mini-btn", "取消");
	await waitUntil(() => win.evaluate(() => document.querySelector("[data-rules-review-editor]") === null), {
		timeout: 8_000,
		desc: "取消关闭规则包编辑器",
	});

	// 选两份文档并套用示例规则包。
	await toggleFile(`${CONTRACT_NAME}.md`);
	await toggleFile(`${OTHER_NAME}.txt`);
	await waitUntil(
		() =>
			win.evaluate(() =>
				(document.querySelector(".rules-review-selection-count")?.textContent ?? "").includes("已选 2 份（上限 20）"),
			),
		{ timeout: 5_000, desc: "选中两份文档" },
	);
	assert.equal(await nextDisabled(), true, "只选文档未选规则包时「下一步」仍应禁用");
	assert.equal(
		await clickSelector('.rules-review-sample-card[data-sample-key="contract"] .rules-review-sample-apply'),
		true,
		"「套用示例」不可点",
	);
	await waitUntil(
		() =>
			win.evaluate(() => {
				const name = document.querySelector(".rules-review-chosen-name")?.textContent ?? "";
				const next = document.querySelector(".rules-review-next-btn");
				return name === "合同风险审阅" && next !== null && next.disabled === false ? { name } : null;
			}),
		{ timeout: 8_000, desc: "套用示例后所选规则包显示合同风险审阅且下一步可用" },
	);

	// 修改当前规则包并保存为工作区规则包。
	assert.equal(await clickSelector(".rules-review-edit-chosen"), true, "「修改当前规则包」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const editor = document.querySelector("[data-rules-review-editor]");
				if (editor === null) return null;
				const rows = editor.querySelectorAll(".rules-review-rule-row").length;
				const name = editor.querySelector("#rules-review-name")?.value ?? "";
				return rows === 5 && name === "合同风险审阅" ? { rows } : null;
			}),
		{ timeout: 8_000, desc: "编辑器带入示例的 5 条规则" },
	);
	await setInput("#rules-review-description", "保存到工作区的合同规则包");
	assert.equal(await clickSelector(".rules-review-ruleset-save"), true, "「保存规则包」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const editorGone = document.querySelector("[data-rules-review-editor]") === null;
				const card = document.querySelector('.rules-review-ruleset-card[data-ruleset-id="合同风险审阅"]');
				return editorGone && card !== null ? { saved: true } : null;
			}),
		{ timeout: 15_000, desc: "保存后规则包卡片出现在工作区列表" },
	);
	assert.ok(
		existsSync(join(cwd, ".zerowork", "review-rules", "合同风险审阅.json")),
		"保存的规则包应写入 .zerowork/review-rules/",
	);

	// 新建一份临时规则包并删除（二次确认），再切回合同风险审阅。
	assert.equal(await clickSelector(".rules-review-new-ruleset-btn"), true, "「新建规则包」不可点");
	await waitUntil(() => win.evaluate(() => document.querySelector("[data-rules-review-editor]") !== null), {
		timeout: 8_000,
		desc: "新建规则包编辑器出现",
	});
	await setInput("#rules-review-name", "临时规则包");
	await setInput("[data-rules-review-editor] .rules-review-rule-id", "tmp_rule");
	await setInput("[data-rules-review-editor] .rules-review-rule-instruction-input", "检查临时规则");
	assert.equal(await clickSelector(".rules-review-ruleset-save"), true, "临时规则包「保存规则包」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const editorGone = document.querySelector("[data-rules-review-editor]") === null;
				const card = document.querySelector('.rules-review-ruleset-card[data-ruleset-id="临时规则包"]');
				return editorGone && card !== null ? { saved: "临时规则包" } : null;
			}),
		{ timeout: 15_000, desc: "临时规则包卡片出现" },
	);
	assert.equal(
		await clickSelector('.rules-review-ruleset-card[data-ruleset-id="临时规则包"] .rules-review-ruleset-delete'),
		true,
		"临时规则包「删除」不可点",
	);
	await waitUntil(
		() =>
			win.evaluate(() =>
				document.querySelector(
					'.rules-review-ruleset-card[data-ruleset-id="临时规则包"] .rules-review-confirm-delete',
				) !== null
					? { confirm: true }
					: null,
			),
		{ timeout: 8_000, desc: "删除规则包二次确认出现" },
	);
	assert.equal(
		await clickSelector('.rules-review-ruleset-card[data-ruleset-id="临时规则包"] .rules-review-confirm-delete'),
		true,
		"「确认删除」不可点",
	);
	await waitUntil(
		() =>
			win.evaluate(() =>
				document.querySelector('.rules-review-ruleset-card[data-ruleset-id="临时规则包"]') === null
					? { removed: true }
					: null,
			),
		{ timeout: 15_000, desc: "删除后临时规则包卡片消失" },
	);
	assert.equal(
		existsSync(join(cwd, ".zerowork", "review-rules", "临时规则包.json")),
		false,
		"临时规则包文件应被删除",
	);
	// 删除的正是刚选用的临时规则包：重新点选合同风险审阅。
	await waitUntil(
		() =>
			win.evaluate(() => {
				const use = document.querySelector(
					'.rules-review-ruleset-card[data-ruleset-id="合同风险审阅"] .rules-review-ruleset-use',
				);
				return use !== null && use !== undefined && use.disabled === false ? { ready: true } : null;
			}),
		{ timeout: 15_000, desc: "删除后重新列出可用的合同风险审阅" },
	);
	assert.equal(
		await clickSelector('.rules-review-ruleset-card[data-ruleset-id="合同风险审阅"] .rules-review-ruleset-use'),
		true,
		"重新点选合同风险审阅不可点",
	);
	await waitUntil(
		() =>
			win.evaluate(() => {
				const badge = document.querySelector(
					'.rules-review-ruleset-card[data-ruleset-id="合同风险审阅"] .rules-review-ruleset-chosen-badge',
				);
				const next = document.querySelector(".rules-review-next-btn");
				return badge?.textContent?.includes("当前选用") && next !== null && next.disabled === false
					? { ready: true }
					: null;
			}),
		{ timeout: 15_000, desc: "重新选用合同风险审阅后卡片标为当前选用且下一步可用" },
	);

	await closeWhatsNewBanner();
	await waitNoToast();
	await setTheme("light");
	await h.shoot("rules-review-step1-light");
	await setTheme("dark");
	await h.shoot("rules-review-step1-dark");
	await setTheme("light");

	const before = await win.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
	const actual = await resizeWindow(860, before.height);
	try {
		if (actual.width <= 900) {
			const layout = await win.evaluate(() => {
				const grid = document.querySelector(".rules-review-step1-grid");
				const overflow = document.documentElement.scrollWidth - window.innerWidth;
				return {
					columns: grid === null ? "" : getComputedStyle(grid).gridTemplateColumns,
					overflow,
				};
			});
			assert.ok(
				layout.columns.split(" ").length <= 1,
				`窄窗下第 1 步应折成单列，实际 ${JSON.stringify(layout.columns)}`,
			);
			assert.ok(layout.overflow <= 1, `窄窗下第 1 步不应横向溢出，实际多出 ${layout.overflow}px`);
		} else {
			h.skip("窄窗折列（第 1 步）", `窗口被钳制到 ${actual.width}px，> 900px 断点`);
		}
	} finally {
		await resizeWindow(before.width, before.height);
	}
});

/* ── ③ 第 2 步 ────────────────────────────────────────────────────── */
await h.check("③ 第 2 步：回顾文档与规则、补充说明、开始审阅（mock 收到 2 次请求）", async () => {
	assert.equal(await clickSelector(".rules-review-next-btn"), true, "「下一步」不可点");
	await waitRulesPage(2);
	await waitUntil(
		() =>
			win.evaluate(() => {
				const table = document.querySelector(".rules-review-rules-table")?.textContent ?? "";
				const files = document.querySelectorAll(".rules-review-review-file-row").length;
				return table.includes("付款条款") && table.includes("付款节点") && files === 2
					? { ready: true }
					: null;
			}),
		{ timeout: 10_000, desc: "第 2 步展示两份文档与五条规则" },
	);
	stepTwoFileOrder = await win.evaluate(() =>
		[...document.querySelectorAll(".rules-review-review-file-row .rules-review-file-name")].map((el) =>
			(el.textContent ?? "").trim(),
		),
	);
	await setInput("#rules-review-extra-instruction", "重点关注付款周期");
	await closeWhatsNewBanner();
	await waitNoToast();
	await h.shoot("rules-review-step2-light");
	const beforeRequests = mock.requests.length;
	assert.equal(await clickSelector(".rules-review-start-btn"), true, "「开始审阅」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const page = document.querySelector("[data-rules-review-page]");
				const head = document.querySelector(".rules-review-job-head");
				return page?.getAttribute("data-rules-review-step") === "3" && head !== null
					? { step: "3" }
					: null;
			}),
	);
	await waitUntil(
		() =>
			win.evaluate(() =>
				document.querySelector(".rules-review-job-head")?.getAttribute("data-job-status") === "done"
					? { done: true }
					: null,
			),
		{ timeout: 30_000, desc: "审阅作业完成" },
	);
	await waitUntil(() => mock.requests.length >= beforeRequests + 2, {
		timeout: 15_000,
		desc: "mock 模型收到 2 次审阅请求",
	});
	const bodies = mock.requests.slice(beforeRequests).map((item) => JSON.stringify(item?.body ?? {}));
	assert.equal(bodies.length >= 2, true);
	for (const body of bodies) {
		assert.ok(body.includes("审阅规则"), "提示词应带审阅规则段");
		assert.ok(body.includes("payment_terms"), "提示词应带规则 id");
		assert.ok(body.includes("付款节点、比例、账期"), "提示词应带规则审阅口径");
		assert.ok(body.includes("重点关注付款周期"), "提示词应带本次补充说明");
	}
	assert.ok(
		bodies.some((body) => body.includes("合同总金额：1,234.50 元")),
		"提示词应带采购合同原文",
	);
	assert.ok(
		bodies.some((body) => body.includes("未尽事宜另行协商")),
		"提示词应带补充协议原文",
	);
});

/* ── ④ 第 3 步 ────────────────────────────────────────────────────── */
await h.check("④ 第 3 步：发现卡片与引文核对、采纳 / 忽略、筛选、导出报告与重名不覆盖", async () => {
	await waitUntil(
		() =>
			win.evaluate(() => {
				const sections = document.querySelectorAll(".rules-review-doc-section").length;
				const findings = document.querySelectorAll(".rules-review-finding").length;
				const verified = document.querySelectorAll(".rules-review-finding-status.rules-review-tone-ok").length;
				const unverified = document.querySelectorAll(".rules-review-finding-status.rules-review-tone-warn").length;
				return sections === 2 && findings === 4 && verified >= 1 && unverified >= 1
					? { sections, findings, verified, unverified }
					: null;
			}),
		{ timeout: 20_000, desc: "发现卡片出现：2 份文档、4 条发现、含已核对与待核对" },
	);

	const stepThreeFileOrder = await win.evaluate(() =>
		[...document.querySelectorAll(".rules-review-doc-section .rules-review-doc-name")].map((el) =>
			(el.textContent ?? "").trim(),
		),
	);
	assert.deepEqual(stepThreeFileOrder, stepTwoFileOrder, "第 3 步文档顺序应与第 2 步确认顺序一致");

	const sectionIndexes = await win.evaluate(() => {
		const indexOf = (name) => {
			const section = [...document.querySelectorAll(".rules-review-doc-section")].find(
				(el) => (el.querySelector(".rules-review-doc-name")?.textContent ?? "").trim() === name,
			);
			return section?.getAttribute("data-file-index") ?? null;
		};
		return { contract: indexOf("采购合同.md"), other: indexOf("补充协议.txt") };
	});
	assert.ok(sectionIndexes.contract !== null && sectionIndexes.other !== null, "两份文档分组都应存在");
	const contractIndex = sectionIndexes.contract;
	const otherIndex = sectionIndexes.other;

	const firstCard = await win.evaluate((idx) => {
		const card = document.querySelector(`.rules-review-doc-section[data-file-index="${idx}"] .rules-review-finding`);
		if (!card) return null;
		return {
			severity: (card.querySelector(".rules-review-severity-badge")?.textContent ?? "").trim(),
			rule: (card.querySelector(".rules-review-finding-rule")?.textContent ?? "").trim(),
			status: (card.querySelector(".rules-review-finding-status")?.textContent ?? "").trim(),
			quote: (card.querySelector(".rules-review-quote")?.textContent ?? "").trim(),
			comment: (card.querySelector(".rules-review-comment")?.textContent ?? "").trim(),
			suggestion: (card.querySelector(".rules-review-suggestion")?.textContent ?? "").trim(),
			included: card.getAttribute("data-included"),
		};
	}, contractIndex);
	assert.ok(firstCard !== null, "第一份文档应有一条发现卡片");
	assert.equal(firstCard.severity, "高", "严重级别取规则定义（付款条款为高）");
	assert.ok(firstCard.rule.includes("付款条款") && firstCard.rule.includes("payment_terms"), "卡片应显示规则标题与 id");
	assert.equal(firstCard.status, "已核对", "引文在原文命中应标已核对");
	assert.ok(firstCard.quote.includes("付款周期为 90 日"), "应显示原文引文");
	assert.ok(firstCard.comment.includes(VERIFIED_COMMENT), "应显示问题说明");
	assert.ok(firstCard.suggestion.includes(VERIFIED_SUGGESTION), "应显示建议改法");
	assert.equal(firstCard.included, "true", "发现默认采纳");
	assert.ok(
		await win.evaluate(
			(idx) =>
				(document.querySelector(
					`.rules-review-doc-section[data-file-index="${idx}"] .rules-review-quote-label`,
				)?.textContent ?? "").includes("原文引文"),
			contractIndex,
		),
		"已核对引文应标注原文引文",
	);

	const secondDocStatuses = await win.evaluate(
		(idx) =>
			[
				...document.querySelectorAll(
					`.rules-review-doc-section[data-file-index="${idx}"] .rules-review-finding-status`,
				),
			].map((el) => (el.textContent ?? "").trim()),
		otherIndex,
	);
	assert.deepEqual(secondDocStatuses, ["待核对", "待核对"], "第二份文档引文不在原文，应为待核对");
	assert.ok(
		await win.evaluate(
			(idx) =>
				(
					document.querySelector(
						`.rules-review-doc-section[data-file-index="${idx}"] .rules-review-finding-message`,
					)?.textContent ?? ""
				).includes("引文未在原文中找到"),
			contractIndex,
		),
		"未命中的发现应给出原因",
	);
	assert.ok(
		await win.evaluate(() => {
			const wrap = document.querySelector(".rules-review-quote-wrap-unverified");
			return wrap !== null && (wrap.querySelector(".rules-review-quote-label")?.textContent ?? "").includes("未在原文中找到");
		}),
		"待核对引文应使用警示样式并标注未在原文中找到",
	);

	// 忽略 → 采纳 → 再忽略一条：验证逐条切换。
	const ignoreFirst = `.rules-review-doc-section[data-file-index="${contractIndex}"] .rules-review-finding[data-finding-index="0"] .rules-review-ignore-btn`;
	const acceptFirst = `.rules-review-doc-section[data-file-index="${contractIndex}"] .rules-review-finding[data-finding-index="0"] .rules-review-accept-btn`;
	assert.equal(await clickSelector(ignoreFirst), true, "「忽略」不可点");
	await waitUntil(
		() =>
			win.evaluate((idx) => {
				const card = document.querySelector(
					`.rules-review-doc-section[data-file-index="${idx}"] .rules-review-finding[data-finding-index="0"]`,
				);
				const counts = document.querySelector(".rules-review-job-finding-counts")?.textContent ?? "";
				const ignoreBtn = card?.querySelector(".rules-review-ignore-btn");
				const acceptBtn = card?.querySelector(".rules-review-accept-btn");
				const pressed =
					ignoreBtn?.getAttribute("aria-pressed") === "true" &&
					ignoreBtn?.classList.contains("rules-review-action-active") &&
					acceptBtn?.getAttribute("aria-pressed") === "false";
				return card?.getAttribute("data-included") === "false" && counts.includes("已忽略 1") && pressed
					? { ignored: true }
					: null;
			}, contractIndex),
		{ timeout: 10_000, desc: "忽略后卡片标记已忽略、按钮选中态与计数更新" },
	);
	assert.equal(await clickSelector(acceptFirst), true, "「采纳」不可点");
	await waitUntil(
		() =>
			win.evaluate((idx) => {
				const card = document.querySelector(
					`.rules-review-doc-section[data-file-index="${idx}"] .rules-review-finding[data-finding-index="0"]`,
				);
				const counts = document.querySelector(".rules-review-job-finding-counts")?.textContent ?? "";
				return card?.getAttribute("data-included") === "true" && counts.includes("已忽略 0")
					? { accepted: true }
					: null;
			}, contractIndex),
		{ timeout: 10_000, desc: "采纳回来计数更新" },
	);
	assert.equal(
		await clickSelector(
			`.rules-review-doc-section[data-file-index="${contractIndex}"] .rules-review-finding[data-finding-index="1"] .rules-review-ignore-btn`,
		),
		true,
		"第二条「忽略」不可点",
	);
	await waitUntil(
		() =>
			win.evaluate(() => {
				const counts = document.querySelector(".rules-review-job-finding-counts")?.textContent ?? "";
				return counts.includes("已采纳 3") && counts.includes("已忽略 1") ? { counts } : null;
			}),
		{ timeout: 10_000, desc: "忽略一条后已采纳 3 · 已忽略 1" },
	);

	// 筛选：已忽略只剩 1 条。
	assert.equal(await clickText(".rules-review-filter button", "已忽略 1"), true, "「已忽略 1」筛选不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const cards = document.querySelectorAll(".rules-review-finding");
				return cards.length === 1 && cards[0].getAttribute("data-included") === "false"
					? { cards: cards.length }
					: null;
			}),
		{ timeout: 8_000, desc: "已忽略筛选只剩一条发现" },
	);
	assert.equal(await clickText(".rules-review-filter button", "全部 4"), true, "「全部 4」筛选不可点");
	await waitUntil(
		() => win.evaluate(() => (document.querySelectorAll(".rules-review-finding").length === 4 ? { all: true } : null)),
		{ timeout: 8_000, desc: "全部筛选恢复 4 条发现" },
	);

	await closeWhatsNewBanner();
	await waitNoToast();
	await setTheme("light");
	await h.shoot("rules-review-step3-light");
	await setTheme("dark");
	await h.shoot("rules-review-step3-dark");
	await setTheme("light");

	const before = await win.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
	const actual = await resizeWindow(860, before.height);
	try {
		if (actual.width <= 900) {
			const overflow = await win.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
			assert.ok(overflow <= 1, `窄窗下第 3 步不应横向溢出，实际多出 ${overflow}px`);
		} else {
			h.skip("窄窗检查（第 3 步）", `窗口被钳制到 ${actual.width}px，> 900px 断点`);
		}
	} finally {
		await resizeWindow(before.width, before.height);
	}

	// 导出 Markdown 审阅报告：默认目录 审阅报告/，只包含已采纳发现。
	assert.equal(await clickSelector(".rules-review-export-btn"), true, "「导出审阅报告」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const text = document.querySelector(".rules-review-export-result")?.textContent ?? "";
				return text.includes("审阅报告/审阅报告-合同风险审阅-") && text.includes(".md（2 份文档，3 条已采纳发现，")
					? { text }
					: null;
			}),
		{ timeout: 15_000, desc: "导出结果显示报告路径、文档数、采纳发现数与字节" },
	);
	const outDir = join(cwd, "审阅报告");
	await waitUntil(() => (existsSync(outDir) ? { exists: true } : null), {
		timeout: 5_000,
		desc: "导出目录 审阅报告/ 出现",
	});
	const mdFilesFirst = readdirSync(outDir).filter((name) => name.endsWith(".md"));
	assert.equal(mdFilesFirst.length, 1, `应只有一个报告文件：${JSON.stringify(mdFilesFirst)}`);
	const firstPath = join(outDir, mdFilesFirst[0]);
	const report = readFileSync(firstPath, "utf8");
	assert.ok(report.includes("# 审阅报告 · 合同风险审阅"), "报告应带规则包标题");
	assert.ok(report.includes("[高] 付款条款（payment_terms）"), "报告应包含已采纳发现");
	assert.ok(report.includes("引文核对：已核对"), "报告应标注已核对");
	assert.ok(report.includes(VERIFIED_COMMENT), "报告应包含问题说明");
	assert.ok(report.includes(VERIFIED_SUGGESTION), "报告应包含建议改法");
	assert.ok(report.includes("引文核对：待核对"), "报告应保留待核对标注");
	assert.equal(report.includes(IGNORED_COMMENT), false, "已忽略的发现不应写入报告正文");

	// 再导出一次：重名追加编号，不覆盖第一份。
	assert.equal(await clickSelector(".rules-review-export-btn"), true, "第二次「导出审阅报告」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const text = document.querySelector(".rules-review-export-result")?.textContent ?? "";
				return text.includes("（2）.md（2 份文档，3 条已采纳发现，") ? { text } : null;
			}),
		{ timeout: 15_000, desc: "重名报告自动追加（2）" },
	);
	const mdFilesSecond = readdirSync(outDir).filter((name) => name.endsWith(".md"));
	assert.equal(mdFilesSecond.length, 2, `重名导出不应覆盖已有文件：${JSON.stringify(mdFilesSecond)}`);
	assert.equal(readFileSync(firstPath, "utf8"), report, "第一份报告内容不应被改写");

	assert.equal(readFileSync(join(cwd, `${CONTRACT_NAME}.md`), "utf8"), ORIGINAL_A, "原 Markdown 文档应保持不变");
	assert.equal(readFileSync(join(cwd, `${OTHER_NAME}.txt`), "utf8"), ORIGINAL_B, "原文本文件应保持不变");
});

await h.app().close();
await mock.close();
await h.finish();
