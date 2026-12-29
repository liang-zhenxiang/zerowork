/**
 * 脱敏工作台（#799）的真实 Electron 最小链路。
 *
 * 覆盖：入口、第 1 步文档筛选 / 方案编辑器与示例 / 删除二次确认、
 * 第 2 步回顾与开始扫描、第 3 步命中卡片 / 脱敏保留切换 / 筛选 / 脱敏预览 /
 * 导出脱敏副本与重名；浅 / 深截图与窄窗；原文档不变。
 * 纯逻辑在 tests/unit/redaction-ui-core.test.mjs；完整边界见 #800 扩展。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import JSZip from "jszip";
import { auditLogDir } from "../../src/main/daemon/audit.js";
import { createHarness, waitUntil } from "./lib/harness.mjs";

const MOD = process.platform === "darwin" ? "Meta" : "Control";
const CONTRACT_NAME = "采购合同";
const OTHER_NAME = "补充说明";
const WORD_NAME = "合同附件";
const CORRUPT_NAME = "损坏";
const ORIGINAL_A = "采购合同\n联系人：alice@example.com\n电话：13800138000\n付款周期 30 日。\n";
const ORIGINAL_B = "补充说明\n本文件涉及内部代号-绝密，请勿外传。\n";
const ORIGINAL_CORRUPT = "这不是一个合法的 docx 压缩包";

const h = createHarness({ name: "redaction-desk" });
process.env.ZEROWORK_CONFIG_DIR = h.CONFIG_DIR;
await h.launch();
const win = h.window();
await h.dismissWhatsNew();

const cwd = join(h.WORKSPACE_DIR, "脱敏工作区");
mkdirSync(cwd, { recursive: true });
writeFileSync(join(cwd, `${CONTRACT_NAME}.md`), ORIGINAL_A, "utf8");
writeFileSync(join(cwd, `${OTHER_NAME}.txt`), ORIGINAL_B, "utf8");
const zip = new JSZip();
zip.file("[Content_Types].xml", '<?xml version="1.0"?><Types/>');
zip.file("extra/keep.txt", "其他条目原样保留");
zip.file(
	"word/document.xml",
	'<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>附件联系人 bob@example.com</w:t></w:r></w:p></w:body></w:document>',
);
const ORIGINAL_WORD = await zip.generateAsync({ type: "nodebuffer" });
writeFileSync(join(cwd, `${WORD_NAME}.docx`), ORIGINAL_WORD);
writeFileSync(join(cwd, `${CORRUPT_NAME}.docx`), ORIGINAL_CORRUPT, "utf8");
await win.evaluate((target) => window.kami.newTask(target), cwd);
await waitUntil(
	() => win.evaluate(async (target) => (await window.kami.snapshot()).state.cwd === target, cwd),
	{ timeout: 15_000, desc: "切换到脱敏工作区" },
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

const waitRedactionPage = (step) =>
	waitUntil(
		() =>
			win.evaluate((step) => {
				const page = document.querySelector("[data-redaction-page]");
				if (page === null) return null;
				if (step !== undefined && page.getAttribute("data-redaction-step") !== String(step)) return null;
				return { step: page.getAttribute("data-redaction-step") };
			}, step),
		{ timeout: 15_000, desc: step === undefined ? "脱敏工作台页面挂载" : `脱敏工作台第 ${step} 步` },
	);

const waitFileNames = () =>
	waitUntil(
		() =>
			win.evaluate(() => {
				const names = [...document.querySelectorAll(".redaction-file-row .redaction-file-name")].map((el) =>
					(el.textContent ?? "").trim(),
				);
				return ["采购合同.md", "补充说明.txt", "合同附件.docx"].every((name) => names.includes(name))
					? names
					: null;
			}),
		{ timeout: 15_000, desc: "第 1 步列出三份工作区文档" },
	);

const waitSamples = () =>
	waitUntil(
		() =>
			win.evaluate(() => {
				const names = [...document.querySelectorAll(".redaction-sample-card .redaction-sample-name")].map((el) =>
					(el.textContent ?? "").trim(),
				);
				return names.includes("通用隐私清理") && names.includes("合同外发脱敏") ? names : null;
			}),
		{ timeout: 15_000, desc: "第 1 步列出两个内置示例方案" },
	);

const toggleFile = async (name) => {
	const clicked = await win.evaluate((name) => {
		const row = [...document.querySelectorAll(".redaction-file-row")].find(
			(el) => (el.querySelector(".redaction-file-name")?.textContent ?? "").trim() === name,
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

let sessionKeysBefore = [];
sessionKeysBefore = await listSessionKeys();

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

/* ── ① 入口 ───────────────────────────────────────────────────────── */
await h.check("① 命令面板「打开脱敏工作台」与侧栏常驻入口", async () => {
	await win.keyboard.press(`${MOD}+k`);
	await waitUntil(() => win.evaluate(() => document.querySelector(".command-palette-input") !== null), {
		timeout: 10_000,
		desc: "命令面板出现",
	});
	await win.locator(".command-palette-input").fill("脱敏工作台");
	await waitUntil(
		() =>
			win.evaluate(() =>
				[...document.querySelectorAll('.command-palette [role="option"]')].some((el) =>
					(el.textContent ?? "").includes("打开脱敏工作台"),
				),
			),
		{ timeout: 10_000, desc: "面板里出现「打开脱敏工作台」" },
	);
	await win.keyboard.press("Enter");
	const page = await waitRedactionPage(1);
	assert.equal(page.step, "1");
	assert.equal(await win.evaluate(() => document.querySelector(".redaction-page h1")?.textContent ?? ""), "脱敏工作台");
	await win.evaluate(() => document.querySelector('.redaction-page .settings-head button[aria-label="返回"]')?.click());
	await waitUntil(() => win.evaluate(() => document.querySelector("[data-redaction-page]") === null), {
		timeout: 10_000,
		desc: "返回离开脱敏工作台",
	});
	await openNav("脱敏工作台");
	await waitRedactionPage(1);
	await waitFileNames();
	await waitSamples();
});

