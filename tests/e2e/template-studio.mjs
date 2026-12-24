/**
 * 文档模板工坊（#756）的真实 Electron 最小链路。
 *
 * 覆盖「只有真实启动 Electron 才暴露的那一层」：
 *   ① 命令面板「打开模板工坊」与侧栏常驻入口；
 *   ② 新建文本模板（占位符 → 字段设置）与画廊卡片；
 *   ③ 第 2 步手动填写、第 3 步预览与生成（文件真的写到工作区、内容逐字正确）；
 *   ④ CSV 批量：粘贴两行数据按默认模式生成两份；
 *   ⑤ 浅 / 深色截图与窄窗口折列不横向溢出；
 *   ⑥ 必填校验的字段定位（aria-invalid + 焦点）与 CSV 缺列错误；
 *   ⑦ 编辑模板保存旧版本、删除模板不影响已生成文件；
 *   ⑧ 从工作区导入 .docx 模板、字段识别、文本预览；运行时就绪则真实生成并校验
 *      zip 内容，未就绪则显示可读原因且不产出文件；
 *   ⑨ 审计记录只含模板名 / 数量，不含字段值。
 *
 * 纯逻辑（筛选 / 字段草稿 / CSV 预览 / 草稿校验 / 输出命名预览）在
 * `tests/unit/template-studio-ui-core.test.mjs` 里钉死，这里不重复。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import JSZip from "jszip";
import { auditLogDir } from "../../src/main/daemon/audit.js";
import { versionsDir } from "../../src/main/daemon/config-paths.js";
import { listVersionFiles, readVersionContent, readVersionFile } from "../../src/main/daemon/version-store.js";
import { createHarness, waitUntil } from "./lib/harness.mjs";

const MOD = process.platform === "darwin" ? "Meta" : "Control";
const TEMPLATE_NAME = "会议通知";
const BODY = "# 会议通知\n\n时间：{{time}}\n主题：{{topic}}\n";

const h = createHarness({ name: "template-studio" });
process.env.ZEROWORK_CONFIG_DIR = h.CONFIG_DIR;
await h.launch();
const win = h.window();
await h.dismissWhatsNew();

const cwd = join(h.WORKSPACE_DIR, "模板工坊工作区");
mkdirSync(cwd, { recursive: true });
await win.evaluate((target) => window.kami.newTask(target), cwd);
await waitUntil(
	() => win.evaluate(async (target) => (await window.kami.snapshot()).state.cwd === target, cwd),
	{ timeout: 15_000, desc: "切换到模板工坊工作区" },
);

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

const clickButtonText = async (selector, text) => {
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

const clickSelector = async (selector) => {
	return win.evaluate((selector) => {
		const el = document.querySelector(selector);
		if (!el || el.disabled === true) return false;
		el.click();
		return true;
	}, selector);
};

const waitPage = (step) =>
	waitUntil(
		() =>
			win.evaluate((step) => {
				const page = document.querySelector("[data-template-page]");
				if (page === null) return null;
				if (step !== undefined && page.getAttribute("data-template-step") !== String(step)) return null;
				return { step: page.getAttribute("data-template-step") };
			}, step),
		{ timeout: 15_000, desc: step === undefined ? "模板工坊页面挂载" : `模板工坊第 ${step} 步` },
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

const setTheme = async (theme) => {
	await win.evaluate((value) => document.documentElement.setAttribute("data-theme", value), theme);
	await win.waitForTimeout(250);
};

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

/* ── ① 入口 ───────────────────────────────────────────────────────── */
await h.check("① 命令面板「打开模板工坊」与侧栏常驻入口", async () => {
	await win.keyboard.press(`${MOD}+k`);
	await waitUntil(() => win.evaluate(() => document.querySelector(".command-palette-input") !== null), {
		timeout: 10_000,
		desc: "命令面板出现",
	});
	await win.locator(".command-palette-input").fill("模板工坊");
	await waitUntil(
		() =>
			win.evaluate(() =>
				[...document.querySelectorAll('.command-palette [role="option"]')].some((el) =>
					(el.textContent ?? "").includes("打开模板工坊"),
				),
			),
		{ timeout: 10_000, desc: "面板里出现「打开模板工坊」" },
	);
	await win.keyboard.press("Enter");
	const page = await waitPage(1);
	assert.equal(page.step, "1");
	assert.equal(await win.evaluate(() => document.querySelector(".template-page h1")?.textContent ?? ""), "模板工坊");
	await win.evaluate(() => document.querySelector(".template-page .settings-head button[aria-label='返回']")?.click());
	await waitUntil(() => win.evaluate(() => document.querySelector("[data-template-page]") === null), {
		timeout: 10_000,
		desc: "返回离开模板工坊",
	});
	await openNav("模板工坊");
	await waitPage(1);
});

