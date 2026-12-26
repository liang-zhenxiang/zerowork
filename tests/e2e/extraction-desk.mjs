/**
 * 资料抽取台（#772）的真实 Electron 最小链路。
 *
 * 覆盖「只有真实启动 Electron 才暴露的那一层」：
 *   ① 命令面板「打开资料抽取台」与侧栏常驻入口；
 *   ② 第 1 步：工作区文档清单、筛选、多选；方案编辑器的校验与保存；套用示例；
 *      浅 / 深色截图与窄窗口不横向溢出；
 *   ③ 第 2 步：文档与字段回顾、补充说明、开始抽取（mock 模型真的收到 2 次请求）；
 *   ④ 第 3 步：结果表格、单元格状态与引文、编辑并保存；纳入开关；
 *      导出 CSV / XLSX、重名追加编号不覆盖；浅 / 深色截图与窄窗口；
 *   ⑤ 原文档内容不变。
 *
 * 纯逻辑（筛选 / 草稿校验 / 状态文案 / 表格列 / 事件归并 / 导出摘要）在
 * `tests/unit/extraction-ui-core.test.mjs` 里钉死，这里不重复。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import JSZip from "jszip";
import { createHarness, waitUntil } from "./lib/harness.mjs";
import { startMockModelServer } from "./mock-model-server.mjs";

const MOD = process.platform === "darwin" ? "Meta" : "Control";
const PROVIDER = "e2e-extraction-desk";
const MODEL = "extract-mock";
const CONTRACT_NAME = "采购合同";
const OTHER_NAME = "补充协议";
const ORIGINAL_A =
	"合同名称：软件采购合同\n甲方：甲公司\n乙方：乙公司\n合同总金额：1,234.50 元\n签署日期：2026 年 1 月 5 日\n";
const ORIGINAL_B =
	"合同名称：软件采购合同\n甲方：甲公司\n乙方：乙公司\n合同总金额：1,234.50 元\n签署日期：2026 年 1 月 5 日\n备注：补充协议\n";

const REPLY = JSON.stringify({
	contract_name: { value: "软件采购合同", evidence: "合同名称：软件采购合同" },
	party_a: { value: "甲公司", evidence: "甲方：甲公司" },
	party_b: { value: "乙公司", evidence: "乙方：乙公司" },
	amount: { value: "1,234.50元", evidence: "合同总金额：1,234.50 元" },
	sign_date: { value: "2026年1月5日", evidence: "签署日期：2026 年 1 月 5 日" },
});

const h = createHarness({ name: "extraction-desk" });
process.env.ZEROWORK_CONFIG_DIR = h.CONFIG_DIR;
const mock = await startMockModelServer({ reply: REPLY, models: [MODEL] });
await h.launch();
const win = h.window();
await h.dismissWhatsNew();

const cwd = join(h.WORKSPACE_DIR, "资料抽取工作区");
mkdirSync(cwd, { recursive: true });
writeFileSync(join(cwd, `${CONTRACT_NAME}.md`), ORIGINAL_A, "utf8");
writeFileSync(join(cwd, `${OTHER_NAME}.txt`), ORIGINAL_B, "utf8");
await win.evaluate((target) => window.kami.newTask(target), cwd);
await waitUntil(
	() => win.evaluate(async (target) => (await window.kami.snapshot()).state.cwd === target, cwd),
	{ timeout: 15_000, desc: "切换到资料抽取工作区" },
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

const clickSelector = async (selector) => {
	return win.evaluate((selector) => {
		const el = document.querySelector(selector);
		if (!el || el.disabled === true) return false;
		el.click();
		return true;
	}, selector);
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

const waitExtractPage = (step) =>
	waitUntil(
		() =>
			win.evaluate((step) => {
				const page = document.querySelector("[data-extract-page]");
				if (page === null) return null;
				if (step !== undefined && page.getAttribute("data-extract-step") !== String(step)) return null;
				return { step: page.getAttribute("data-extract-step") };
			}, step),
		{ timeout: 15_000, desc: step === undefined ? "资料抽取台页面挂载" : `资料抽取台第 ${step} 步` },
	);

const waitFileNames = () =>
	waitUntil(
		() =>
			win.evaluate(() => {
				const names = [...document.querySelectorAll(".extract-file-row .extract-file-name")].map((el) =>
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
				const names = [...document.querySelectorAll(".extract-sample-card .extract-sample-name")].map((el) =>
					(el.textContent ?? "").trim(),
				);
				return names.includes("合同关键信息") && names.includes("会议行动项") ? names : null;
			}),
		{ timeout: 15_000, desc: "第 1 步列出两个内置示例方案" },
	);

const toggleFile = async (name) => {
	const clicked = await win.evaluate((name) => {
		const row = [...document.querySelectorAll(".extract-file-row")].find(
			(el) => (el.querySelector(".extract-file-name")?.textContent ?? "").trim() === name,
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

/**
 * 截图前确保「新功能速览」横幅不会再冒出来：既写掉已读版本（阻止 1.2s / 4s
 * 定时器晚到的弹层），也点掉此刻已经在屏上的横幅。
 */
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