/* ── ② 第 1 步 ────────────────────────────────────────────────────── */
await h.check("② 第 1 步：文档筛选 / 多选；方案编辑器校验、保存、编辑与删除确认；浅深截图与窄窗", async () => {
	const nextDisabled = () =>
		win.evaluate(() => document.querySelector(".redaction-next-btn")?.disabled === true);
	assert.equal(await nextDisabled(), true, "未选文档与方案时「下一步」应禁用");
	assert.ok(
		await win.evaluate(() =>
			(document.querySelector(".redaction-footer-hint")?.textContent ?? "").includes("至少选择 1 份文档"),
		),
		"未选文档时应给出说明",
	);

	await setInput(".redaction-search-input", "补充");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const names = [...document.querySelectorAll(".redaction-file-row .redaction-file-name")].map((el) =>
					(el.textContent ?? "").trim(),
				);
				return names.length === 1 && names[0] === "补充说明.txt" ? names : null;
			}),
		{ timeout: 5_000, desc: "搜索「补充」只剩补充说明.txt" },
	);
	await setInput(".redaction-search-input", "");
	await waitFileNames();
	assert.equal(await clickText(".redaction-type-filter button", "Word"), true, "Word 筛选不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const names = [...document.querySelectorAll(".redaction-file-row .redaction-file-name")]
					.map((el) => (el.textContent ?? "").trim())
					.sort();
				return names.length === 2 && names[0] === "合同附件.docx" && names[1] === "损坏.docx" ? names : null;
			}),
		{ timeout: 5_000, desc: "Word 筛选只剩两份 docx" },
	);
	assert.equal(await clickText(".redaction-type-filter button", "文本"), true, "文本筛选不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const names = [...document.querySelectorAll(".redaction-file-row .redaction-file-name")].map((el) =>
					(el.textContent ?? "").trim(),
				);
				return names.length === 1 && names[0] === "补充说明.txt" ? names : null;
			}),
		{ timeout: 5_000, desc: "文本筛选只剩补充说明.txt" },
	);
	assert.equal(await clickText(".redaction-type-filter button", "全部"), true, "全部筛选不可点");
	await waitFileNames();

	// 新建方案：空名称校验。
	assert.equal(await clickSelector(".redaction-new-profile-btn"), true, "「新建方案」不可点");
	await waitUntil(() => win.evaluate(() => document.querySelector("[data-redaction-editor]") !== null), {
		timeout: 8_000,
		desc: "方案编辑器出现",
	});
	assert.equal(await clickSelector(".redaction-profile-save"), true, "「保存方案」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const err = document.querySelector("[data-redaction-editor] .redaction-error-box")?.textContent ?? "";
				return err.includes("方案名称") ? { err } : null;
			}),
		{ timeout: 8_000, desc: "空名称保存时给出就地错误" },
	);
	await clickText("[data-redaction-editor] .redaction-step-actions .mini-btn", "取消");
	await waitUntil(() => win.evaluate(() => document.querySelector("[data-redaction-editor]") === null), {
		timeout: 8_000,
		desc: "取消关闭方案编辑器",
	});

	// 新建一份带自定义词的方案并保存。
	assert.equal(await clickSelector(".redaction-new-profile-btn"), true, "「新建方案」不可点");
	await waitUntil(() => win.evaluate(() => document.querySelector("[data-redaction-editor]") !== null), {
		timeout: 8_000,
		desc: "新建方案编辑器出现",
	});
	await setInput("#redaction-profile-name", "外发脱敏方案");
	await setInput("#redaction-profile-description", "保存到工作区的脱敏方案");
	assert.equal(await clickSelector(".redaction-add-term"), true, "「添加自定义词」不可点");
	await waitUntil(() => win.evaluate(() => document.querySelectorAll("[data-redaction-editor] .redaction-term-row").length === 1), {
		timeout: 5_000,
		desc: "自定义词行出现",
	});
	await setInput("[data-redaction-editor] .redaction-term-row .redaction-input", "内部代号-绝密");
	assert.equal(await clickSelector(".redaction-profile-save"), true, "「保存方案」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const editorGone = document.querySelector("[data-redaction-editor]") === null;
				const card = document.querySelector('.redaction-profile-card[data-profile-id="外发脱敏方案"]');
				return editorGone && card !== null ? { saved: true } : null;
			}),
		{ timeout: 15_000, desc: "保存后方案卡片出现在工作区列表" },
	);
	assert.ok(
		existsSync(join(cwd, ".zerowork", "redaction-profiles", "外发脱敏方案.json")),
		"保存的方案应写入 .zerowork/redaction-profiles/",
	);

	// 编辑已保存方案。
	assert.equal(
		await clickSelector('.redaction-profile-card[data-profile-id="外发脱敏方案"] .redaction-profile-edit'),
		true,
		"「编辑」不可点",
	);
	await waitUntil(
		() =>
			win.evaluate(() => {
				const editor = document.querySelector("[data-redaction-editor]");
				return editor !== null && editor.querySelector("#redaction-profile-name")?.value === "外发脱敏方案"
					? { editing: true }
					: null;
			}),
		{ timeout: 8_000, desc: "编辑方案编辑器出现" },
	);
	await setInput("#redaction-profile-description", "编辑后的脱敏方案说明");
	assert.equal(await clickSelector(".redaction-profile-save"), true, "编辑保存不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const editorGone = document.querySelector("[data-redaction-editor]") === null;
				const desc =
					document.querySelector('.redaction-profile-card[data-profile-id="外发脱敏方案"] .redaction-profile-desc')
						?.textContent ?? "";
				return editorGone && desc.includes("编辑后的脱敏方案说明") ? { desc } : null;
			}),
		{ timeout: 15_000, desc: "编辑方案保存后卡片描述更新" },
	);

	// 新建临时方案并删除（二次确认）。
	assert.equal(await clickSelector(".redaction-new-profile-btn"), true, "「新建方案」不可点");
	await waitUntil(() => win.evaluate(() => document.querySelector("[data-redaction-editor]") !== null), {
		timeout: 8_000,
		desc: "临时方案编辑器出现",
	});
	await setInput("#redaction-profile-name", "临时方案");
	assert.equal(await clickSelector(".redaction-profile-save"), true, "临时方案「保存方案」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const editorGone = document.querySelector("[data-redaction-editor]") === null;
				const card = document.querySelector('.redaction-profile-card[data-profile-id="临时方案"]');
				return editorGone && card !== null ? { saved: "临时方案" } : null;
			}),
		{ timeout: 15_000, desc: "临时方案卡片出现" },
	);
	assert.equal(
		await clickSelector('.redaction-profile-card[data-profile-id="临时方案"] .redaction-profile-delete'),
		true,
		"临时方案「删除」不可点",
	);
	await waitUntil(
		() =>
			win.evaluate(() =>
				document.querySelector('.redaction-profile-card[data-profile-id="临时方案"] .redaction-confirm-delete') !== null
					? { confirm: true }
					: null,
			),
		{ timeout: 8_000, desc: "删除方案二次确认出现" },
	);
	assert.equal(
		await clickSelector('.redaction-profile-card[data-profile-id="临时方案"] .redaction-confirm-delete'),
		true,
		"「确认删除」不可点",
	);
	await waitUntil(
		() =>
			win.evaluate(() =>
				document.querySelector('.redaction-profile-card[data-profile-id="临时方案"]') === null
					? { removed: true }
					: null,
			),
		{ timeout: 15_000, desc: "删除后临时方案卡片消失" },
	);
	assert.equal(
		existsSync(join(cwd, ".zerowork", "redaction-profiles", "临时方案.json")),
		false,
		"临时方案文件应被删除",
	);

	// 套用示例并确认按钮可用（再切回已保存方案）。
	assert.equal(
		await clickSelector('.redaction-sample-card[data-sample-key="general_privacy"] .redaction-sample-apply'),
		true,
		"「套用示例」不可点",
	);
	await waitUntil(
		() =>
			win.evaluate(() => {
				const name = document.querySelector(".redaction-chosen-name")?.textContent ?? "";
				return name === "通用隐私清理" ? { name } : null;
			}),
		{ timeout: 8_000, desc: "套用示例后显示当前方案" },
	);
	await waitUntil(
		() =>
			win.evaluate(() => {
				const use = document.querySelector(
					'.redaction-profile-card[data-profile-id="外发脱敏方案"] .redaction-profile-use',
				);
				return use !== null && use !== undefined && use.disabled === false ? { ready: true } : null;
			}),
		{ timeout: 15_000, desc: "列表恢复可用方案按钮" },
	);
	assert.equal(
		await clickSelector('.redaction-profile-card[data-profile-id="外发脱敏方案"] .redaction-profile-use'),
		true,
		"选用已保存方案不可点",
	);
	await toggleFile(`${CONTRACT_NAME}.md`);
	await toggleFile(`${OTHER_NAME}.txt`);
	await waitUntil(
		() =>
			win.evaluate(() => {
				const count = (document.querySelector(".redaction-selection-count")?.textContent ?? "").includes(
					"已选 2 份（上限 20）",
				);
				const badge = document.querySelector(
					'.redaction-profile-card[data-profile-id="外发脱敏方案"] .redaction-profile-chosen-badge',
				);
				const next = document.querySelector(".redaction-next-btn");
				return count &&
					badge?.textContent?.includes("当前选用") &&
					next !== null &&
					next.disabled === false
					? { ready: true }
					: null;
			}),
		{ timeout: 10_000, desc: "选中文档与已保存方案后下一步可用" },
	);

	await closeWhatsNewBanner();
	await waitNoToast();
	await setTheme("light");
	await h.shoot("redaction-desk-step1-light");
	await setTheme("dark");
	await h.shoot("redaction-desk-step1-dark");
	await setTheme("light");

	const before = await win.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
	const actual = await resizeWindow(860, before.height);
	try {
		if (actual.width <= 900) {
			const layout = await win.evaluate(() => {
				const grid = document.querySelector(".redaction-step1-grid");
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
await h.check("③ 第 2 步：回顾文档与方案并开始扫描", async () => {
	assert.equal(await clickSelector(".redaction-next-btn"), true, "「下一步」不可点");
	await waitRedactionPage(2);
	await waitUntil(
		() =>
			win.evaluate(() => {
				const text = document.querySelector(".redaction-review-grid")?.textContent ?? "";
				const files = document.querySelectorAll(".redaction-review-file-row").length;
				return text.includes("邮箱 → [邮箱]") && text.includes("内部代号-绝密") && files === 2
					? { ready: true }
					: null;
			}),
		{ timeout: 10_000, desc: "第 2 步展示两份文档与方案类别 / 自定义词" },
	);
	await closeWhatsNewBanner();
	await waitNoToast();
	await h.shoot("redaction-desk-step2-light");
	assert.equal(await clickSelector(".redaction-start-btn"), true, "「开始扫描」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const page = document.querySelector("[data-redaction-page]");
				const head = document.querySelector(".redaction-job-head");
				return page?.getAttribute("data-redaction-step") === "3" && head !== null
					? { step: "3" }
					: null;
			}),
	);
	await waitUntil(
		() =>
			win.evaluate(() =>
				document.querySelector(".redaction-job-head")?.getAttribute("data-job-status") === "done"
					? { done: true }
					: null,
			),
		{ timeout: 20_000, desc: "脱敏扫描作业完成" },
	);
});

/* ── ④ 第 3 步 ────────────────────────────────────────────────────── */
await h.check("④ 第 3 步：命中卡片、脱敏 / 保留切换、筛选、预览与导出脱敏副本", async () => {
	await waitUntil(
		() =>
			win.evaluate(() => {
				const sections = document.querySelectorAll(".redaction-doc-section").length;
				const cards = document.querySelectorAll(".redaction-hit-card").length;
				const email = document.querySelector('.redaction-hit-card[data-category="email"]');
				const phone = document.querySelector('.redaction-hit-card[data-category="phone"]');
				const custom = document.querySelector('.redaction-hit-card[data-category="custom"]');
				return sections === 2 && cards === 3 && email && phone && custom ? { cards } : null;
			}),
		{ timeout: 20_000, desc: "命中卡片出现：3 处命中（邮箱 / 手机号 / 自定义词）" },
	);
	const emailCard = await win.evaluate(() => {
		const card = document.querySelector('.redaction-hit-card[data-category="email"]');
		if (!card) return null;
		return {
			badge: (card.querySelector(".redaction-category-badge")?.textContent ?? "").trim(),
			token: (card.querySelector(".redaction-token-chip")?.textContent ?? "").trim(),
			context: (card.querySelector(".redaction-context")?.textContent ?? "").trim(),
			mark: (card.querySelector("mark")?.textContent ?? "").trim(),
			action: card.getAttribute("data-action"),
		};
	});
	assert.ok(emailCard !== null, "应找到邮箱命中卡片");
	assert.equal(emailCard.badge, "邮箱");
	assert.equal(emailCard.token, "[邮箱]");
	assert.ok(emailCard.context.includes("联系人"), "上下文应包含前后片段");
	assert.equal(emailCard.mark, "alice@example.com", "命中文字应被高亮标记");
	assert.equal(emailCard.action, "redact", "命中默认脱敏");

	// 保留邮箱命中：卡片状态、计数与选中按钮高亮更新。
	assert.equal(
		await clickSelector('.redaction-hit-card[data-category="email"] .redaction-keep-btn'),
		true,
		"「保留」不可点",
	);
	await waitUntil(
		() =>
			win.evaluate(() => {
				const card = document.querySelector('.redaction-hit-card[data-category="email"]');
				const counts = document.querySelector(".redaction-job-hit-counts")?.textContent ?? "";
				const keepBtn = card?.querySelector(".redaction-keep-btn");
				const redactBtn = card?.querySelector(".redaction-redact-btn");
				const pressed =
					keepBtn?.getAttribute("aria-pressed") === "true" &&
					keepBtn?.classList.contains("redaction-action-active") &&
					redactBtn?.getAttribute("aria-pressed") === "false";
				return card?.getAttribute("data-action") === "keep" &&
					counts.includes("将脱敏 2") &&
					counts.includes("已保留 1") &&
					pressed
					? { keep: true }
					: null;
			}),
		{ timeout: 10_000, desc: "保留邮箱命中后卡片、选中态与计数更新" },
	);

	// 筛选：已保留只剩邮箱；类别筛选只剩自定义词。
	assert.equal(await clickText(".redaction-action-filter button", "已保留 1"), true, "「已保留 1」筛选不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const cards = document.querySelectorAll(".redaction-hit-card");
				return cards.length === 1 && cards[0].getAttribute("data-category") === "email"
					? { filtered: true }
					: null;
			}),
		{ timeout: 8_000, desc: "已保留筛选只剩邮箱命中" },
	);
	assert.equal(await clickText(".redaction-action-filter button", "全部 3"), true, "「全部 3」筛选不可点");
	await waitUntil(
		() => win.evaluate(() => (document.querySelectorAll(".redaction-hit-card").length === 3 ? { all: true } : null)),
		{ timeout: 8_000, desc: "全部筛选恢复 3 条命中" },
	);
	assert.equal(await clickText(".redaction-category-filter button", "自定义词 1"), true, "自定义词类别筛选不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const cards = document.querySelectorAll(".redaction-hit-card");
				return cards.length === 1 && cards[0].getAttribute("data-category") === "custom"
					? { custom: true }
					: null;
			}),
		{ timeout: 8_000, desc: "自定义词类别筛选只剩一条命中" },
	);
	assert.equal(await clickText(".redaction-category-filter button", "全部类别 3"), true, "全部类别筛选不可点");
	await waitUntil(
		() => win.evaluate(() => (document.querySelectorAll(".redaction-hit-card").length === 3 ? { all: true } : null)),
		{ timeout: 8_000, desc: "全部类别恢复 3 条命中" },
	);

	// 脱敏预览反映当前决策：邮箱保留原样，手机号替换为 token。
	assert.equal(
		await win.evaluate(() => {
			const details = [...document.querySelectorAll(".redaction-preview")].find((el) =>
				(el.textContent ?? "").includes("保留") || el.querySelector(".redaction-preview-line") !== null,
			);
			if (!details) return false;
			details.open = true;
			return true;
		}),
		true,
		"找不到脱敏预览",
	);
	await waitUntil(
		() =>
			win.evaluate(() => {
				const lines = [...document.querySelectorAll(".redaction-preview-line")].map((el) => el.textContent ?? "");
				return lines.some((line) => line.includes("alice@example.com")) &&
					lines.some((line) => line.includes("[手机号]")) &&
					lines.some((line) => line.includes("[自定义词]"))
					? { preview: lines.length }
					: null;
			}),
		{ timeout: 8_000, desc: "脱敏预览显示保留原文与替换 token" },
	);

	await closeWhatsNewBanner();
	await waitNoToast();
	await setTheme("light");
	await h.shoot("redaction-desk-step3-light");
	await setTheme("dark");
	await h.shoot("redaction-desk-step3-dark");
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

	// 导出脱敏副本：保留的邮箱原样、脱敏的手机号 / 自定义词替换为 token；原文档不变。
	assert.equal(await clickSelector(".redaction-export-btn"), true, "「导出脱敏副本」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const text = document.querySelector(".redaction-export-result")?.textContent ?? "";
				return text.includes("脱敏结果/（2 份文档，2 处已脱敏，") ? { text } : null;
			}),
		{ timeout: 15_000, desc: "导出结果显示目录、文档数、脱敏数与字节" },
	);
	const outDir = join(cwd, "脱敏结果");
	await waitUntil(() => (existsSync(outDir) ? { exists: true } : null), {
		timeout: 5_000,
		desc: "导出目录 脱敏结果/ 出现",
	});
	const exportedNames = readdirSync(outDir);
	expectRedactionExportFiles(exportedNames);
	const mdFile = exportedNames.find((name) => name.endsWith(".md"));
	const txtFile = exportedNames.find((name) => name.endsWith(".txt"));
	assert.ok(mdFile && txtFile, `导出目录应包含 .md 与 .txt：${JSON.stringify(exportedNames)}`);
	const mdOutput = readFileSync(join(outDir, mdFile), "utf8");
	assert.ok(mdOutput.includes("alice@example.com"), "选择保留的邮箱应原样留在脱敏副本中");
	assert.ok(mdOutput.includes("[手机号]"), "手机号应替换为 [手机号]");
	assert.equal(mdOutput.includes("13800138000"), false, "已脱敏的手机号不应出现在副本中");
	const txtOutput = readFileSync(join(outDir, txtFile), "utf8");
	assert.ok(txtOutput.includes("[自定义词]"), "自定义词应替换为 [自定义词]");
	assert.equal(txtOutput.includes("内部代号-绝密"), false, "已脱敏的自定义词不应出现在副本中");
	const firstMdName = mdFile;

	// 再次导出：重名追加（2），第一份不变。
	assert.equal(await clickSelector(".redaction-export-btn"), true, "第二次「导出脱敏副本」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const text = document.querySelector(".redaction-export-result")?.textContent ?? "";
				return text.includes("（2）") ? { text } : null;
			}),
		{ timeout: 15_000, desc: "重名导出自动追加编号" },
	);
	const secondNames = readdirSync(outDir);
	assert.equal(secondNames.length, 4, `重名导出不应覆盖已有文件：${JSON.stringify(secondNames)}`);
	assert.equal(readFileSync(join(outDir, firstMdName), "utf8"), mdOutput, "第一份副本内容不应被改写");

	assert.equal(readFileSync(join(cwd, `${CONTRACT_NAME}.md`), "utf8"), ORIGINAL_A, "原 Markdown 文档应保持不变");
	assert.equal(readFileSync(join(cwd, `${OTHER_NAME}.txt`), "utf8"), ORIGINAL_B, "原文本文件应保持不变");
});