/* ── ② 新建模板 ───────────────────────────────────────────────────── */
await h.check("② 新建文本模板：占位符识别字段并保存到画廊", async () => {
	await waitUntil(
		() =>
			win.evaluate(() =>
				(document.querySelector(".template-empty-wrap .state-empty-title")?.textContent ?? "").includes("还没有模板")
					? { empty: true }
					: null,
			),
		{ timeout: 15_000, desc: "空态提示出现" },
	);
	assert.equal(await clickSelector(".template-new-btn"), true, "「新建文本模板」不可点");
	await waitUntil(() => win.evaluate(() => document.querySelector("[data-template-editor]") !== null), {
		timeout: 8_000,
		desc: "模板编辑器出现",
	});
	await setInput("#template-editor-name", TEMPLATE_NAME);
	await setInput("#template-editor-description", "通知时间与主题");
	await setInput("#template-editor-body", BODY);
	await waitUntil(
		() =>
			win.evaluate(() => document.querySelectorAll(".template-editor-field-row").length === 2
				? { fields: 2 }
				: null),
		{ timeout: 8_000, desc: "正文占位符识别出 2 个字段" },
	);
	// 给两个字段设置可读标签（界面字段设置区）。
	await win.evaluate(() => {
		const inputs = [...document.querySelectorAll(".template-editor-label-input")];
		const labels = ["时间", "主题"];
		const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
		inputs.forEach((el, index) => {
			setter.call(el, labels[index] ?? "");
			el.dispatchEvent(new window.Event("input", { bubbles: true }));
		});
	});
	assert.equal(await clickSelector(".template-editor-save"), true, "「保存模板」不可点");
	await waitUntil(
		() =>
			win.evaluate(
				(name) =>
					document.querySelector("[data-template-editor]") === null &&
					[...document.querySelectorAll(".template-card-name")].some((el) => (el.textContent ?? "").trim() === name)
						? { saved: name }
						: null,
				TEMPLATE_NAME,
			),
		{ timeout: 15_000, desc: "模板保存后出现在画廊" },
	);
	assert.ok(
		await win.evaluate(() => document.querySelectorAll(".template-field-chip").length >= 2),
		"画廊卡片应展示字段芯片",
	);
	await closeWhatsNewBanner();
	await waitNoToast();
	await setTheme("light");
	await h.shoot("template-studio-step1-light");
	await setTheme("dark");
	await h.shoot("template-studio-step1-dark");
	await setTheme("light");
});

