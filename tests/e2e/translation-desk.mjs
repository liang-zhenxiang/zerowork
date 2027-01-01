/**
 * 双语对照翻译台（#818）的真实 Electron 最小链路。
 *
 * 覆盖：入口（命令面板 / 侧栏）、第 1 步文档筛选 / 多选 / 语言选择 / 术语表编辑、
 * 保存、编辑与删除确认 / 套用示例、第 2 步回顾与补充要求、第 3 步双语对照 /
 * 缺失译文标记 / 筛选 / 编辑译文 / 单段重译 / 导出双语 Markdown 与 .docx /
 * 重名追加编号不覆盖；浅 / 深截图与窄窗；损坏文档单份失败；
 * 无模型时开始前可读错误且不发请求；审计不含原文 / 译文 / 术语正文 / 补充要求；
 * 不创建会话；原文档不变。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import JSZip from "jszip";
import { auditLogDir } from "../../src/main/daemon/audit.js";
import { createHarness, waitUntil } from "./lib/harness.mjs";
import { startMockModelServer } from "./mock-model-server.mjs";

const MOD = process.platform === "darwin" ? "Meta" : "Control";
const PROVIDER = "e2e-translation";
const MODEL = "translation-mock";
const DOC_NAME = "合同说明";
const DOCX_NAME = "附件文档";
const OTHER_NAME = "其他资料";
const CORRUPT_NAME = "损坏";
const ORIGINAL_DOC = "# 标题\n\n甲方签订合同。\n\n乙方履行义务。\n";
const ORIGINAL_OTHER = "这份资料不参与本次翻译。\n";
const ORIGINAL_CORRUPT = "这不是一个合法的 docx 压缩包";
const GLOSSARY_NAME = "E2E翻译术语";
const INSTRUCTION = "保持正式语气";
const REPLY = JSON.stringify({
	translations: [
		{ id: 1, text: "# Title" },
		{ id: 2, text: "Party A signs the Contract." },
	],
});

const h = createHarness({ name: "translation-desk" });
process.env.ZEROWORK_CONFIG_DIR = h.CONFIG_DIR;
const mock = await startMockModelServer({ reply: REPLY, models: [MODEL] });
await h.launch();
const win = h.window();
await h.dismissWhatsNew();

const cwd = join(h.WORKSPACE_DIR, "翻译工作区");
mkdirSync(cwd, { recursive: true });
writeFileSync(join(cwd, `${DOC_NAME}.md`), ORIGINAL_DOC, "utf8");
writeFileSync(join(cwd, `${OTHER_NAME}.txt`), ORIGINAL_OTHER, "utf8");
const docxZip = new JSZip();
docxZip.file("[Content_Types].xml", '<?xml version="1.0"?><Types/>');
docxZip.file("extra/keep.txt", "其他条目原样保留");
docxZip.file(
	"word/document.xml",
	'<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>附件甲方条款。</w:t></w:r></w:p><w:p><w:r><w:t>第二段附件内容。</w:t></w:r></w:p></w:body></w:document>',
);
const ORIGINAL_DOCX = await docxZip.generateAsync({ type: "nodebuffer" });
writeFileSync(join(cwd, `${DOCX_NAME}.docx`), ORIGINAL_DOCX);
writeFileSync(join(cwd, `${CORRUPT_NAME}.docx`), ORIGINAL_CORRUPT, "utf8");
await win.evaluate((target) => window.kami.newTask(target), cwd);
await waitUntil(
	() => win.evaluate(async (target) => (await window.kami.snapshot()).state.cwd === target, cwd),
	{ timeout: 15_000, desc: "切换到翻译工作区" },
);

/* ── 小工具 ───────────────────────────────────────────────────────── */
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