function expectRedactionExportFiles(names) {
	assert.equal(names.length, 2, `首次应导出 2 份副本：${JSON.stringify(names)}`);
	assert.ok(names.some((name) => name.startsWith("脱敏-采购合同-") && name.endsWith(".md")));
	assert.ok(names.some((name) => name.startsWith("脱敏-补充说明-") && name.endsWith(".txt")));
}

/* ── ⑤ docx 导出、批量确认、损坏文档单份失败与越界导出 ───────────── */
await h.check("⑤ 新建脱敏：docx 命中与批量确认、损坏文档单份失败、docx 导出与越界拒绝", async () => {
	assert.equal(await clickSelector(".redaction-new-job-btn"), true, "「新建脱敏」不可点");
	await waitUntil(
		() =>
			win.evaluate(() =>
				document.querySelector(".redaction-confirm-new-job") !== null ? { confirm: true } : null,
			),
		{ timeout: 8_000, desc: "新建脱敏二次确认出现" },
	);
	assert.equal(await clickSelector(".redaction-confirm-new-job"), true, "「确认新建」不可点");
	await waitRedactionPage(1);
	await waitFileNames();
	await waitUntil(
		() =>
			win.evaluate(() => {
				const names = [...document.querySelectorAll(".redaction-file-row .redaction-file-name")].map((el) =>
					(el.textContent ?? "").trim(),
				);
				return names.includes("损坏.docx") ? names : null;
			}),
		{ timeout: 10_000, desc: "第 1 步列出损坏.docx" },
	);
	await toggleFile(`${WORD_NAME}.docx`);
	await toggleFile(`${CORRUPT_NAME}.docx`);
	await waitUntil(
		() =>
			win.evaluate(() => {
				const count = (document.querySelector(".redaction-selection-count")?.textContent ?? "").includes("已选 2 份");
				const next = document.querySelector(".redaction-next-btn");
				return count && next !== null && next.disabled === false ? { ready: true } : null;
			}),
		{ timeout: 8_000, desc: "选中合同附件与损坏文档后下一步可用" },
	);
	assert.equal(await clickSelector(".redaction-next-btn"), true, "「下一步」不可点");
	await waitRedactionPage(2);
	assert.equal(await clickSelector(".redaction-start-btn"), true, "「开始扫描」不可点");
	await waitRedactionPage(3);
	await waitUntil(
		() =>
			win.evaluate(() => {
				const status = document.querySelector(".redaction-job-head")?.getAttribute("data-job-status") ?? "";
				const failed = document.querySelector('.redaction-job-file[data-status="failed"] .redaction-job-file-error');
				const cards = document.querySelectorAll(".redaction-hit-card");
				return status === "done" && failed !== null && cards.length === 1 ? { done: true } : null;
			}),
		{ timeout: 20_000, desc: "docx 命中扫描完成，损坏文档单份失败" },
	);
	const failedText = await win.evaluate(
		() => document.querySelector('.redaction-job-file[data-status="failed"] .redaction-job-file-error')?.textContent ?? "",
	);
	assert.ok(failedText.includes("损坏.docx"), `失败原因应指明文件：${failedText}`);
	assert.ok(
		await win.evaluate(() =>
			(document.querySelector(".redaction-doc-error")?.textContent ?? "").includes("损坏.docx"),
		),
		"失败文档分组应显示错误原因",
	);
	assert.ok(
		await win.evaluate(() =>
			(document.querySelector('.redaction-hit-card[data-category="email"] mark')?.textContent ?? "").trim() === "bob@example.com",
		),
		"docx 正文应命中邮箱 bob@example.com",
	);

	// 文档内只有 1 处命中：全部脱敏已生效应禁用；点「全部保留」需二次确认。
	assert.equal(
		await win.evaluate(() => document.querySelector(".redaction-doc-redact-all")?.disabled === true),
		true,
		"全部已是待脱敏时「全部脱敏」应禁用",
	);
	assert.equal(await clickSelector(".redaction-doc-keep-all"), true, "「全部保留」不可点");
	await waitUntil(
		() =>
			win.evaluate(() =>
				document.querySelector(".redaction-confirm-bulk") !== null ? { confirm: true } : null,
			),
		{ timeout: 8_000, desc: "文档级批量二次确认出现" },
	);
	assert.equal(await clickSelector(".redaction-confirm-bulk"), true, "「确认批量」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const card = document.querySelector('.redaction-hit-card[data-category="email"]');
				return card?.getAttribute("data-action") === "keep" ? { kept: true } : null;
			}),
		{ timeout: 10_000, desc: "批量保留后命中卡片变为已保留" },
	);
	assert.equal(await clickSelector(".redaction-doc-redact-all"), true, "「全部脱敏」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => document.querySelector(".redaction-confirm-bulk") !== null ? { confirm: true } : null),
		{ timeout: 8_000, desc: "全部脱敏二次确认出现" },
	);
	assert.equal(await clickSelector(".redaction-confirm-bulk"), true, "确认全部脱敏不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const card = document.querySelector('.redaction-hit-card[data-category="email"]');
				return card?.getAttribute("data-action") === "redact" ? { redacted: true } : null;
			}),
		{ timeout: 10_000, desc: "批量脱敏后命中卡片回到将脱敏" },
	);

	// 导出 docx 脱敏副本：可被 JSZip 打开，正文邮箱替换为 token、其它条目内容保留，原文档不变。
	assert.equal(await clickSelector(".redaction-export-btn"), true, "「导出脱敏副本」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const text = document.querySelector(".redaction-export-result")?.textContent ?? "";
				return text.includes("（1 份文档，1 处已脱敏，") ? { text } : null;
			}),
		{ timeout: 15_000, desc: "docx 导出结果显示 1 份文档 1 处已脱敏" },
	);
	const outDir = join(cwd, "脱敏结果");
	const docxFiles = readdirSync(outDir).filter((name) => name.endsWith(".docx"));
	assert.equal(docxFiles.length, 1, `应导出一份 docx 副本：${JSON.stringify(docxFiles)}`);
	assert.ok(docxFiles[0].startsWith("脱敏-合同附件-"));
	const outZip = await JSZip.loadAsync(readFileSync(join(outDir, docxFiles[0])));
	const outXml = await outZip.file("word/document.xml").async("string");
	assert.ok(outXml.includes("[邮箱]"), "docx 正文应替换为 [邮箱]");
	assert.equal(outXml.includes("bob@example.com"), false, "docx 原文邮箱不应留在副本中");
	assert.equal(await outZip.file("extra/keep.txt").async("string"), "其他条目原样保留");
	assert.equal(readFileSync(join(cwd, `${WORD_NAME}.docx`)).equals(ORIGINAL_WORD), true, "原 docx 应保持不变");
	assert.equal(
		readFileSync(join(cwd, `${CORRUPT_NAME}.docx`), "utf8"),
		ORIGINAL_CORRUPT,
		"损坏文档应保持不变",
	);

	// 导出到工作区外：可读错误，不创建目录 / 不产生文件。
	const beforeCount = readdirSync(outDir).length;
	await setInput("#redaction-output-dir", "../越界目录");
	assert.equal(await clickSelector(".redaction-export-btn"), true, "越界目录导出不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const text = document.querySelector(".redaction-export-bar .redaction-error-box")?.textContent ?? "";
				return text.includes("工作区") ? { text } : null;
			}),
		{ timeout: 10_000, desc: "导出到工作区外给出可读错误" },
	);
	assert.equal(existsSync(join(cwd, "..", "越界目录")), false, "越界导出不应在工作区外创建目录");
	assert.equal(readdirSync(outDir).length, beforeCount, "失败导出不应产生新文件或半成品");
	await setInput("#redaction-output-dir", "脱敏结果");
});