/* ── 准备：注册 mock 模型 ─────────────────────────────────────────── */
await h.check("准备：注册 mock 模型并设为当前模型", async () => {
	const saved = await win.evaluate(
		async ({ baseUrl, provider, model }) => {
			const k = globalThis.kami;
			await k.saveCustomProvider(
				{
					id: provider,
					name: "E2E Extraction Desk",
					baseUrl,
					api: "openai-completions",
					models: [
						{
							id: model,
							name: "Mock Extract",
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
await h.check("① 命令面板「打开资料抽取台」与侧栏常驻入口", async () => {
	await win.keyboard.press(`${MOD}+k`);
	await waitUntil(() => win.evaluate(() => document.querySelector(".command-palette-input") !== null), {
		timeout: 10_000,
		desc: "命令面板出现",
	});
	await win.locator(".command-palette-input").fill("资料抽取台");
	await waitUntil(
		() =>
			win.evaluate(() =>
				[...document.querySelectorAll('.command-palette [role="option"]')].some((el) =>
					(el.textContent ?? "").includes("打开资料抽取台"),
				),
			),
		{ timeout: 10_000, desc: "面板里出现「打开资料抽取台」" },
	);
	await win.keyboard.press("Enter");
	const page = await waitExtractPage(1);
	assert.equal(page.step, "1");
	assert.equal(await win.evaluate(() => document.querySelector(".extract-page h1")?.textContent ?? ""), "资料抽取台");
	await win.evaluate(() => document.querySelector('.extract-page .settings-head button[aria-label="返回"]')?.click());
	await waitUntil(() => win.evaluate(() => document.querySelector("[data-extract-page]") === null), {
		timeout: 10_000,
		desc: "返回离开资料抽取台",
	});
	await openNav("资料抽取台");
	await waitExtractPage(1);
	await waitFileNames();
	await waitSamples();
});

/* ── ② 第 1 步：选文档、方案编辑器与保存 ─────────────────────────── */
await h.check("② 第 1 步：文档筛选 / 多选；方案编辑器校验与保存；浅深截图与窄窗", async () => {
	await waitFileNames();
	const nextDisabled = () =>
		win.evaluate(() => document.querySelector(".extract-next-btn")?.disabled === true);
	assert.equal(await nextDisabled(), true, "未选文档与方案时「下一步」应禁用");
	assert.ok(
		await win.evaluate(() =>
			(document.querySelector(".extract-footer-hint")?.textContent ?? "").includes("至少选择 1 份文档"),
		),
		"未选文档时应给出说明",
	);

	// 搜索与类型筛选。
	await setInput(".extract-search-input", "补充");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const names = [...document.querySelectorAll(".extract-file-row .extract-file-name")].map((el) =>
					(el.textContent ?? "").trim(),
				);
				return names.length === 1 && names[0] === "补充协议.txt" ? names : null;
			}),
		{ timeout: 5_000, desc: "搜索「补充」只剩补充协议.txt" },
	);
	await setInput(".extract-search-input", "");
	await waitFileNames();
	assert.equal(await clickText(".extract-type-filter button", "Word"), true, "Word 筛选不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const empty = document.querySelector(".extract-files-card .state-empty-title")?.textContent ?? "";
				return empty.includes("没有匹配的文档") ? { empty: true } : null;
			}),
		{ timeout: 5_000, desc: "无 Word 文档时显示空态" },
	);
	assert.equal(await clickText(".extract-type-filter button", "全部"), true, "全部筛选不可点");
	await waitFileNames();

	// 新建方案的校验：空名称就地报错。
	assert.equal(await clickSelector(".extract-new-schema-btn"), true, "「新建方案」不可点");
	await waitUntil(() => win.evaluate(() => document.querySelector("[data-extract-editor]") !== null), {
		timeout: 8_000,
		desc: "方案编辑器出现",
	});
	assert.equal(await clickSelector(".extract-schema-save"), true, "「保存方案」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const err = document.querySelector("[data-extract-editor] .extract-error-box")?.textContent ?? "";
				return err.includes("方案名称") ? { err } : null;
			}),
		{ timeout: 8_000, desc: "空名称保存时给出就地错误" },
	);
	await clickText("[data-extract-editor] .extract-step-actions .mini-btn", "取消");
	await waitUntil(() => win.evaluate(() => document.querySelector("[data-extract-editor]") === null), {
		timeout: 8_000,
		desc: "取消关闭方案编辑器",
	});

	// 选两份文档并套用示例方案。
	await toggleFile(`${CONTRACT_NAME}.md`);
	await toggleFile(`${OTHER_NAME}.txt`);
	await waitUntil(
		() =>
			win.evaluate(() =>
				(document.querySelector(".extract-selection-count")?.textContent ?? "").includes("已选 2 份（上限 30）"),
			),
		{ timeout: 5_000, desc: "选中两份文档" },
	);
	assert.equal(await nextDisabled(), true, "只选文档未选方案时「下一步」仍应禁用");
	assert.equal(
		await clickSelector('.extract-sample-card[data-sample-key="contract"] .extract-sample-apply'),
		true,
		"「套用示例」不可点",
	);
	await waitUntil(
		() =>
			win.evaluate(() => {
				const name = document.querySelector(".extract-chosen-name")?.textContent ?? "";
				const next = document.querySelector(".extract-next-btn");
				return name === "合同关键信息" && next !== null && next.disabled === false ? { name } : null;
			}),
		{ timeout: 8_000, desc: "套用示例后所选方案显示合同关键信息且下一步可用" },
	);

	// 修改当前方案并保存为工作区方案。
	assert.equal(await clickSelector(".extract-edit-chosen"), true, "「修改当前方案」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const editor = document.querySelector("[data-extract-editor]");
				if (editor === null) return null;
				const rows = editor.querySelectorAll(".extract-field-row").length;
				const name = editor.querySelector("#extract-schema-name")?.value ?? "";
				return rows === 5 && name === "合同关键信息" ? { rows } : null;
			}),
		{ timeout: 8_000, desc: "编辑器带入示例的 5 个字段" },
	);
	assert.equal(await clickSelector(".extract-schema-save"), true, "「保存方案」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const editorGone = document.querySelector("[data-extract-editor]") === null;
				const card = document.querySelector('.extract-schema-card[data-schema-id="合同关键信息"]');
				return editorGone && card !== null ? { saved: true } : null;
			}),
		{ timeout: 15_000, desc: "保存后方案卡片出现在工作区列表" },
	);
	assert.ok(
		existsSync(join(cwd, ".zerowork", "extractors", "合同关键信息.json")),
		"保存的方案应写入 .zerowork/extractors/",
	);

	await closeWhatsNewBanner();
	await waitNoToast();
	await setTheme("light");
	await h.shoot("extraction-desk-step1-light");
	await setTheme("dark");
	await h.shoot("extraction-desk-step1-dark");
	await setTheme("light");

	// 窄窗口不横向溢出且双列折成单列。
	const before = await win.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
	const actual = await resizeWindow(860, before.height);
	try {
		if (actual.width <= 900) {
			const layout = await win.evaluate(() => {
				const grid = document.querySelector(".extract-step1-grid");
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

/* ── ③ 第 2 步：确认并运行 ───────────────────────────────────────── */
await h.check("③ 第 2 步：回顾文档与字段、补充说明、开始抽取（mock 收到 2 次请求）", async () => {
	assert.equal(await clickSelector(".extract-next-btn"), true, "「下一步」不可点");
	await waitExtractPage(2);
	await waitUntil(
		() =>
			win.evaluate(() => {
				const fields = document.querySelector(".extract-review-fields")?.textContent ?? "";
				const files = document.querySelectorAll(".extract-review-file-row").length;
				return fields.includes("甲方") && fields.includes("金额") && fields.includes("签署日期") && files === 2
					? { ready: true }
					: null;
			}),
		{ timeout: 10_000, desc: "第 2 步展示两份文档与五个字段" },
	);
	await setInput("#extract-extra-instruction", "金额按合同总金额填写");
	await closeWhatsNewBanner();
	await waitNoToast();
	await h.shoot("extraction-desk-step2-light");
	const beforeRequests = mock.requests.length;
	assert.equal(await clickSelector(".extract-start-btn"), true, "「开始抽取」不可点");
	await waitUntil(() =>
		win.evaluate(() => {
			const page = document.querySelector("[data-extract-page]");
			const head = document.querySelector(".extract-job-head");
			return page?.getAttribute("data-extract-step") === "3" && head !== null
				? { step: "3" }
				: null;
		}),
	);
	await waitUntil(() =>
		win.evaluate(() =>
			document.querySelector(".extract-job-head")?.getAttribute("data-job-status") === "done"
				? { done: true }
				: null,
		),
	{ timeout: 30_000, desc: "抽取作业完成" });
	await waitUntil(() => mock.requests.length >= beforeRequests + 2, {
		timeout: 15_000,
		desc: "mock 模型收到 2 次抽取请求",
	});
	const bodies = mock.requests.slice(beforeRequests).map((item) => JSON.stringify(item?.body ?? {}));
	assert.equal(bodies.length >= 2, true);
	for (const body of bodies) {
		assert.ok(body.includes("抽取说明"), "提示词应带抽取说明段");
		assert.ok(body.includes("金额只取合同总金额"), "提示词应带方案说明");
		assert.ok(body.includes("金额按合同总金额填写"), "提示词应带本次补充说明");
		assert.ok(body.includes("甲方：甲公司"), "提示词应带文档原文");
	}
});

/* ── ④ 第 3 步：审阅、引文、编辑、纳入与导出 ─────────────────────── */
await h.check("④ 第 3 步：表格与引文、编辑保存、纳入开关、导出 CSV / XLSX 与重名不覆盖", async () => {
	const waitRows = () =>
		waitUntil(
			() =>
				win.evaluate(() => {
					const rows = document.querySelectorAll(".extract-table tbody tr").length;
					const ok = document.querySelectorAll(".extract-cell-ok").length;
					return rows === 2 && ok >= 10 ? { rows, ok } : null;
				}),
			{ timeout: 20_000, desc: "结果表格出现 2 行且 10 个单元格已核对" },
		);
	await waitRows();

	// 单元格展示值 + 状态文案；点击打开引文面板。
	assert.equal(
		await win.evaluate(() => {
			const btn = document.querySelector('button.extract-cell[aria-label^="采购合同.md 甲方："]');
			if (!btn) return false;
			btn.click();
			return true;
		}),
		true,
		"找不到甲方单元格",
	);
	await waitUntil(
		() =>
			win.evaluate(() => {
				const value = document.querySelector("#extract-cell-value")?.value ?? "";
				const evidence = document.querySelector(".extract-evidence")?.textContent ?? "";
				return value === "甲公司" && evidence.includes("甲方：甲公司") ? { value, evidence } : null;
			}),
		{ timeout: 8_000, desc: "证据面板显示当前值与原文引文" },
	);
	await setInput("#extract-cell-value", "甲公司（修订）");
	assert.equal(await clickSelector(".extract-save-cell-btn"), true, "「保存修改」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const btn = document.querySelector('button.extract-cell[aria-label^="采购合同.md 甲方："]');
				const value = btn?.querySelector(".extract-cell-value")?.textContent ?? "";
				const status = btn?.querySelector(".extract-cell-status")?.textContent ?? "";
				return value === "甲公司（修订）" && status === "已修改" ? { value, status } : null;
			}),
		{ timeout: 10_000, desc: "保存后单元格显示修订值与已修改状态" },
	);

	await closeWhatsNewBanner();
	await waitNoToast();
	await setTheme("light");
	await h.shoot("extraction-desk-step3-light");
	await setTheme("dark");
	await h.shoot("extraction-desk-step3-dark");
	await setTheme("light");

	// 窄窗口：表格横向滚动留在容器内，页面不溢出。
	const before = await win.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
	const actual = await resizeWindow(860, before.height);
	try {
		if (actual.width <= 900) {
			const layout = await win.evaluate(() => {
				const grid = document.querySelector(".extract-table-layout");
				const wrap = document.querySelector(".extract-table-wrap");
				const overflow = document.documentElement.scrollWidth - window.innerWidth;
				return {
					columns: grid === null ? "" : getComputedStyle(grid).gridTemplateColumns,
					wrapOverflow: wrap === null ? "" : getComputedStyle(wrap).overflowX,
					overflow,
				};
			});
			assert.ok(
				layout.columns.split(" ").length <= 1,
				`窄窗下结果区应折成单列，实际 ${JSON.stringify(layout.columns)}`,
			);
			assert.equal(layout.wrapOverflow, "auto", "表格横向滚动应限制在 .extract-table-wrap 内");
			assert.ok(layout.overflow <= 1, `窄窗下结果区不应横向溢出，实际多出 ${layout.overflow}px`);
		} else {
			h.skip("窄窗折列（第 3 步）", `窗口被钳制到 ${actual.width}px，> 900px 断点`);
		}
	} finally {
		await resizeWindow(before.width, before.height);
	}

	// 取消勾选第二份文档：只导出第一份。
	await win.evaluate(() => {
		const checkbox = document.querySelector('.extract-table tbody tr[data-row-index="1"] .extract-include-checkbox');
		if (checkbox && checkbox.checked) checkbox.click();
	});
	await waitUntil(
		() =>
			win.evaluate(() => {
				const checkbox = document.querySelector('.extract-table tbody tr[data-row-index="1"] .extract-include-checkbox');
				const line = document.querySelector(".extract-job-counts-line")?.textContent ?? "";
				return checkbox !== null && checkbox.checked === false && line.includes("已勾选 1") ? { line } : null;
			}),
		{ timeout: 10_000, desc: "取消勾选后纳入计数变为 1" },
	);

	// 导出 CSV。
	assert.equal(await clickSelector(".extract-export-csv"), true, "「导出 CSV」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const text = document.querySelector(".extract-export-result")?.textContent ?? "";
				return text.includes("抽取结果/抽取-合同关键信息-") && text.includes(".csv（1 行，")
					? { text }
					: null;
			}),
		{ timeout: 15_000, desc: "CSV 导出结果显示路径、行数与字节" },
	);
	const outDir = join(cwd, "抽取结果");
	await waitUntil(() => (existsSync(outDir) ? { exists: true } : null), {
		timeout: 5_000,
		desc: "导出目录 抽取结果/ 出现",
	});
	const csvFilesFirst = readdirSync(outDir).filter((name) => name.endsWith(".csv"));
	assert.equal(csvFilesFirst.length, 1, `应只有一个 CSV 文件：${JSON.stringify(csvFilesFirst)}`);
	const firstCsvPath = join(outDir, csvFilesFirst[0]);
	const csvText = readFileSync(firstCsvPath, "utf8");
	assert.equal(csvText.startsWith("﻿"), true, "CSV 应带 UTF-8 BOM");
	assert.ok(csvText.includes("文档,合同名称,甲方,乙方,金额,签署日期"), "CSV 表头应为方案字段标签");
	assert.ok(csvText.includes("甲公司（修订）"), "CSV 应包含编辑后的值");
	assert.ok(csvText.includes("采购合同.md"), "CSV 应包含第一份文档");
	assert.equal(csvText.includes("补充协议.txt"), false, "取消勾选的文档不应进入 CSV");

	// 导出 XLSX。
	assert.equal(await clickSelector(".extract-export-xlsx"), true, "「导出 XLSX」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const text = document.querySelector(".extract-export-result")?.textContent ?? "";
				return text.includes(".xlsx（1 行，") ? { text } : null;
			}),
		{ timeout: 20_000, desc: "XLSX 导出结果显示" },
	);
	const xlsxFiles = readdirSync(outDir).filter((name) => name.endsWith(".xlsx"));
	assert.equal(xlsxFiles.length, 1, `应只有一个 XLSX 文件：${JSON.stringify(xlsxFiles)}`);
	const zip = await JSZip.loadAsync(readFileSync(join(outDir, xlsxFiles[0])));
	const sheet = await zip.file("xl/worksheets/sheet1.xml").async("string");
	assert.ok(sheet.includes("甲公司（修订）"), "XLSX 应包含编辑后的值");
	assert.equal(sheet.includes("补充协议.txt"), false, "取消勾选的文档不应进入 XLSX");

	// 再导出一次 CSV：重名追加编号，不覆盖第一份。
	assert.equal(await clickSelector(".extract-export-csv"), true, "第二次「导出 CSV」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const text = document.querySelector(".extract-export-result")?.textContent ?? "";
				return text.includes("（2）.csv（1 行，") ? { text } : null;
			}),
		{ timeout: 15_000, desc: "重名 CSV 自动追加（2）" },
	);
	const csvFilesSecond = readdirSync(outDir).filter((name) => name.endsWith(".csv"));
	assert.equal(csvFilesSecond.length, 2, `重名导出不应覆盖已有文件：${JSON.stringify(csvFilesSecond)}`);
	assert.equal(readFileSync(firstCsvPath, "utf8"), csvText, "第一次导出的 CSV 内容不应被改写");
});

/* ── ⑤ 原文档不变 ─────────────────────────────────────────────────── */
await h.check("⑤ 抽取与导出不修改原文档", async () => {
	assert.equal(readFileSync(join(cwd, `${CONTRACT_NAME}.md`), "utf8"), ORIGINAL_A, "原 Markdown 文档应保持不变");
	assert.equal(readFileSync(join(cwd, `${OTHER_NAME}.txt`), "utf8"), ORIGINAL_B, "原文本文件应保持不变");
});

await mock.close();
await h.app().close();
await h.finish();