const setSelect = async (selector, value) => {
	await win.evaluate(
		({ selector, value }) => {
			const el = document.querySelector(selector);
			if (!el) throw new Error(`找不到下拉框 ${selector}`);
			const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value").set;
			setter.call(el, value);
			el.dispatchEvent(new window.Event("change", { bubbles: true }));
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

const waitTranslationPage = (step) =>
	waitUntil(
		() =>
			win.evaluate((step) => {
				const page = document.querySelector("[data-translation-page]");
				if (page === null) return null;
				if (step !== undefined && page.getAttribute("data-translation-step") !== String(step)) return null;
				return { step: page.getAttribute("data-translation-step") };
			}, step),
		{ timeout: 15_000, desc: step === undefined ? "双语翻译台页面挂载" : `双语翻译台第 ${step} 步` },
	);

const waitFileNames = () =>
	waitUntil(
		() =>
			win.evaluate(() => {
				const names = [...document.querySelectorAll(".translation-file-row .translation-file-name")].map((el) =>
					(el.textContent ?? "").trim(),
				);
				return names.includes("合同说明.md") && names.includes("其他资料.txt") && names.includes("损坏.docx") && names.includes("附件文档.docx")
					? names
					: null;
			}),
		{ timeout: 15_000, desc: "第 1 步列出四份工作区文档" },
	);

const waitSamples = () =>
	waitUntil(
		() =>
			win.evaluate(() => {
				const names = [...document.querySelectorAll(".translation-sample-card .translation-sample-name")].map((el) =>
					(el.textContent ?? "").trim(),
				);
				return names.includes("中英商务术语") && names.includes("中英产品术语") ? names : null;
			}),
		{ timeout: 15_000, desc: "第 1 步列出两个内置示例术语表" },
	);

const toggleFile = async (name) => {
	const clicked = await win.evaluate((name) => {
		const row = [...document.querySelectorAll(".translation-file-row")].find(
			(el) => (el.querySelector(".translation-file-name")?.textContent ?? "").trim() === name,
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

const listSessionKeys = () =>
	win.evaluate(async () => {
		const result = await globalThis.kami.listSessions();
		const list = Array.isArray(result) ? result : result?.sessions ?? [];
		return list.map((item) => item?.path ?? item?.id ?? item?.file ?? "").sort();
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

let sessionKeysBefore = [];

/* ── 准备：注册 mock 模型 ─────────────────────────────────────────── */
await h.check("准备：注册 mock 模型并设为当前模型", async () => {
	const saved = await win.evaluate(
		async ({ baseUrl, provider, model }) => {
			const k = globalThis.kami;
			await k.saveCustomProvider(
				{
					id: provider,
					name: "E2E Translation",
					baseUrl,
					api: "openai-completions",
					models: [
						{
							id: model,
							name: "Mock Translation",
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
	sessionKeysBefore = await listSessionKeys();
});

/* ── ① 入口 ───────────────────────────────────────────────────────── */
await h.check("① 命令面板「打开双语翻译台」与侧栏常驻入口", async () => {
	await win.keyboard.press(`${MOD}+k`);
	await waitUntil(() => win.evaluate(() => document.querySelector(".command-palette-input") !== null), {
		timeout: 10_000,
		desc: "命令面板出现",
	});
	await win.locator(".command-palette-input").fill("双语翻译台");
	await waitUntil(
		() =>
			win.evaluate(() =>
				[...document.querySelectorAll('.command-palette [role="option"]')].some((el) =>
					(el.textContent ?? "").includes("打开双语翻译台"),
				),
			),
		{ timeout: 10_000, desc: "面板里出现「打开双语翻译台」" },
	);
	await win.keyboard.press("Enter");
	const page = await waitTranslationPage(1);
	assert.equal(page.step, "1");
	assert.equal(await win.evaluate(() => document.querySelector(".translation-page h1")?.textContent ?? ""), "双语翻译台");
	await win.evaluate(() => document.querySelector('.translation-page .settings-head button[aria-label="返回"]')?.click());
	await waitUntil(() => win.evaluate(() => document.querySelector("[data-translation-page]") === null), {
		timeout: 10_000,
		desc: "返回离开双语翻译台",
	});
	await openNav("双语翻译台");
	await waitTranslationPage(1);
	await waitFileNames();
	await waitSamples();
});

/* ── ② 第 1 步 ────────────────────────────────────────────────────── */
await h.check("② 第 1 步：文档筛选 / 多选；语言；术语表编辑器校验、保存、编辑与删除确认；浅深截图与窄窗", async () => {
	const nextDisabled = () =>
		win.evaluate(() => document.querySelector(".translation-next-btn")?.disabled === true);
	assert.equal(await nextDisabled(), true, "未选文档时「下一步」应禁用");
	assert.ok(
		await win.evaluate(() =>
			(document.querySelector(".translation-footer-hint")?.textContent ?? "").includes("至少选择 1 份文档"),
		),
		"未选文档时应给出说明",
	);

	await setInput(".translation-search-input", "其他");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const names = [...document.querySelectorAll(".translation-file-row .translation-file-name")].map((el) =>
					(el.textContent ?? "").trim(),
				);
				return names.length === 1 && names[0] === "其他资料.txt" ? names : null;
			}),
		{ timeout: 5_000, desc: "搜索「其他」只剩其他资料.txt" },
	);
	await setInput(".translation-search-input", "");
	await waitFileNames();
	assert.equal(await clickText(".translation-type-filter button", "Word"), true, "Word 筛选不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const names = [...document.querySelectorAll(".translation-file-row .translation-file-name")]
					.map((el) => (el.textContent ?? "").trim())
					.sort();
				return names.length === 2 && names.includes("损坏.docx") && names.includes("附件文档.docx") ? names : null;
			}),
		{ timeout: 5_000, desc: "Word 筛选只剩两份 docx" },
	);
	assert.equal(await clickText(".translation-type-filter button", "文本"), true, "文本筛选不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const names = [...document.querySelectorAll(".translation-file-row .translation-file-name")].map((el) =>
					(el.textContent ?? "").trim(),
				);
				return names.length === 1 && names[0] === "其他资料.txt" ? names : null;
			}),
		{ timeout: 5_000, desc: "文本筛选只剩其他资料.txt" },
	);
	assert.equal(await clickText(".translation-type-filter button", "全部"), true, "全部筛选不可点");
	await waitFileNames();

	// 目标 / 源语言下拉。
	await setSelect("#translation-target-language", "en");
	await setSelect("#translation-source-language", "zh-CN");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const summary = document.querySelector(".translation-footer-summary")?.textContent ?? "";
				return summary.includes("English") ? { summary } : null;
			}),
		{ timeout: 5_000, desc: "目标语言切到 English 后摘要更新" },
	);

	// 新建术语表：空名称校验。
	assert.equal(await clickSelector(".translation-new-glossary-btn"), true, "「新建术语表」不可点");
	await waitUntil(() => win.evaluate(() => document.querySelector("[data-translation-editor]") !== null), {
		timeout: 8_000,
		desc: "术语表编辑器出现",
	});
	assert.equal(await clickSelector(".translation-profile-save"), true, "「保存术语表」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const err = document.querySelector("[data-translation-editor] .translation-error-box")?.textContent ?? "";
				return err.includes("术语表名称") ? { err } : null;
			}),
		{ timeout: 8_000, desc: "空名称保存时给出就地错误" },
	);
	await setInput("#translation-glossary-name", GLOSSARY_NAME);
	await setInput("#translation-glossary-description", "保存到工作区的翻译术语表");
	await setInput('[data-translation-editor] [aria-label="第 1 行原文词"]', "甲方");
	await setInput('[data-translation-editor] [aria-label="第 1 行译文词"]', "Party A");
	assert.equal(await clickSelector(".translation-profile-save"), true, "「保存术语表」不可点");
	await waitUntil(
		() =>
			win.evaluate((id) => {
				const editorGone = document.querySelector("[data-translation-editor]") === null;
				const card = document.querySelector(`.translation-profile-card[data-glossary-id="${id}"]`);
				return editorGone && card !== null ? { saved: true } : null;
			}, GLOSSARY_NAME),
		{ timeout: 15_000, desc: "保存后术语表卡片出现在工作区列表" },
	);
	assert.ok(
		existsSync(join(cwd, ".zerowork", "glossaries", `${GLOSSARY_NAME}.json`)),
		"保存的术语表应写入 .zerowork/glossaries/",
	);

	// 编辑已保存术语表。
	assert.equal(
		await clickSelector(`.translation-profile-card[data-glossary-id="${GLOSSARY_NAME}"] .translation-profile-edit`),
		true,
		"「编辑」不可点",
	);
	await waitUntil(
		() =>
			win.evaluate((id) => {
				const editor = document.querySelector("[data-translation-editor]");
				return editor !== null && editor.querySelector("#translation-glossary-name")?.value === id
					? { editing: true }
					: null;
			}, GLOSSARY_NAME),
		{ timeout: 8_000, desc: "编辑术语表编辑器出现" },
	);
	await setInput("#translation-glossary-description", "编辑后的术语表说明");
	assert.equal(await clickSelector(".translation-profile-save"), true, "编辑保存不可点");
	await waitUntil(
		() =>
			win.evaluate((id) => {
				const editorGone = document.querySelector("[data-translation-editor]") === null;
				const desc =
					document.querySelector(`.translation-profile-card[data-glossary-id="${id}"] .translation-profile-desc`)
						?.textContent ?? "";
				return editorGone && desc.includes("编辑后的术语表说明") ? { desc } : null;
			}, GLOSSARY_NAME),
		{ timeout: 15_000, desc: "编辑术语表保存后卡片描述更新" },
	);

	// 新建临时术语表并删除（二次确认）。
	assert.equal(await clickSelector(".translation-new-glossary-btn"), true, "「新建术语表」不可点");
	await waitUntil(() => win.evaluate(() => document.querySelector("[data-translation-editor]") !== null), {
		timeout: 8_000,
		desc: "临时术语表编辑器出现",
	});
	await setInput("#translation-glossary-name", "临时术语表");
	await setInput('[data-translation-editor] [aria-label="第 1 行原文词"]', "乙方");
	await setInput('[data-translation-editor] [aria-label="第 1 行译文词"]', "Party B");
	assert.equal(await clickSelector(".translation-profile-save"), true, "临时术语表「保存术语表」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const editorGone = document.querySelector("[data-translation-editor]") === null;
				const card = document.querySelector('.translation-profile-card[data-glossary-id="临时术语表"]');
				return editorGone && card !== null ? { saved: "临时术语表" } : null;
			}),
		{ timeout: 15_000, desc: "临时术语表卡片出现" },
	);
	assert.equal(
		await clickSelector('.translation-profile-card[data-glossary-id="临时术语表"] .translation-profile-delete'),
		true,
		"临时术语表「删除」不可点",
	);
	await waitUntil(
		() =>
			win.evaluate(() =>
				document.querySelector(
					'.translation-profile-card[data-glossary-id="临时术语表"] .translation-confirm-delete',
				) !== null
					? { confirm: true }
					: null,
			),
		{ timeout: 8_000, desc: "删除术语表二次确认出现" },
	);
	assert.equal(
		await clickSelector('.translation-profile-card[data-glossary-id="临时术语表"] .translation-confirm-delete'),
		true,
		"「确认删除」不可点",
	);
	await waitUntil(
		() =>
			win.evaluate(() =>
				document.querySelector('.translation-profile-card[data-glossary-id="临时术语表"]') === null
					? { removed: true }
					: null,
			),
		{ timeout: 15_000, desc: "删除后临时术语表卡片消失" },
	);
	assert.equal(
		existsSync(join(cwd, ".zerowork", "glossaries", "临时术语表.json")),
		false,
		"临时术语表文件应被删除",
	);
	await waitUntil(
		() =>
			win.evaluate(() => {
				const btn = document.querySelector(
					'.translation-sample-card[data-sample-key="business_zh_en"] .translation-sample-apply',
				);
				return btn !== null && btn !== undefined && btn.disabled === false ? { ready: true } : null;
			}),
		{ timeout: 10_000, desc: "删除术语表后示例区重新渲染并可套用" },
	);

	// 套用示例后切回已保存术语表，并选择文档。
	assert.equal(
		await clickSelector('.translation-sample-card[data-sample-key="business_zh_en"] .translation-sample-apply'),
		true,
		"「套用示例」不可点",
	);
	await waitUntil(
		() =>
			win.evaluate(() => {
				const name = document.querySelector(".translation-chosen-name")?.textContent ?? "";
				return name === "中英商务术语" ? { name } : null;
			}),
		{ timeout: 8_000, desc: "套用示例后显示当前术语表" },
	);
	await waitUntil(
		() =>
			win.evaluate((id) => {
				const use = document.querySelector(
					`.translation-profile-card[data-glossary-id="${id}"] .translation-profile-use`,
				);
				return use !== null && use !== undefined && use.disabled === false ? { ready: true } : null;
			}, GLOSSARY_NAME),
		{ timeout: 15_000, desc: "列表恢复可用术语表按钮" },
	);
	assert.equal(
		await clickSelector(`.translation-profile-card[data-glossary-id="${GLOSSARY_NAME}"] .translation-profile-use`),
		true,
		"选用已保存术语表不可点",
	);
	await toggleFile(`${DOC_NAME}.md`);
	await toggleFile(`${DOCX_NAME}.docx`);
	await toggleFile(`${CORRUPT_NAME}.docx`);
	await waitUntil(
		() =>
			win.evaluate((id) => {
				const count = (document.querySelector(".translation-selection-count")?.textContent ?? "").includes(
					"已选 3 份（上限 10）",
				);
				const badge = document.querySelector(
					`.translation-profile-card[data-glossary-id="${id}"] .translation-profile-chosen-badge`,
				);
				const next = document.querySelector(".translation-next-btn");
				return count && badge?.textContent?.includes("当前选用") && next !== null && next.disabled === false
					? { ready: true }
					: null;
			}, GLOSSARY_NAME),
		{ timeout: 10_000, desc: "选中文档与已保存术语表后下一步可用" },
	);

	await closeWhatsNewBanner();
	await waitNoToast();
	await setTheme("light");
	await h.shoot("translation-desk-step1-light");
	await setTheme("dark");
	await h.shoot("translation-desk-step1-dark");
	await setTheme("light");

	const before = await win.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
	const actual = await resizeWindow(860, before.height);
	try {
		if (actual.width <= 900) {
			const layout = await win.evaluate(() => {
				const grid = document.querySelector(".translation-step1-grid");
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
await h.check("③ 第 2 步：回顾文档 / 语言 / 术语表 / 补充要求并开始翻译", async () => {
	assert.equal(await clickSelector(".translation-next-btn"), true, "「下一步」不可点");
	await waitTranslationPage(2);
	await waitUntil(
		() =>
			win.evaluate((id) => {
				const text = document.querySelector(".translation-review-grid")?.textContent ?? "";
				const files = document.querySelectorAll(".translation-review-file-row").length;
				return text.includes("English") &&
					text.includes("简体中文") &&
					text.includes(id) &&
					text.includes("甲方 → Party A") &&
					files === 3
					? { ready: true }
					: null;
			}, GLOSSARY_NAME),
		{ timeout: 10_000, desc: "第 2 步展示三份文档、语言与术语映射" },
	);
	await setInput("#translation-instruction", INSTRUCTION);
	await closeWhatsNewBanner();
	await waitNoToast();
	await h.shoot("translation-desk-step2-light");
	const beforeRequests = mock.requests.length;
	assert.equal(await clickSelector(".translation-start-btn"), true, "「开始翻译」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const page = document.querySelector("[data-translation-page]");
				const head = document.querySelector(".translation-job-head");
				return page?.getAttribute("data-translation-step") === "3" && head !== null ? { step: "3" } : null;
			}),
		{ timeout: 15_000, desc: "进入第 3 步" },
	);
	await waitUntil(
		() =>
			win.evaluate(() =>
				document.querySelector(".translation-job-head")?.getAttribute("data-job-status") === "done"
					? { done: true }
					: null,
			),
		{ timeout: 20_000, desc: "翻译作业完成" },
	);
	assert.equal(mock.requests.length, beforeRequests + 2, "损坏文档不发请求：md 与 docx 各发起 1 次请求");
	const bodyTexts = mock.requests.slice(beforeRequests).map((item) => JSON.stringify(item?.body ?? {}));
	assert.ok(bodyTexts.some((text) => text.includes("[1] # 标题") && text.includes("乙方履行义务。")), "md 请求体应包含全部编号段落");
	assert.ok(bodyTexts.some((text) => text.includes("[1] 附件甲方条款。") && text.includes("[2] 第二段附件内容。")), "docx 请求体应包含正文段落");
	for (const text of bodyTexts) {
		assert.ok(text.includes("English"), "请求体应包含目标语言");
		assert.ok(text.includes("甲方 → Party A"), "请求体应包含术语映射");
		assert.ok(text.includes(INSTRUCTION), "请求体应包含补充要求");
	}
});

/* ── ④ 第 3 步 ────────────────────────────────────────────────────── */
await h.check("④ 第 3 步：双语对照 / 缺失标记 / 筛选 / 编辑 / 重译 / 导出与截图", async () => {
	await waitUntil(
		() =>
			win.evaluate(() => {
				const pairs = document.querySelectorAll(".translation-pair");
				const failedRow = document.querySelector('.translation-job-file[data-status="failed"]');
				const failedDoc = document.querySelector(".translation-doc-error");
				const sections = [...document.querySelectorAll(".translation-doc-section")];
				const contract = sections.find(
					(el) => (el.querySelector(".translation-doc-name")?.textContent ?? "").trim() === "合同说明.md",
				);
				const docx = sections.find(
					(el) => (el.querySelector(".translation-doc-name")?.textContent ?? "").trim() === "附件文档.docx",
				);
				return pairs.length === 5 &&
					failedRow !== null &&
					failedDoc !== null &&
					(failedDoc.textContent ?? "").includes("不是有效的 .docx") &&
					contract !== undefined &&
					docx !== undefined &&
					contract.querySelectorAll(".translation-pair").length === 3 &&
					docx.querySelectorAll(".translation-pair").length === 2
					? { pairs: pairs.length }
					: null;
			}),
		{ timeout: 15_000, desc: "三段落卡片与损坏文档失败原因出现" },
	);
	assert.ok(
		await win.evaluate(() =>
			(document.querySelector(".translation-job-head")?.textContent ?? "").includes("部分完成"),
		),
		"有失败文档时作业头应显示「部分完成」而不是绿色的已完成",
	);
	const contractInfo = await win.evaluate(() => {
		const section = [...document.querySelectorAll(".translation-doc-section")].find(
			(el) => (el.querySelector(".translation-doc-name")?.textContent ?? "").trim() === "合同说明.md",
		);
		const pairs = [...(section?.querySelectorAll(".translation-pair") ?? [])].map((el) => ({
			id: el.getAttribute("data-paragraph-id"),
			status: el.getAttribute("data-status"),
			text: el.textContent ?? "",
		}));
		const docxSection = [...document.querySelectorAll(".translation-doc-section")].find(
			(el) => (el.querySelector(".translation-doc-name")?.textContent ?? "").trim() === "附件文档.docx",
		);
		const docxPairs = [...(docxSection?.querySelectorAll(".translation-pair") ?? [])].map((el) => ({
			id: el.getAttribute("data-paragraph-id"),
			status: el.getAttribute("data-status"),
			text: el.textContent ?? "",
		}));
		return {
			index: section?.getAttribute("data-file-index") ?? "",
			pairs,
			docxPairs,
		};
	});
	const contractIndex = contractInfo.index;
	assert.ok(contractIndex !== "", "应找到合同说明.md 分组");
	const state = contractInfo.pairs;
	assert.equal(state[0].status, "done");
	assert.equal(state[1].status, "done");
	assert.equal(state[2].status, "missing");
	assert.ok(state[0].text.includes("# 标题") && state[0].text.includes("# Title"), "第 1 段应同时展示原文与译文");
	assert.ok(state[1].text.includes("甲方签订合同。") && state[1].text.includes("Party A signs the Contract."));
	assert.ok(state[2].text.includes("乙方履行义务。") && state[2].text.includes("（未翻译）"), "缺失段落应标未翻译");
	assert.deepEqual(contractInfo.docxPairs.map((item) => item.status), ["done", "done"], "docx 正文段落应全部翻译");
	assert.ok(
		contractInfo.docxPairs[0].text.includes("附件甲方条款。") && contractInfo.docxPairs[0].text.includes("# Title"),
		"docx 段落应展示原文与译文",
	);

	// 状态筛选。
	assert.equal(await clickText(".translation-paragraph-filter button", "未翻译 1"), true, "未翻译筛选不可点");
	await waitUntil(
		() =>
			win.evaluate((contractIndex) => {
				const pairs = [...document.querySelectorAll(".translation-pair")];
				return pairs.length === 1 &&
					pairs[0].getAttribute("data-file-index") === contractIndex &&
					pairs[0].getAttribute("data-paragraph-id") === "3"
					? { filtered: true }
					: null;
			}, contractIndex),
		{ timeout: 8_000, desc: "未翻译筛选只剩合同说明第 3 段" },
	);
	assert.equal(await clickText(".translation-paragraph-filter button", "已翻译 4"), true, "已翻译筛选不可点");
	await waitUntil(
		() =>
			win.evaluate(() =>
				document.querySelectorAll(".translation-pair").length === 4 ? { filtered: true } : null,
			),
		{ timeout: 8_000, desc: "已翻译筛选剩 4 段" },
	);
	assert.equal(await clickText(".translation-paragraph-filter button", "全部 5"), true, "全部筛选不可点");
	await waitUntil(
		() =>
			win.evaluate(() =>
				document.querySelectorAll(".translation-pair").length === 5 ? { filtered: true } : null,
			),
		{ timeout: 8_000, desc: "全部筛选恢复 5 段" },
	);

	await closeWhatsNewBanner();
	await waitNoToast();
	await setTheme("light");
	await h.shoot("translation-desk-step3-light");
	await setTheme("dark");
	await h.shoot("translation-desk-step3-dark");
	await setTheme("light");

	// 编辑译文保存。
	const contractPair = (id) =>
		`.translation-doc-section[data-file-index="${contractIndex}"] .translation-pair[data-paragraph-id="${id}"]`;
	assert.equal(await clickSelector(`${contractPair(3)} .translation-edit-paragraph`), true);
	await waitUntil(
		() => win.evaluate((selector) => document.querySelector(selector) !== null, `${contractPair(3)} .translation-edit-textarea`),
		{ timeout: 8_000, desc: "合同说明第 3 段进入编辑态" },
	);
	await setInput(`${contractPair(3)} .translation-edit-textarea`, "Party B performs obligations.");
	assert.equal(await clickSelector(`${contractPair(3)} .translation-save-translation`), true);
	await waitUntil(
		() =>
			win.evaluate((selector) => {
				const pair = document.querySelector(selector);
				return pair?.getAttribute("data-status") === "done" &&
					(pair.textContent ?? "").includes("Party B performs obligations.")
					? { saved: true }
					: null;
			}, contractPair(3)),
		{ timeout: 10_000, desc: "编辑译文保存后合同说明第 3 段变为已翻译" },
	);

	// 单段重译：mock 对单段提示词返回 id 1 的 "# Title"。
	const requestsBeforeRetranslate = mock.requests.length;
	assert.equal(await clickSelector(`${contractPair(3)} .translation-retranslate-btn`), true);
	await waitUntil(
		() =>
			win.evaluate((selector) => {
				const pair = document.querySelector(selector);
				const text = pair?.querySelector(".translation-pair-translation .translation-pair-text")?.textContent ?? "";
				return text === "# Title" ? { retranslated: text } : null;
			}, contractPair(3)),
		{ timeout: 15_000, desc: "单段重译后合同说明第 3 段更新" },
	);
	assert.equal(mock.requests.length, requestsBeforeRetranslate + 1, "重译本段应只发起 1 次模型请求");
	const singleBody = JSON.stringify(mock.requests.at(-1)?.body ?? {});
	assert.ok(singleBody.includes("乙方履行义务。"), "单段重译请求应只含该段原文");

	// 导出双语文档。
	assert.equal(await clickSelector(".translation-step3-footer .translation-export-btn"), true, "「导出双语文档」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const text = document.querySelector(".translation-export-result")?.textContent ?? "";
				return text.includes("（2 份文档，5 段已翻译") ? { text } : null;
			}),
		{ timeout: 15_000, desc: "导出结果显示 2 份文档 5 段已翻译（失败文档不导出）" },
	);
	const outDir = join(cwd, "双语结果");
	const mdFiles = readdirSync(outDir).filter((name) => name.endsWith(".md"));
	assert.equal(mdFiles.length, 1, `应导出一份双语 Markdown：${JSON.stringify(mdFiles)}`);
	assert.ok(mdFiles[0].startsWith(`双语-${DOC_NAME}-`), `文件名应含原主名：${mdFiles[0]}`);
	const exported = readFileSync(join(outDir, mdFiles[0]), "utf8");
	assert.ok(exported.includes(`# 双语对照 · ${DOC_NAME}.md（English）`), "应包含双语标题");
	assert.ok(exported.includes("甲方签订合同。") && exported.includes("Party A signs the Contract."), "应包含原文与译文");
	assert.ok(exported.includes("乙方履行义务。") && exported.includes("# Title"), "应包含重译后的译文");
	assert.equal(readFileSync(join(cwd, `${DOC_NAME}.md`), "utf8"), ORIGINAL_DOC, "原文档应保持不变");

	// docx：原段落保留 + 译段落插入，其它 zip 条目保留，可重新打开。
	const docxFiles = readdirSync(outDir).filter((name) => name.endsWith(".docx"));
	assert.equal(docxFiles.length, 1, `应导出一份双语 docx：${JSON.stringify(docxFiles)}`);
	assert.ok(docxFiles[0].startsWith(`双语-${DOCX_NAME}-`), `docx 文件名应含原主名：${docxFiles[0]}`);
	const outZip = await JSZip.loadAsync(readFileSync(join(outDir, docxFiles[0])));
	const outXml = await outZip.file("word/document.xml").async("string");
	assert.ok(outXml.includes("附件甲方条款。") && outXml.includes("第二段附件内容。"), "docx 原段落应保留");
	assert.ok(outXml.includes("# Title") && outXml.includes("Party A signs the Contract."), "docx 应插入译段落");
	assert.equal((outXml.match(/<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g) ?? []).length, 4, "两段原文 + 两段译文");
	assert.equal(await outZip.file("extra/keep.txt").async("string"), "其他条目原样保留");
	assert.equal(readFileSync(join(cwd, `${DOCX_NAME}.docx`)).equals(ORIGINAL_DOCX), true, "原 docx 应保持不变");

	// 再次导出：重名追加编号不覆盖已有文件。
	const firstMd = readFileSync(join(outDir, mdFiles[0]), "utf8");
	assert.equal(await clickSelector(".translation-step3-footer .translation-export-btn"), true, "再次导出不可点");
	await waitUntil(
		() => {
			const names = readdirSync(outDir);
			return names.length >= 4 ? names : null;
		},
		{ timeout: 15_000, desc: "再次导出生成重名编号文件" },
	);
	const namesAfter = readdirSync(outDir);
	const firstBase = mdFiles[0].replace(/\.md$/, "");
	const secondMd = namesAfter.find((name) => name.endsWith(".md") && name !== mdFiles[0]);
	const secondDocx = namesAfter.find((name) => name.endsWith(".docx") && name !== docxFiles[0]);
	assert.ok(secondMd !== undefined, `应生成新的 Markdown：${JSON.stringify(namesAfter)}`);
	assert.ok(secondDocx !== undefined, `应生成新的 docx：${JSON.stringify(namesAfter)}`);
	// 同一分钟内重名应追加（2）；跨分钟时文件名时间戳不同，同样不覆盖已有文件。
	if (secondMd === `${firstBase}（2）.md`) {
		assert.equal(secondDocx, `${docxFiles[0].replace(/\.docx$/, "")}（2）.docx`);
	} else {
		assert.match(secondMd, /-\d{8}-\d{4}\.md$/);
		assert.notEqual(secondDocx, docxFiles[0]);
	}
	assert.equal(readFileSync(join(outDir, mdFiles[0]), "utf8"), firstMd, "重名导出不应覆盖已有文件");

	await closeWhatsNewBanner();
	await waitNoToast();
	const before = await win.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
	const actual = await resizeWindow(860, before.height);
	try {
		if (actual.width <= 900) {
			const layout = await win.evaluate(() => ({
				overflow: document.documentElement.scrollWidth - window.innerWidth,
				columns: getComputedStyle(document.querySelector(".translation-pair-grid")).gridTemplateColumns,
			}));
			assert.ok(layout.columns.split(" ").length <= 1, `窄窗下双语段落应上下堆叠，实际 ${layout.columns}`);
			assert.ok(layout.overflow <= 1, `窄窗下第 3 步不应横向溢出，实际多出 ${layout.overflow}px`);
		} else {
			h.skip("窄窗折列（第 3 步）", `窗口被钳制到 ${actual.width}px，> 900px 断点`);
		}
	} finally {
		await resizeWindow(before.width, before.height);
	}
});

/* ── ⑤ 无模型：开始前可读错误、不发请求 ───────────────────────────── */
await h.check("⑤ 无模型：新建翻译二次确认 → 开始前可读错误、停留第 2 步且不发请求", async () => {
	assert.equal(await clickSelector(".translation-new-job-btn"), true, "「新建翻译」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => (document.querySelector(".translation-confirm-new-job") !== null ? { confirm: true } : null)),
		{ timeout: 8_000, desc: "新建翻译二次确认出现" },
	);
	assert.equal(await clickSelector(".translation-confirm-new-job"), true, "「确认新建」不可点");
	await waitTranslationPage(1);
	await waitFileNames();
	await toggleFile(`${DOC_NAME}.md`);
	assert.equal(await clickSelector(".translation-next-btn"), true, "「下一步」不可点");
	await waitTranslationPage(2);
	await win.evaluate((provider) => window.kami.removeApiKey(provider), PROVIDER);
	const beforeRequests = mock.requests.length;
	assert.equal(await clickSelector(".translation-start-btn"), true, "「开始翻译」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const text = document.querySelector(".translation-page .translation-error-box")?.textContent ?? "";
				const step = document.querySelector("[data-translation-page]")?.getAttribute("data-translation-step");
				return text.includes("模型") && step === "2" ? { text } : null;
			}),
		{ timeout: 15_000, desc: "无模型时停留第 2 步并给出可读错误" },
	);
	assert.equal(mock.requests.length, beforeRequests, "模型不可用时不应发出任何请求");
});