/* ── ⑥ 审计、会话与原文 ───────────────────────────────────────────── */
await h.check("⑥ 审计不含真实敏感值 / 自定义词 / 正文；不创建会话；原文档不变", async () => {
	const auditDir = auditLogDir();
	assert.ok(existsSync(auditDir), "审计目录应存在");
	const auditText = readdirSync(auditDir)
		.filter((name) => name.endsWith(".jsonl"))
		.map((name) => readFileSync(join(auditDir, name), "utf8"))
		.join("\n");
	assert.ok(auditText.includes("脱敏方案保存："), "审计应记录方案保存");
	assert.ok(auditText.includes("脱敏方案删除："), "审计应记录方案删除");
	assert.ok(auditText.includes("脱敏导出：脱敏结果"), "审计应记录脱敏导出");
	for (const secret of [
		"alice@example.com",
		"13800138000",
		"内部代号-绝密",
		"bob@example.com",
		"付款周期 30 日",
		"其他条目原样保留",
	]) {
		assert.equal(auditText.includes(secret), false, `审计不应包含真实敏感值 / 自定义词 / 正文：${secret}`);
	}
	const sessionKeysAfter = await listSessionKeys();
	assert.deepEqual(sessionKeysAfter, sessionKeysBefore, "脱敏与导出不应创建会话或历史");
	assert.equal(readFileSync(join(cwd, `${CONTRACT_NAME}.md`), "utf8"), ORIGINAL_A, "原 Markdown 文档应保持不变");
	assert.equal(readFileSync(join(cwd, `${OTHER_NAME}.txt`), "utf8"), ORIGINAL_B, "原文本文件应保持不变");
	assert.equal(readFileSync(join(cwd, `${WORD_NAME}.docx`)).equals(ORIGINAL_WORD), true, "原 docx 应保持不变");
});

await h.app().close();
await h.finish();