/* ── ③ 手动填写 → 预览 → 生成 ─────────────────────────────────────── */
await h.check("③ 手动填写：预览渲染文本并生成文件到工作区", async () => {
	assert.equal(await clickSelector(".template-card .template-use-btn"), true, "模板卡片「使用」不可点");
	await waitPage(2);
	await waitUntil(() => win.evaluate(() => document.querySelector("#template-field-time") !== null), {
		timeout: 10_000,
		desc: "第 2 步渲染出字段表单",
	});
	assert.ok(
		await win.evaluate(() => (document.querySelector(".template-field-form")?.textContent ?? "").includes("主题")),
		"字段表单应显示字段标签",
	);
	await waitUntil(
		() => win.evaluate(() => document.querySelectorAll(".template-field-form-row").length === 2 ? { ready: true } : null),
		{ timeout: 8_000, desc: "两个字段输入框出现" },
	);
	await setInput("#template-field-time", "周四 10:00");
	await setInput("#template-field-topic", "周会");
	await closeWhatsNewBanner();
	await h.shoot("template-studio-step2-light");
	assert.equal(await clickSelector(".template-next-btn"), true, "「预览并继续」不可点");
	await waitPage(3);
	await waitUntil(
		() =>
			win.evaluate(() => {
				const text = document.querySelector(".template-preview-text")?.textContent ?? "";
				return text.includes("时间：周四 10:00") && text.includes("主题：周会") ? { text } : null;
			}),
		{ timeout: 15_000, desc: "预览出现渲染后的文本" },
	);
	await waitUntil(
		() =>
			win.evaluate(() => {
				const names = [...document.querySelectorAll(".template-file-preview-row .template-file-name")].map(
					(el) => (el.textContent ?? "").trim(),
				);
				return names.length === 1 && names[0] === "会议通知.md" ? names : null;
			}),
		{ timeout: 8_000, desc: "文件名预览显示 会议通知.md" },
	);
	await closeWhatsNewBanner();
	await waitNoToast();
	await h.shoot("template-studio-step3-light");
	await setTheme("dark");
	await h.shoot("template-studio-step3-dark");
	await setTheme("light");
	assert.equal(await clickSelector(".template-generate-btn"), true, "「生成 1 份」不可点");
	await waitUntil(
		() =>
			win.evaluate(() =>
				(document.querySelector(".template-result-summary")?.textContent ?? "").includes("已生成 1 份文档")
					? { summary: true }
					: null,
			),
		{ timeout: 20_000, desc: "生成结果显示" },
	);
	const outputPath = join(cwd, "生成", "会议通知.md");
	await waitUntil(() => (existsSync(outputPath) ? { exists: true } : null), {
		timeout: 10_000,
		desc: "生成文件出现在工作区 生成/ 目录",
	});
	assert.equal(readFileSync(outputPath, "utf8"), "# 会议通知\n\n时间：周四 10:00\n主题：周会\n");
	assert.ok(
		await win.evaluate(() => (document.querySelector(".template-result-path")?.textContent ?? "") === "生成/会议通知.md"),
		"结果列表应显示相对路径",
	);
});