/* ── ⑥ 审计、会话与原文 ───────────────────────────────────────────── */
await h.check("⑥ 审计与事件不记原文 / 译文 / 术语正文 / 补充要求；不创建会话；原文档不变", async () => {
	const auditDir = auditLogDir();
	assert.ok(existsSync(auditDir), "审计目录应存在");
	const auditText = readdirSync(auditDir)
		.filter((name) => name.endsWith(".jsonl"))
		.map((name) => readFileSync(join(auditDir, name), "utf8"))
		.join("\n");
	assert.ok(auditText.includes("术语表保存："), "审计应记录术语表保存");
	assert.ok(auditText.includes("术语表删除："), "审计应记录术语表删除");
	assert.ok(auditText.includes("双语导出：双语结果"), "审计应记录双语导出");
	for (const secret of [
		"甲方签订合同",
		"Party A signs the Contract.",
		"Party A",
		"乙方履行义务",
		"附件甲方条款",
		INSTRUCTION,
		"合同说明",
	]) {
		assert.equal(auditText.includes(secret), false, `审计不应包含原文 / 译文 / 术语正文 / 补充要求：${secret}`);
	}
	const sessionKeysAfter = await listSessionKeys();
	assert.deepEqual(sessionKeysAfter, sessionKeysBefore, "翻译与导出不应创建会话或历史");
	assert.equal(readFileSync(join(cwd, `${OTHER_NAME}.txt`), "utf8"), ORIGINAL_OTHER, "未选中的文档应保持不变");
	assert.equal(readFileSync(join(cwd, `${CORRUPT_NAME}.docx`), "utf8"), ORIGINAL_CORRUPT, "损坏文档应保持不变");
});

await h.app().close();
await h.finish();