/* ── ④ CSV 批量 ───────────────────────────────────────────────────── */
await h.check("④ CSV 批量：粘贴两行数据生成两份并展示预览表", async () => {
	assert.equal(await clickButtonText(".template-selected-bar .mini-btn", "换模板"), true, "「换模板」不可点");
	await waitPage(1);
	await waitUntil(() => win.evaluate(() => document.querySelector(".template-card .template-use-btn") !== null), {
		timeout: 10_000,
		desc: "画廊重新出现模板卡片",
	});
	await clickSelector(".template-card .template-use-btn");
	await waitPage(2);
	await waitUntil(() => win.evaluate(() => document.querySelector("#template-field-time") !== null), {
		timeout: 10_000,
		desc: "再次进入第 2 步",
	});
	assert.equal(await clickButtonText('.template-card [aria-label="数据来源"] .seg-toggle-btn', "CSV 批量"), true, "切到 CSV 失败");
	await setInput(".template-csv-input", "time,topic\n周一 09:00,晨会\n周五 14:00,复盘会\n");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const line = document.querySelector(".template-csv-summary-line")?.textContent ?? "";
				const rows = document.querySelectorAll(".template-csv-table tbody tr").length;
				return line.includes("共 2 行") && rows === 2 ? { line } : null;
			}),
		{ timeout: 8_000, desc: "CSV 预览显示表头与 2 行" },
	);
	assert.equal(await clickSelector(".template-next-btn"), true, "CSV 预览后「预览并继续」不可点");
	await waitPage(3);
	await waitUntil(
		() =>
			win.evaluate(() =>
				document.querySelectorAll(".template-file-preview-row .template-file-name").length === 2
					? { count: 2 }
					: null,
			),
		{ timeout: 10_000, desc: "批量预览显示 2 个文件名" },
	);
	await setTheme("light");
	await closeWhatsNewBanner();
	await waitNoToast();
	assert.equal(await clickSelector(".template-generate-btn"), true, "「生成 2 份」不可点");
	await waitUntil(
		() =>
			win.evaluate(() =>
				(document.querySelector(".template-result-summary")?.textContent ?? "").includes("已生成 2 份文档")
					? { summary: true }
					: null,
			),
		{ timeout: 20_000, desc: "CSV 批量生成结果显示" },
	);
	await waitUntil(
		() =>
			existsSync(join(cwd, "生成", "会议通知-1.md")) && existsSync(join(cwd, "生成", "会议通知-2.md"))
				? { exists: true }
				: null,
		{ timeout: 10_000, desc: "批量生成文件落盘" },
	);
	assert.equal(
		readFileSync(join(cwd, "生成", "会议通知-1.md"), "utf8"),
		"# 会议通知\n\n时间：周一 09:00\n主题：晨会\n",
	);
	assert.equal(
		readFileSync(join(cwd, "生成", "会议通知-2.md"), "utf8"),
		"# 会议通知\n\n时间：周五 14:00\n主题：复盘会\n",
	);
});

/* ── ⑤ 窄窗口不横向溢出 ───────────────────────────────────────────── */
await h.check("⑤ 窄窗口折列不横向溢出", async () => {
	const before = await win.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
	const actual = await resizeWindow(860, before.height);
	try {
		if (actual.width > 900) {
			h.skip("⑤ 窄窗口折列不横向溢出", `窗口被钳制到 ${actual.width}px，> 900px 断点`);
		}
		const layout = await win.evaluate(() => {
			const grid = document.querySelector(".template-review-grid");
			const overflow = document.documentElement.scrollWidth - window.innerWidth;
			return {
				columns: grid === null ? "" : getComputedStyle(grid).gridTemplateColumns,
				overflow,
			};
		});
		assert.ok(
			layout.columns.split(" ").length <= 1,
			`窄窗下预览区应折成单列，实际 ${JSON.stringify(layout.columns)}`,
		);
		assert.ok(layout.overflow <= 1, `窄窗下不应横向溢出，实际多出 ${layout.overflow}px`);
	} finally {
		await resizeWindow(before.width, before.height);
	}
});


/* ── ⑥ 校验与错误定位 ─────────────────────────────────────────────── */
await h.check("⑥ 必填校验定位到字段、CSV 缺列错误可读且不进入下一步", async () => {
	assert.equal(await clickButtonText(".template-selected-bar .mini-btn", "换模板"), true, "「换模板」不可点");
	await waitPage(1);
	await waitUntil(() => win.evaluate(() => document.querySelector(".template-card .template-use-btn") !== null), {
		timeout: 10_000,
		desc: "画廊重新出现模板卡片",
	});
	await clickSelector(".template-card .template-use-btn");
	await waitPage(2);
	await waitUntil(() => win.evaluate(() => document.querySelector("#template-field-time") !== null), {
		timeout: 10_000,
		desc: "第 2 步字段表单出现",
	});
	assert.equal(await clickSelector(".template-next-btn"), true, "「预览并继续」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const input = document.querySelector("#template-field-time");
				const error = document.querySelector(".template-field-form-row .template-inline-error");
				return input?.getAttribute("aria-invalid") === "true" && (error?.textContent ?? "").includes("时间")
					? { focused: document.activeElement?.id ?? "" }
					: null;
			}),
		{ timeout: 8_000, desc: "必填错误定位到第一个字段并标记 aria-invalid" },
	);
	assert.equal(
		await win.evaluate(() => document.activeElement?.id ?? ""),
		"template-field-time",
		"出错字段应获得焦点",
	);
	await setInput("#template-field-time", "周四 10:00");
	await clickSelector(".template-next-btn");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const input = document.querySelector("#template-field-topic");
				const error = document.querySelector(".template-field-form-row .template-inline-error");
				return input?.getAttribute("aria-invalid") === "true" && (error?.textContent ?? "").includes("主题")
					? { topic: true }
					: null;
			}),
		{ timeout: 8_000, desc: "补齐第一个字段后错误定位到第二个字段" },
	);
	// CSV 缺列：预览与点击下一步都不进入第 3 步
	assert.equal(await clickButtonText('.template-card [aria-label="数据来源"] .seg-toggle-btn', "CSV 批量"), true, "切到 CSV 失败");
	await setInput(".template-csv-input", "topic\n周会\n");
	await waitUntil(
		() =>
			win.evaluate(() =>
				(document.querySelector(".template-csv-panel .template-inline-error")?.textContent ?? "").includes("缺少列")
					? { error: true }
					: null,
			),
		{ timeout: 8_000, desc: "CSV 缺列即时提示" },
	);
	assert.equal(await clickSelector(".template-next-btn"), true, "「预览并继续」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const page = document.querySelector("[data-template-page]");
				const error = document.querySelector(".template-error-box")?.textContent ?? "";
				return page?.getAttribute("data-template-step") === "2" && error.includes("缺少列")
					? { error }
					: null;
			}),
		{ timeout: 8_000, desc: "CSV 缺列时停留在第 2 步并给出错误" },
	);
});

/* ── ⑦ 编辑历史与删除 ─────────────────────────────────────────────── */
await h.check("⑦ 编辑模板保存旧版本；删除模板不影响已生成文件", async () => {
	assert.equal(await clickButtonText(".template-selected-bar .mini-btn", "换模板"), true, "「换模板」不可点");
	await waitPage(1);
	await waitUntil(
		() =>
			win.evaluate(() =>
				document.querySelector('.template-card[data-template-id="会议通知"] .template-edit-btn') !== null
					? { ready: true }
					: null,
			),
		{ timeout: 10_000, desc: "模板卡片出现编辑按钮" },
	);
	assert.equal(await clickSelector('.template-card[data-template-id="会议通知"] .template-edit-btn'), true, "「编辑」不可点");
	await waitUntil(() => win.evaluate(() => document.querySelector("[data-template-editor]") !== null), {
		timeout: 8_000,
		desc: "模板编辑器打开",
	});
	assert.ok(
		await win.evaluate(() => (document.querySelector("#template-editor-body")?.value ?? "").includes("{{time}}")),
		"编辑器应带入现有模板正文",
	);
	await setInput("#template-editor-description", "评审后更新描述");
	await setInput("#template-editor-body", `${BODY}地点：{{place}}\n`);
	await waitUntil(
		() => win.evaluate(() => document.querySelectorAll(".template-editor-field-row").length === 3 ? { fields: 3 } : null),
		{ timeout: 8_000, desc: "修改正文后字段变为 3 个" },
	);
	assert.equal(await clickSelector(".template-editor-save"), true, "「保存模板」不可点");
	await waitUntil(
		() =>
			win.evaluate(() =>
				document.querySelector("[data-template-editor]") === null &&
				(document.querySelector('.template-card[data-template-id="会议通知"] .template-card-desc')?.textContent ?? "")
					.includes("评审后更新描述")
					? { saved: true }
					: null,
			),
		{ timeout: 15_000, desc: "编辑保存后画廊卡片更新描述" },
	);
	const history = listVersionFiles({ dir: versionsDir() }).files.find((file) => file.name === "会议通知.md");
	assert.ok(history !== undefined, "文件历史应出现被编辑的模板");
	const meta = readVersionFile(history.key, { dir: versionsDir() });
	const oldVersion = meta.versions
		.map((version) => readVersionContent(history.key, version.id, { dir: versionsDir() }))
		.find((entry) => entry.ok === true && entry.content === BODY);
	assert.ok(oldVersion !== undefined, "文件历史里应保存编辑前的模板正文");

	const generatedBeforeDelete = [
		join(cwd, "生成", "会议通知.md"),
		join(cwd, "生成", "会议通知-1.md"),
		join(cwd, "生成", "会议通知-2.md"),
	];
	for (const path of generatedBeforeDelete) assert.ok(existsSync(path), `已生成文件应存在：${path}`);
	assert.equal(await clickSelector('.template-card[data-template-id="会议通知"] .template-delete-btn'), true, "「删除」不可点");
	await waitUntil(
		() =>
			win.evaluate(() => document.querySelector(".template-confirm-delete") !== null ? { confirm: true } : null),
		{ timeout: 8_000, desc: "删除二次确认出现" },
	);
	assert.equal(await clickSelector(".template-confirm-delete"), true, "「确认删除」不可点");
	await waitUntil(
		() =>
			win.evaluate(() =>
				document.querySelector('.template-card[data-template-id="会议通知"]') === null ? { removed: true } : null,
			),
		{ timeout: 15_000, desc: "删除后卡片消失" },
	);
	for (const path of generatedBeforeDelete) assert.ok(existsSync(path), `删除模板不应影响已生成文件：${path}`);
	assert.equal(existsSync(join(cwd, ".zerowork", "templates", "会议通知.md")), false, "模板文件应被删除");
	assert.equal(existsSync(join(cwd, ".zerowork", "templates", "会议通知.meta.json")), false, "模板元数据应被删除");
});

/* ── ⑧ docx 模板：导入、预览与生成（运行时分支） ──────────────────── */
await h.check("⑧ 从工作区导入 docx 模板、预览并生成（运行时就绪则校验内容，否则可读失败）", async () => {
	const zip = new JSZip();
	zip.file(
		"word/document.xml",
		'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>甲方：{{party}}（{{party}}）</w:t></w:r></w:p></w:body></w:document>',
	);
	zip.file("word/extra.xml", "<keep>原样保留</keep>");
	writeFileSync(join(cwd, "合同模板.docx"), await zip.generateAsync({ type: "nodebuffer" }));

	assert.equal(
		await clickButtonText(".template-toolbar-ops .mini-btn", "从工作区导入"),
		true,
		"「从工作区导入」不可点",
	);
	await waitUntil(() => win.evaluate(() => document.querySelector("[data-template-import]") !== null), {
		timeout: 8_000,
		desc: "导入面板出现",
	});
	await waitUntil(
		() =>
			win.evaluate(() =>
				[...document.querySelectorAll(".template-import-row")].some((row) =>
					(row.textContent ?? "").includes("合同模板.docx"),
				)
					? { found: true }
					: null,
			),
		{ timeout: 15_000, desc: "导入列表列出 合同模板.docx" },
	);
	assert.equal(
		await win.evaluate(() => {
			const row = [...document.querySelectorAll(".template-import-row")].find((el) =>
				(el.textContent ?? "").includes("合同模板.docx"),
			);
			const btn = row?.querySelector(".template-import-btn");
			if (!btn || btn.disabled === true) return false;
			btn.click();
			return true;
		}),
		true,
		"导入按钮不可点",
	);
	await waitUntil(
		() =>
			win.evaluate(() =>
				document.querySelector("[data-template-import]") === null &&
				document.querySelector('.template-card[data-template-id="合同模板"]') !== null
					? { card: true }
					: null,
			),
		{ timeout: 15_000, desc: "导入后画廊出现 Word 模板卡片" },
	);
	const cardInfo = await win.evaluate(() => {
		const card = document.querySelector('.template-card[data-template-id="合同模板"]');
		return {
			badge: card?.querySelector(".template-type-badge")?.textContent ?? "",
			chips: [...(card?.querySelectorAll(".template-field-chip") ?? [])].map((el) => (el.textContent ?? "").trim()),
		};
	});
	assert.equal(cardInfo.badge, "Word", "Word 模板应显示 Word 徽标");
	assert.ok(cardInfo.chips.includes("party"), `Word 模板应识别出字段 party，实际 ${JSON.stringify(cardInfo.chips)}`);

	await clickSelector('.template-card[data-template-id="合同模板"] .template-use-btn');
	await waitPage(2);
	await waitUntil(() => win.evaluate(() => document.querySelector("#template-field-party") !== null), {
		timeout: 10_000,
		desc: "docx 模板字段表单出现",
	});
	await setInput("#template-field-party", "甲公司");
	assert.equal(await clickSelector(".template-next-btn"), true, "「预览并继续」不可点");
	await waitPage(3);
	await waitUntil(
		() =>
			win.evaluate(() => {
				const note = document.querySelector(".template-review-grid .field-hint")?.textContent ?? "";
				const preview = document.querySelector(".template-preview-text")?.textContent ?? "";
				return note.includes("文本预览") && preview.includes("甲方：甲公司（甲公司）") ? { preview } : null;
			}),
		{ timeout: 15_000, desc: "docx 模板文本预览出现" },
	);

	const pythonReady = await win.evaluate(async () => {
		try {
			const snapshot = await globalThis.kami.runtimesSnapshot?.();
			const item = (snapshot?.items ?? []).find((entry) => entry.id === "python");
			return item?.status?.kind === "ready" && Boolean(item?.executable);
		} catch {
			return false;
		}
	});
	assert.equal(await clickSelector(".template-generate-btn"), true, "「生成 1 份」不可点");
	const docxOutput = join(cwd, "生成", "合同模板.docx");
	if (pythonReady) {
		await waitUntil(
			() =>
				win.evaluate(() =>
					(document.querySelector(".template-result-summary")?.textContent ?? "").includes("已生成 1 份文档")
						? { summary: true }
						: null,
				),
			{ timeout: 60_000, desc: "docx 模板生成成功" },
		);
		await waitUntil(() => (existsSync(docxOutput) ? { exists: true } : null), {
			timeout: 10_000,
			desc: "docx 输出文件落盘",
		});
		const outputZip = await JSZip.loadAsync(readFileSync(docxOutput));
		const xml = await outputZip.file("word/document.xml").async("string");
		assert.ok(xml.includes("甲方：甲公司（甲公司）"), "生成的 docx 应替换占位符");
		assert.equal(await outputZip.file("word/extra.xml").async("string"), "<keep>原样保留</keep>", "其余 zip 条目应不变");
	} else {
		await waitUntil(
			() =>
				win.evaluate(() => {
					const text = document.querySelector(".template-error-box")?.textContent ?? "";
					return text.includes("运行时") && text.includes("设置") ? { text } : null;
				}),
			{ timeout: 30_000, desc: "运行时未就绪时给出可读原因与设置指引" },
		);
		assert.equal(existsSync(docxOutput), false, "运行时未就绪时不应产出 docx 文件");
	}
});

/* ── ⑨ 审计只记元数据 ─────────────────────────────────────────────── */
await h.check("⑨ 审计只记模板名 / 份数 / 字节数，不记字段值", async () => {
	const auditDir = auditLogDir();
	const text = readdirSync(auditDir)
		.filter((name) => name.endsWith(".jsonl"))
		.map((name) => readFileSync(join(auditDir, name), "utf8"))
		.join("\n");
	assert.ok(text.includes("模板生成："), "审计应记录模板生成");
	assert.ok(text.includes("模板保存：") || text.includes("模板导入："), "审计应记录模板保存/导入");
	assert.ok(!text.includes("周四 10:00"), "审计不应包含字段值（时间）");
	assert.ok(!text.includes("周会"), "审计不应包含字段值（主题）");
	assert.ok(!text.includes("甲公司"), "审计不应包含字段值（甲方）");
});

await h.app().close();
await h.finish();
