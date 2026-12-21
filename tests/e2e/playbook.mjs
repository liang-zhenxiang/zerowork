/**
 * 工作区剧本（Playbook）页面与入口的端到端测试（#720）。
 *
 * 覆盖「只有真实启动 Electron 才暴露的那一层」：
 *   ① 侧栏常驻「剧本」入口；无工作区时提示先选工作空间；坏文件 skipped 提示；空态引导；
 *   ② 从示例创建（不覆盖已有文件）→ 编辑表单校验错误不丢草稿 → 保存落盘；
 *   ③ 新建 quick 剧本（无输入项 + 速令徽标）；
 *   ④ 有输入项的剧本运行表单：必填校验 → 预览组装提示词 → 运行创建任务并进入对话；
 *   ⑤ 命令面板：「打开剧本」+ 动态「运行剧本 · <name>」；有输入进运行表单，无输入直接运行；
 *   ⑥ 自动化表单：内容来源切「运行剧本」、剧本下拉、输入项校验、保存落盘、
 *      任务行显示剧本名、切回手写提示词恢复必填、剧本被删后提示「已不存在」；
 *   ⑦ 速令浮窗：无可用 quick 剧本时不显示入口；有则显示「剧本」chip，
 *      选中后以内部动作 playbook 一次性运行（无工具、不产生会话）；
 *   ⑧ 浅色 / 深色截图（含窄窗口不横向溢出）；
 *   ⑨ 手动运行后的会话文件：`playbook_run` 溯源只记 id / name，首条 user 消息是
 *      插值后的完整提示词（剧本名、输入值、步骤正文）；
 *   ⑩ 绑定剧本的自动化任务：`runAutomationNow` 按剧本 + 补充说明组装提示词，
 *      运行记录带 `playbook: { id, name }` 且 success；删除被绑定的剧本后再运行，
 *      该次运行失败并写明原因，且不发出模型请求（不静默发空提示词）；
 *   ⑪ 无模型状态：移除当前 provider 的 API Key 后运行显示可读错误、不创建空会话
 *      （随后恢复 Key）。
 *
 * 纯逻辑（草稿转换 / 校验 / 过滤 / 摘要）在 tests/unit/playbook-ui-core.test.mjs 里钉死，
 * 这里只验真实 IPC / DOM / 主题 / 布局。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHarness, waitUntil } from "./lib/harness.mjs";
import { startMockModelServer } from "./mock-model-server.mjs";
import { decodePng, imageStats } from "./lib/png.mjs";

const MOD = process.platform === "darwin" ? "Meta" : "Control";
const PROVIDER = "e2e-playbook";
const MODEL = "playbook-mock";
const REPLY = "MOCK_PLAYBOOK_已整理完成。";
const QUICK_TEXT = "速令剧本测试文本：本周交付了剧本页、运行表单与三处入口。";
const QUICK_PLAYBOOK = "要点速记";
const SAMPLE_PLAYBOOK = "周报汇总";
const MANUAL_SOURCE_TEXT = "本周完成了剧本页、运行表单与三处入口的开发";
const STEPS_LINE = "按「本周完成 / 进行中 / 风险与阻塞 / 下周计划」四部分组织";
const BINDING_TASK = "剧本绑定运行任务";
const BINDING_SOURCE = "自动化剧本输入内容";
const BINDING_SUPPLEMENT = "请把周报压缩到一页内，并标注风险项。";

const h = createHarness({ name: "playbook" });
mkdirSync(h.WORKSPACE_DIR, { recursive: true });
const PLAYBOOK_DIR = join(h.WORKSPACE_DIR, ".zerowork", "playbooks");
const SESSIONS_DIR = join(h.CONFIG_DIR, "sessions");
mkdirSync(PLAYBOOK_DIR, { recursive: true });
// 一个解析失败的文件：列表必须跳过它并给出可折叠提示，其余剧本照常可用。
writeFileSync(join(PLAYBOOK_DIR, "broken.md"), "没有 frontmatter 的坏文件\n", "utf8");

const mock = await startMockModelServer({ reply: REPLY, models: [MODEL] });
await h.launch();
const win = h.window();
await h.dismissWhatsNew();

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

const clickButton = async (text, scopeSelector = "body") => {
	const clicked = await win.evaluate(
		({ text, scopeSelector }) => {
			const root = scopeSelector === "body" ? document.body : document.querySelector(scopeSelector);
			const btn = [...(root?.querySelectorAll("button") ?? [])].find(
				(el) => (el.textContent ?? "").trim() === text,
			);
			if (!btn) return false;
			btn.click();
			return true;
		},
		{ text, scopeSelector },
	);
	if (!clicked) throw new Error(`找不到按钮：${text}（${scopeSelector}）`);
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

const waitPlaybookPage = () =>
	waitUntil(
		() => win.evaluate(() => document.querySelector(".playbook-page") !== null),
		{ timeout: 15_000, desc: "剧本页挂载（.playbook-page）" },
	);

const clickCardButton = async (name, text) => {
	const clicked = await win.evaluate(
		({ name, text }) => {
			const card = [...document.querySelectorAll(".playbook-card")].find(
				(el) => (el.querySelector(".playbook-card-name")?.textContent ?? "").trim() === name,
			);
			const btn = [...(card?.querySelectorAll("button") ?? [])].find(
				(el) => (el.textContent ?? "").trim() === text,
			);
			if (!btn) return false;
			btn.click();
			return true;
		},
		{ name, text },
	);
	assert.ok(clicked, `卡片「${name}」里找不到「${text}」按钮`);
};

const clickSampleCreate = async (name) => {
	const clicked = await win.evaluate((sampleName) => {
		const item = [...document.querySelectorAll(".playbook-sample-item")].find(
			(el) => (el.querySelector(".playbook-sample-name")?.textContent ?? "").trim() === sampleName,
		);
		const btn = item?.querySelector("button");
		if (!btn) return false;
		btn.click();
		return true;
	}, name);
	assert.ok(clicked, `示例「${name}」找不到「从示例创建」`);
};

const setTheme = async (theme) => {
	await win.evaluate((value) => {
		document.documentElement.setAttribute("data-theme", value);
	}, theme);
	await waitUntil(
		() => win.evaluate((value) => document.documentElement.getAttribute("data-theme") === value, theme),
		{ timeout: 5000, desc: `data-theme 切到 ${theme}` },
	);
	// 主题切换有 --dur-fast 的颜色过渡；等过渡跑完再截图（不 await 全局动画：
	// 页面上可能有无限循环的 spinner 动画，它的 finished 永不 resolve）。
	await win.waitForTimeout(250);
};

const readPlaybookFile = (id) => readFileSync(join(PLAYBOOK_DIR, `${id}.md`), "utf8");

/** 读 sessions 目录下的全部 JSONL（坏行跳过）—— 断言会话落盘的真实现场。 */
const readSessionFiles = () =>
	(existsSync(SESSIONS_DIR) ? readdirSync(SESSIONS_DIR).filter((name) => name.endsWith(".jsonl")) : []).map((file) => {
		const records = readFileSync(join(SESSIONS_DIR, file), "utf8")
			.trim()
			.split("\n")
			.flatMap((line) => {
				try {
					return [JSON.parse(line)];
				} catch {
					return [];
				}
			});
		return { file, records };
	});

const recordText = (content) => {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => (typeof part?.text === "string" ? part.text : ""))
		.filter((text) => text !== "")
		.join("\n");
};

const firstUserMessageText = (records) => {
	const entry = records.find((record) => record?.type === "message" && record.message?.role === "user");
	return entry === undefined ? "" : recordText(entry.message.content);
};

let manualPreviewText = "";
let bindingTaskId = "";

let quickWin;
const showQuickWithClipboard = async (text) => {
	await h.app().evaluate(({ clipboard }, value) => clipboard.writeText(value), text);
	if (quickWin === undefined) {
		const created = h.app().waitForEvent("window");
		await win.evaluate(async () => {
			let result = await window.kami.quickToggle();
			if (!result?.visible) result = await window.kami.quickToggle();
			return result;
		});
		quickWin = await created;
		quickWin.on("pageerror", (error) => h.pageErrors.push(`[quick] ${error}`));
		await quickWin.waitForLoadState("domcontentloaded");
	} else {
		await win.evaluate(async () => {
			let result = await window.kami.quickToggle();
			if (!result?.visible) result = await window.kami.quickToggle();
			return result;
		});
	}
	await waitUntil(() => quickWin.evaluate(() => document.querySelector(".quick-shell") !== null), {
		timeout: 30_000,
		desc: "速令浮窗挂载（.quick-shell）",
	});
};

const hideQuick = async () => {
	await h.app().evaluate(({ BrowserWindow }) => {
		for (const item of BrowserWindow.getAllWindows()) {
			if (item.isDestroyed()) continue;
			if (item.webContents.getURL().includes("mode=quick")) item.hide();
		}
	});
	await waitUntil(
		() =>
			h.app().evaluate(({ BrowserWindow }) => {
				const target = BrowserWindow.getAllWindows().find(
					(item) => !item.isDestroyed() && item.webContents.getURL().includes("mode=quick"),
				);
				return target !== undefined && !target.isVisible();
			}),
		{ timeout: 10_000, desc: "速令浮窗隐藏" },
	);
};

const waitNoToasts = () =>
	waitUntil(() => win.evaluate(() => document.querySelectorAll(".toast").length === 0), {
		timeout: 6000,
		desc: "页面 toast 消失后截图",
	});

const shootQuick = async (label) => {
	const file = join(h.SHOT_DIR, `${label}.png`);
	await quickWin.screenshot({ path: file });
	const stats = imageStats(decodePng(readFileSync(file)));
	assert.ok(stats.stdDev >= 3, `${label} 截图几乎纯色（stdDev=${stats.stdDev}）`);
	assert.ok(stats.distinctColors >= 12, `${label} 截图颜色过少（${stats.distinctColors}）`);
	return file;
};

/* ── 0. 配置 mock 模型 ───────────────────────────────────────────── */
await h.check("准备：注册 mock 模型", async () => {
	const result = await win.evaluate(
		async ({ baseUrl, provider, model }) => {
			try {
				await globalThis.kami.saveCustomProvider(
					{
						id: provider,
						name: "E2E Playbook",
						baseUrl,
						api: "openai-completions",
						models: [
							{
								id: model,
								name: "Mock Playbook",
								reasoning: false,
								vision: false,
								contextWindow: 128000,
								maxTokens: 4096,
							},
						],
					},
					"sk-e2e-dummy",
				);
				await globalThis.kami.setApiKey(provider, "sk-e2e-dummy");
				await globalThis.kami.setModel(`${provider}/${model}`);
				return { ok: true };
			} catch (error) {
				return { ok: false, error: String(error?.message ?? error).slice(0, 300) };
			}
		},
		{ baseUrl: mock.baseUrl, provider: PROVIDER, model: MODEL },
	);
	assert.ok(result.ok, `配置失败：${result.error}`);
});

/* ── 1. 无工作区 → 提示先选工作空间；选回工作区后看到 skipped 与空态 ── */
await h.check("剧本页：无工作区提示 / 坏文件提示 / 空态引导", async () => {
	await win.evaluate(() => globalThis.kami.setWorkspace(""));
	await waitUntil(
		() => win.evaluate(async () => (await globalThis.kami.snapshot()).state.cwd === ""),
		{ timeout: 10_000, desc: "工作区清空" },
	);
	await openNav("剧本");
	await waitPlaybookPage();
	await waitUntil(
		() =>
			win.evaluate(() =>
				(document.querySelector(".playbook-page .state-empty-title")?.textContent ?? "").includes("工作空间"),
			),
		{ timeout: 15_000, desc: "无工作区提示出现" },
	);
	assert.equal(
		await win.evaluate(() => document.querySelector(".playbook-header-new") === null),
		true,
		"无工作区时不应显示「新建剧本」按钮",
	);

	await win.evaluate((ws) => globalThis.kami.setWorkspace(ws), h.WORKSPACE_DIR);
	await waitUntil(
		() =>
			win.evaluate(
				() =>
					document.querySelector(".playbook-empty-actions") !== null &&
					document.querySelector(".playbook-skipped") !== null,
			),
		{ timeout: 15_000, desc: "切回工作区后出现空态与 skipped 提示" },
	);
	const summaryText = await win.evaluate(() => document.querySelector(".playbook-skipped")?.innerText ?? "");
	assert.ok(summaryText.includes("有 1 个剧本文件未加载"), `应提示坏文件未加载：${summaryText.slice(0, 400)}`);
	// 默认折叠的 details 内容不进 innerText；点开确认能读到文件名与原因。
	await win.evaluate(() => document.querySelector(".playbook-skipped summary")?.click());
	await waitUntil(
		() => win.evaluate(() => (document.querySelector(".playbook-skipped")?.innerText ?? "").includes("broken.md")),
		{ timeout: 5000, desc: "展开 skipped 提示后列出文件名" },
	);
	const text = await win.evaluate(() => document.querySelector(".playbook-page")?.innerText ?? "");
	assert.ok(text.includes("从示例开始"), "空态应给出「从示例开始」");
	assert.ok(text.includes("新建剧本"), "空态应给出「新建剧本」");
	/* 空态页必须是纵向排列（:has(> .state-empty:only-child) 修复前这里会横向排成一行），
	   且没有剧本时不渲染搜索栏/根路径。 */
	const layout = await win.evaluate(() => {
		const box = (selector) => {
			const el = document.querySelector(selector);
			if (el === null) return null;
			const r = el.getBoundingClientRect();
			return { top: r.top, bottom: r.bottom, left: r.left, width: r.width };
		};
		return {
			intro: box(".playbook-page .playbook-intro"),
			skipped: box(".playbook-page .playbook-skipped"),
			empty: box(".playbook-page .state-empty"),
			hasToolbar: document.querySelector(".playbook-page .playbook-toolbar") !== null,
		};
	});
	assert.equal(layout.hasToolbar, false, "空态不应显示搜索栏与根路径");
	assert.ok(layout.intro !== null && layout.skipped !== null && layout.empty !== null, "空态布局元素缺失");
	assert.ok(
		layout.skipped.top >= layout.intro.bottom - 1,
		`说明与坏文件提示应纵向排列：intro.bottom=${layout.intro.bottom} skipped.top=${layout.skipped.top}`,
	);
	assert.ok(
		layout.empty.top >= layout.skipped.bottom - 1,
		`空态卡应在坏文件提示下方：skipped.bottom=${layout.skipped.bottom} empty.top=${layout.empty.top}`,
	);
	assert.ok(layout.empty.width >= 240, `空态卡被压窄（width=${layout.empty.width}），疑似横向错排`);
	/* 侧栏新增「剧本」后，导航最后一项「统计」必须可达：
	   860 高窗口下应直接完整可见（不切半行）；更矮的 CI 窗口下允许滚动，
	   但滚到底后必须完整落在导航视口内。 */
	const navFit = await win.evaluate(() => {
		const nav = document.querySelector(".sidebar-nav");
		const last = [...(nav?.querySelectorAll("button") ?? [])].find(
			(el) => (el.textContent ?? "").trim() === "统计",
		);
		if (nav === null || last === undefined) return null;
		const measure = () => {
			const navRect = nav.getBoundingClientRect();
			const lastRect = last.getBoundingClientRect();
			return {
				navTop: navRect.top,
				navBottom: navRect.bottom,
				lastTop: lastRect.top,
				lastBottom: lastRect.bottom,
			};
		};
		const initial = measure();
		const initialVisible = initial.lastTop >= initial.navTop - 1 && initial.lastBottom <= initial.navBottom + 1;
		nav.scrollTop = nav.scrollHeight;
		const scrolled = measure();
		const scrolledVisible = scrolled.lastTop >= scrolled.navTop - 1 && scrolled.lastBottom <= scrolled.navBottom + 1;
		nav.scrollTop = 0;
		return { initialVisible, scrolledVisible, initial, scrolled };
	});
	assert.ok(navFit !== null, "侧栏导航或「统计」入口缺失");
	assert.ok(
		navFit.initialVisible || navFit.scrolledVisible,
		`侧栏「统计」不可达：initial=${JSON.stringify(navFit.initial)} scrolled=${JSON.stringify(navFit.scrolled)}`,
	);
	await h.shoot("playbooks-empty-light");
});

/* ── 2. 从示例创建 → 编辑校验 → 保存 ─────────────────────────────── */
await h.check("从示例创建剧本并保存到工作区", async () => {
	await clickButton("示例", ".playbook-page");
	await waitUntil(
		() => win.evaluate(() => document.querySelectorAll(".playbook-sample-item").length === 3),
		{ timeout: 15_000, desc: "示例列表出现 3 项" },
	);
	await win.waitForTimeout(250);
	await h.shoot("playbook-samples-light");
	await clickSampleCreate(SAMPLE_PLAYBOOK);
	await waitUntil(
		() =>
			win.evaluate(
				() =>
					document.querySelector(".playbook-samples-card") === null &&
					document.querySelectorAll(".playbook-card").length === 1,
			),
		{ timeout: 15_000, desc: "从示例创建后画廊出现 1 张卡片" },
	);
	const card = await win.evaluate(() => {
		const el = document.querySelector(".playbook-card");
		return {
			name: (el?.querySelector(".playbook-card-name")?.textContent ?? "").trim(),
			desc: (el?.querySelector(".playbook-card-desc")?.textContent ?? "").trim(),
			meta: (el?.querySelector(".playbook-card-meta")?.textContent ?? "").trim(),
			hasQuickBadge: el?.querySelector(".playbook-badge") !== null,
		};
	});
	assert.equal(card.name, SAMPLE_PLAYBOOK);
	assert.ok(card.desc.includes("本周"), `卡片描述异常：${card.desc}`);
	assert.ok(card.meta.includes("2 个输入项"), `卡片应显示输入项数量：${card.meta}`);
	assert.equal(card.hasQuickBadge, false, "示例不是 quick 剧本，不应有速令徽标");
	assert.ok(existsSync(join(PLAYBOOK_DIR, `${SAMPLE_PLAYBOOK}.md`)), "保存后应有剧本文件");
});

await h.check("编辑表单：校验错误可诊断且不丢草稿；保存后更新卡片与文件", async () => {
	await clickCardButton(SAMPLE_PLAYBOOK, "编辑");
	await waitUntil(() => win.evaluate(() => document.querySelector("#playbook-name") !== null), {
		timeout: 10_000,
		desc: "编辑表单打开",
	});
	await waitNoToasts();
	await win.waitForTimeout(250);
	await h.shoot("playbook-editor-light");
	await setInput("#playbook-name", "");
	await clickButton("保存", ".playbook-form-card");
	await waitUntil(
		() =>
			win.evaluate(() =>
				(document.querySelector(".playbook-form-card .playbook-form-error")?.textContent ?? "").includes(
					"请填写剧本名称",
				),
			),
		{ timeout: 10_000, desc: "空名称校验错误出现" },
	);
	const preserved = await win.evaluate(() => ({
		open: document.querySelector(".playbook-form-card") !== null,
		desc: document.querySelector("#playbook-description")?.value ?? "",
		body: document.querySelector("#playbook-body")?.value ?? "",
	}));
	assert.equal(preserved.open, true, "校验失败不应关闭表单");
	assert.ok(preserved.desc.length > 0, "校验失败不应丢描述草稿");
	assert.ok(preserved.body.includes("{{source}}"), "校验失败不应丢正文草稿");

	await setInput("#playbook-name", SAMPLE_PLAYBOOK);
	await setInput("#playbook-description", "把本周工作记录整理成周报（E2E 编辑）");
	await clickButton("保存", ".playbook-form-card");
	await waitUntil(() => win.evaluate(() => document.querySelector(".playbook-form-card") === null), {
		timeout: 10_000,
		desc: "保存后编辑表单关闭",
	});
	await waitUntil(
		() =>
			win.evaluate(() =>
				(document.querySelector(".playbook-card .playbook-card-desc")?.textContent ?? "").includes("E2E 编辑"),
			),
		{ timeout: 10_000, desc: "卡片描述已刷新" },
	);
	const content = readPlaybookFile(SAMPLE_PLAYBOOK);
	assert.ok(content.includes("E2E 编辑"), `文件里应写入新描述：${content.slice(0, 200)}`);
});

/* ── 3. 无可用 quick 剧本时速令浮窗不显示入口 ─────────────────────── */
await h.check("速令浮窗：没有可用 quick 剧本时不显示「剧本」入口", async () => {
	await showQuickWithClipboard("");
	await waitUntil(() => quickWin.evaluate(() => document.querySelector(".quick-shell") !== null), {
		timeout: 30_000,
		desc: "速令浮窗挂载",
	});
	assert.equal(
		await quickWin.evaluate(() => document.querySelector(".quick-playbook-row") === null),
		true,
		"没有 quick 剧本时不应渲染剧本入口",
	);
	await hideQuick();
});

/* ── 4. 新建 quick 剧本（无输入项 + 速令徽标）────────────────────── */
await h.check("新建 quick 剧本：无输入项、卡片带速令徽标", async () => {
	await clickButton("新建剧本", ".playbook-page");
	await waitUntil(() => win.evaluate(() => document.querySelector("#playbook-name") !== null), {
		timeout: 10_000,
		desc: "新建表单打开",
	});
	await setInput("#playbook-name", QUICK_PLAYBOOK);
	await setInput("#playbook-description", "把文本整理成三条要点");
	await win.evaluate(() => document.querySelector("#playbook-quick")?.click());
	await setInput("#playbook-body", "请把用户提供的文本整理成三条要点，只输出要点。");
	await clickButton("保存", ".playbook-form-card");
	await waitUntil(
		() =>
			win.evaluate(
				() =>
					document.querySelector(".playbook-form-card") === null &&
					document.querySelectorAll(".playbook-card").length === 2,
			),
		{ timeout: 10_000, desc: "quick 剧本保存后画廊有 2 张卡片" },
	);
	const quickCard = await win.evaluate((name) => {
		const card = [...document.querySelectorAll(".playbook-card")].find(
			(el) => (el.querySelector(".playbook-card-name")?.textContent ?? "").trim() === name,
		);
		return {
			exists: card !== undefined,
			badge: (card?.querySelector(".playbook-badge")?.textContent ?? "").trim(),
			meta: (card?.querySelector(".playbook-card-meta")?.textContent ?? "").trim(),
		};
	}, QUICK_PLAYBOOK);
	assert.equal(quickCard.exists, true, "quick 剧本卡片应存在");
	assert.equal(quickCard.badge, "速令", "卡片应带速令徽标");
	assert.ok(quickCard.meta.includes("无输入项"), `quick 剧本应无输入项：${quickCard.meta}`);
});

/* ── 5. 画廊浅 / 深截图 + 窄窗口不横向溢出 ───────────────────────── */
await h.check("画廊浅 / 深截图与窄窗口无横向溢出", async () => {
	await waitNoToasts();
	await setTheme("light");
	await h.shoot("playbooks-light");
	await setTheme("dark");
	await h.shoot("playbooks-dark");
	await setTheme("light");

	await h.app().evaluate(({ BrowserWindow }) => {
		const target = BrowserWindow.getAllWindows().find(
			(item) => !item.isDestroyed() && !item.webContents.getURL().includes("mode=quick"),
		);
		if (target !== undefined) target.setSize(900, 640);
	});
	await h.waitForSettled();
	const overflow = await win.evaluate(() => {
		const body = document.querySelector(".playbook-page .settings-body");
		return {
			scrollWidth: document.documentElement.scrollWidth,
			innerWidth: window.innerWidth,
			bodyScrollWidth: document.body.scrollWidth,
			contentScrollWidth: body?.scrollWidth ?? 0,
			contentClientWidth: body?.clientWidth ?? 0,
		};
	});
	assert.ok(
		overflow.scrollWidth <= overflow.innerWidth + 1,
		`窄窗横向溢出：${JSON.stringify(overflow)}`,
	);
	assert.ok(
		overflow.contentScrollWidth <= overflow.contentClientWidth + 1,
		`剧本页内容区横向溢出：${JSON.stringify(overflow)}`,
	);
});

/* ── 6. 运行带输入项的剧本：必填校验 → 预览 → 运行进对话 ─────────── */
await h.check("运行表单：必填校验 → 预览组装提示词 → 运行创建任务并进入对话", async () => {
	await clickCardButton(SAMPLE_PLAYBOOK, "运行");
	await waitUntil(() => win.evaluate(() => document.querySelector(".playbook-run-card") !== null), {
		timeout: 10_000,
		desc: "运行表单打开",
	});
	await win.waitForTimeout(250);
	await h.shoot("playbook-run-light");

	await clickButton("运行", ".playbook-run-card");
	await waitUntil(
		() =>
			win.evaluate(() =>
				(document.querySelector(".playbook-run-error")?.textContent ?? "").includes("必填输入"),
			),
		{ timeout: 10_000, desc: "必填输入校验错误出现" },
	);

	await setInput("#playbook-run-source", MANUAL_SOURCE_TEXT);
	await clickButton("预览", ".playbook-run-card");
	await waitUntil(
		() =>
			win.evaluate(
				({ expected, stepsLine }) => {
					const preview = document.querySelector(".playbook-run-preview")?.textContent ?? "";
					return (
						preview.includes("# 剧本：周报汇总") &&
						preview.includes(expected) &&
						preview.includes("直属领导") &&
						preview.includes(stepsLine)
					);
				},
				{ expected: MANUAL_SOURCE_TEXT, stepsLine: STEPS_LINE },
			),
		{ timeout: 15_000, desc: "预览显示组装后的提示词" },
	);
	manualPreviewText = await win.evaluate(() => document.querySelector(".playbook-run-preview")?.textContent ?? "");
	await h.shoot("playbook-run-preview-light");

	const beforeRequests = mock.requests.length;
	await clickButton("运行", ".playbook-run-card");
	await waitUntil(() => win.evaluate(() => document.querySelector(".chat") !== null), {
		timeout: 15_000,
		desc: "运行后进入对话页（.chat）",
	});
	await waitUntil(() => mock.requests.length > beforeRequests, {
		timeout: 30_000,
		desc: "mock 收到剧本运行请求",
	});
	const body = JSON.stringify(mock.requests[mock.requests.length - 1]?.body ?? {});
	assert.ok(body.includes("# 剧本：周报汇总"), "请求应包含剧本提示词");
	assert.ok(body.includes(MANUAL_SOURCE_TEXT), "请求应包含填写的输入值");
	await waitUntil(
		() =>
			win.evaluate((reply) => (document.querySelector(".stream")?.textContent ?? "").includes(reply), REPLY),
		{ timeout: 30_000, desc: "对话流出现模型回复" },
	);
});

/* ── 6b. 手动运行的会话溯源与首条消息 ──────────────────────────────── */
await h.check("手动运行溯源：playbook_run 只记 id/name，首条消息为完整提示词", async () => {
	const session = await waitUntil(
		() => {
			const found = readSessionFiles().find((item) => {
				const trace = item.records.find(
					(record) =>
						record?.type === "custom" &&
						record.customType === "playbook_run" &&
						record.data?.id === SAMPLE_PLAYBOOK &&
						record.data?.name === SAMPLE_PLAYBOOK,
				);
				return trace !== undefined && firstUserMessageText(item.records).includes(`# 剧本：${SAMPLE_PLAYBOOK}`)
					? item
					: null;
			});
			return found ?? null;
		},
		{ timeout: 20_000, interval: 500, desc: "会话文件出现 playbook_run 溯源与首条 user 消息" },
	);
	const trace = session.records.find(
		(record) => record?.type === "custom" && record.customType === "playbook_run",
	);
	assert.deepEqual(
		trace.data,
		{ id: SAMPLE_PLAYBOOK, name: SAMPLE_PLAYBOOK },
		`playbook_run 只应记 id 与 name：${JSON.stringify(trace.data)}`,
	);
	assert.ok(
		!JSON.stringify(trace.data).includes(MANUAL_SOURCE_TEXT),
		"playbook_run 条目不应写入输入正文",
	);

	const firstText = firstUserMessageText(session.records);
	assert.ok(firstText.includes(`# 剧本：${SAMPLE_PLAYBOOK}`), `首条消息应含剧本名：${firstText.slice(0, 200)}`);
	assert.ok(firstText.includes(MANUAL_SOURCE_TEXT), `首条消息应含插值后的输入值：${firstText.slice(0, 400)}`);
	assert.ok(firstText.includes("直属领导"), "首条消息应含默认输入值（汇报对象）");
	assert.ok(firstText.includes(STEPS_LINE), "首条消息应含插值后的步骤正文");
	assert.ok(!firstText.includes("{{source}}") && !firstText.includes("{{audience}}"), "首条消息不应残留未展开的占位符");
	assert.ok(manualPreviewText !== "", "运行前应已捕获提示词预览");
	assert.ok(firstText.includes(manualPreviewText), "首条消息应包含预览到的完整提示词");
});

/* ── 6c. 无模型状态：可读错误且不创建空会话 ─────────────────────────── */
await h.check("无模型状态：运行剧本显示可读错误、不创建空会话", async () => {
	await openNav("剧本");
	await waitPlaybookPage();
	await waitUntil(
		() =>
			win.evaluate(
				(name) =>
					[...document.querySelectorAll(".playbook-card-name")].some(
						(el) => (el.textContent ?? "").trim() === name,
					),
				QUICK_PLAYBOOK,
			),
		{ timeout: 15_000, desc: "画廊加载出 quick 剧本卡片" },
	);
	await clickCardButton(QUICK_PLAYBOOK, "运行");
	await waitUntil(() => win.evaluate(() => document.querySelector(".playbook-run-card") !== null), {
		timeout: 10_000,
		desc: "quick 剧本运行表单打开",
	});
	const beforeSessions = await win.evaluate(() => globalThis.kami.listSessions());
	const removed = await win.evaluate(async (provider) => {
		try {
			await globalThis.kami.removeApiKey(provider);
			return true;
		} catch (error) {
			return String(error?.message ?? error);
		}
	}, PROVIDER);
	assert.equal(removed, true, `移除 API Key 失败：${removed}`);

	try {
		await clickButton("运行", ".playbook-run-card");
		const errorText = await waitUntil(
			() =>
				win.evaluate(() => {
					const text = document.querySelector(".playbook-run-card .playbook-run-error")?.textContent ?? "";
					return text.includes("模型") && text.includes("设置") ? text : null;
				}),
			{ timeout: 15_000, desc: "运行表单显示可读的模型错误（模型不可用 / 到设置检查）" },
		);
		assert.ok(
			errorText.includes("不可用") || errorText.includes("还没有选择模型"),
			`错误文案应说明模型不可用：${errorText}`,
		);
		assert.equal(
			await win.evaluate(() => document.querySelector(".playbook-run-card") !== null),
			true,
			"运行失败后应留在运行表单",
		);
		const afterSessions = await win.evaluate(() => globalThis.kami.listSessions());
		assert.equal(
			afterSessions.length,
			beforeSessions.length,
			"模型不可用时不应创建空会话（listSessions 数量应不变）",
		);
	} finally {
		await win.evaluate(
			async ({ provider, key }) => {
				await globalThis.kami.setApiKey(provider, key);
			},
			{ provider: PROVIDER, key: "sk-e2e-dummy" },
		);
	}
	await clickButton("取消", ".playbook-run-card");
	await waitUntil(() => win.evaluate(() => document.querySelector(".playbook-run-card") === null), {
		timeout: 10_000,
		desc: "运行表单关闭",
	});
});

/* ── 7. 命令面板：打开剧本 + 动态运行剧本条目 ─────────────────────── */
await h.check("命令面板：打开剧本与动态「运行剧本 · <name>」", async () => {
	await win.keyboard.press(`${MOD}+k`);
	await waitUntil(() => win.evaluate(() => document.querySelector(".command-palette-input") !== null), {
		timeout: 10_000,
		desc: "命令面板出现",
	});
	await win.locator(".command-palette-input").fill("剧本");
	const options = await waitUntil(
		() =>
			win.evaluate(
				({ sample, quick }) => {
					const texts = [...document.querySelectorAll('.command-palette [role="option"]')].map((el) =>
						(el.textContent ?? "").trim(),
					);
					return texts.some((t) => t.includes("打开剧本")) &&
						texts.some((t) => t.includes(`运行剧本 · ${sample}`)) &&
						texts.some((t) => t.includes(`运行剧本 · ${quick}`))
						? texts
						: null;
				},
				{ sample: SAMPLE_PLAYBOOK, quick: QUICK_PLAYBOOK },
			),
		{ timeout: 10_000, desc: "面板列出打开剧本与两个运行剧本条目" },
	);
	assert.ok(options.some((t) => t.includes("打开剧本")), "缺少「打开剧本」动作");

	// 有输入项：Enter 打开运行表单（不直接运行）
	await win.locator(".command-palette-input").fill(`运行剧本 · ${SAMPLE_PLAYBOOK}`);
	await waitUntil(
		() =>
			win.evaluate((title) => {
				const hit = [...document.querySelectorAll('.command-palette [role="option"]')].find((el) =>
					(el.textContent ?? "").includes(title),
				);
				return hit !== undefined;
			}, `运行剧本 · ${SAMPLE_PLAYBOOK}`),
		{ timeout: 10_000, desc: "命中带输入项的运行剧本条目" },
	);
	await win.keyboard.press("Enter");
	await waitUntil(() => win.evaluate(() => document.querySelector(".playbook-run-card") !== null), {
		timeout: 10_000,
		desc: "命令面板打开运行表单",
	});
	assert.ok(
		await win.evaluate(
			(name) => (document.querySelector("#playbook-run-title")?.textContent ?? "").includes(name),
			SAMPLE_PLAYBOOK,
		),
		"运行表单标题应含剧本名",
	);
	await clickButton("取消", ".playbook-run-card");
	await waitUntil(() => win.evaluate(() => document.querySelector(".playbook-run-card") === null), {
		timeout: 10_000,
		desc: "运行表单关闭",
	});

	// 无输入项：直接运行并进入对话
	const beforeRequests = mock.requests.length;
	await win.keyboard.press(`${MOD}+k`);
	await waitUntil(() => win.evaluate(() => document.querySelector(".command-palette-input") !== null), {
		timeout: 10_000,
		desc: "命令面板再次出现",
	});
	await win.locator(".command-palette-input").fill(`运行剧本 · ${QUICK_PLAYBOOK}`);
	await waitUntil(
		() =>
			win.evaluate((title) => {
				const hit = [...document.querySelectorAll('.command-palette [role="option"]')].find((el) =>
					(el.textContent ?? "").includes(title),
				);
				return hit !== undefined;
			}, `运行剧本 · ${QUICK_PLAYBOOK}`),
		{ timeout: 10_000, desc: "命中无输入项的运行剧本条目" },
	);
	await win.keyboard.press("Enter");
	await waitUntil(() => mock.requests.length > beforeRequests, {
		timeout: 30_000,
		desc: "无输入项剧本直接运行并发出请求",
	});
	await waitUntil(() => win.evaluate(() => document.querySelector(".chat") !== null), {
		timeout: 15_000,
		desc: "直接运行后停留在对话页",
	});
	const body = JSON.stringify(mock.requests[mock.requests.length - 1]?.body ?? {});
	assert.ok(body.includes("整理成三条要点"), "请求应包含 quick 剧本正文");
});

/* ── 8. 自动化表单：剧本绑定与任务行显示 ─────────────────────────── */
const AUTO_TASK = "剧本周报任务";
await h.check("自动化表单：内容来源切剧本、输入校验、保存落盘、任务行显示剧本名", async () => {
	await openNav("自动化");
	await waitUntil(
		() =>
			win.evaluate(() =>
				[...document.querySelectorAll("main button")].some(
					(el) => (el.textContent ?? "").trim() === "新建任务",
				),
			),
		{ timeout: 15_000, desc: "自动化页出现" },
	);
	await clickButton("新建任务", "main.settings");
	await waitUntil(() => win.evaluate(() => document.querySelector("#auto-name") !== null), {
		timeout: 10_000,
		desc: "自动化新建表单打开",
	});
	await setInput("#auto-name", AUTO_TASK);
	await clickButton("运行剧本", ".auto-form-card");
	await waitUntil(
		() =>
			win.evaluate(
				() =>
					document.querySelector(".auto-playbook-field .provider-select-trigger") !== null &&
					document.querySelector(".auto-playbook-field .provider-select-trigger")?.disabled === false,
			),
		{ timeout: 15_000, desc: "剧本下拉出现且可展开（剧本列表已加载）" },
	);
	await win.evaluate(() => document.querySelector(".auto-playbook-field .provider-select-trigger")?.click());
	await waitUntil(
		() => win.evaluate(() => document.querySelectorAll(".auto-playbook-field .provider-select-panel [role='option']").length > 0),
		{ timeout: 10_000, desc: "剧本下拉展开" },
	);
	await win.evaluate((name) => {
		const option = [...document.querySelectorAll(".auto-playbook-field .provider-select-panel [role='option']")].find(
			(el) => (el.textContent ?? "").trim() === name,
		);
		if (option === undefined) throw new Error(`下拉里找不到剧本 ${name}`);
		option.click();
	}, SAMPLE_PLAYBOOK);
	await waitUntil(
		() => win.evaluate(() => document.querySelector('input[aria-label="剧本输入：本周记录"]') !== null),
		{ timeout: 10_000, desc: "选中剧本后出现输入项" },
	);

	await clickButton("保存", ".auto-form-card");
	await waitUntil(
		() =>
			win.evaluate(() =>
				(document.querySelector(".auto-form-card .state-error-text")?.textContent ?? "").includes("必填输入"),
			),
		{ timeout: 10_000, desc: "空必填输入保存被拒" },
	);
	assert.ok(
		await win.evaluate(() => (document.querySelector("#auto-name")?.value ?? "") === "剧本周报任务"),
		"保存失败不应丢失草稿",
	);

	await setInput('input[aria-label="剧本输入：本周记录"]', "自动周报输入内容");
	await clickButton("保存", ".auto-form-card");
	await waitUntil(() => win.evaluate(() => document.querySelector(".auto-form-card") === null), {
		timeout: 10_000,
		desc: "自动化任务保存后表单关闭",
	});
	await waitUntil(
		() =>
			win.evaluate((name) => {
				const row = [...document.querySelectorAll(".auto-row")].find(
					(el) => (el.querySelector(".auto-row-name")?.textContent ?? "").trim() === name,
				);
				return (row?.querySelector(".auto-row-playbook")?.textContent ?? "").includes("剧本：周报汇总");
			}, AUTO_TASK),
		{ timeout: 15_000, desc: "任务行显示剧本名" },
	);

	const tasks = JSON.parse(readFileSync(join(h.CONFIG_DIR, "automations.json"), "utf8"));
	const saved = tasks.find((task) => task.name === AUTO_TASK);
	assert.ok(saved, "automations.json 里找不到新任务");
	assert.equal(saved.playbook?.id, SAMPLE_PLAYBOOK, "任务应绑定剧本 id");
	assert.equal(saved.playbook?.inputs?.source, "自动周报输入内容", "任务应保存剧本输入值");
	assert.equal(saved.prompt, "", "绑定剧本时 prompt 可留空");
});

await h.check("自动化编辑：切回手写提示词恢复 prompt 必填；取消不丢绑定", async () => {
	const opened = await win.evaluate((name) => {
		const row = [...document.querySelectorAll(".auto-row")].find(
			(el) => (el.querySelector(".auto-row-name")?.textContent ?? "").trim() === name,
		);
		const btn = [...(row?.querySelectorAll(".auto-row-ops button") ?? [])].find(
			(el) => (el.textContent ?? "").trim() === "编辑",
		);
		if (!btn) return false;
		btn.click();
		return true;
	}, AUTO_TASK);
	assert.ok(opened, "找不到任务的「编辑」按钮");
	await waitUntil(() => win.evaluate(() => document.querySelector(".auto-form-card") !== null), {
		timeout: 10_000,
		desc: "编辑表单打开",
	});
	const restored = await win.evaluate(() => ({
		playbookPressed: [...document.querySelectorAll(".auto-form-card button")].find(
			(el) => (el.textContent ?? "").trim() === "运行剧本",
		)?.getAttribute("aria-pressed"),
		trigger: (document.querySelector(".auto-playbook-field .provider-select-trigger")?.textContent ?? "").trim(),
		inputValue: document.querySelector('input[aria-label="剧本输入：本周记录"]')?.value ?? "",
	}));
	assert.equal(restored.playbookPressed, "true", "编辑时应回填为「运行剧本」");
	assert.ok(restored.trigger.includes(SAMPLE_PLAYBOOK), `下拉应回填剧本名：${restored.trigger}`);
	assert.equal(restored.inputValue, "自动周报输入内容", "输入项应回填已保存的值");

	await clickButton("手写提示词", ".auto-form-card");
	await clickButton("保存", ".auto-form-card");
	await waitUntil(
		() =>
			win.evaluate(() =>
				(document.querySelector(".auto-form-card .state-error-text")?.textContent ?? "").includes("请填写任务内容"),
			),
		{ timeout: 10_000, desc: "切回手写后 prompt 必填错误出现" },
	);
	await clickButton("取消", ".auto-form-card");
	await waitUntil(() => win.evaluate(() => document.querySelector(".auto-form-card") === null), {
		timeout: 10_000,
		desc: "取消后表单关闭",
	});
});

await h.check("自动化执行：绑定剧本按剧本与补充说明运行，运行记录带剧本标识", async () => {
	const created = await win.evaluate(
		async (input) => {
			const k = globalThis.kami;
			const value = await k.listAutomations();
			const list = Array.isArray(value) ? value : (value?.tasks ?? []);
			for (const task of list) {
				if (task.name === input.name) await k.deleteAutomation(task.id).catch(() => {});
			}
			const task = await k.saveAutomation(input);
			return { id: task.id, playbook: task.playbook, prompt: task.prompt };
		},
		{
			name: BINDING_TASK,
			prompt: BINDING_SUPPLEMENT,
			cwd: h.WORKSPACE_DIR,
			schedule: { type: "interval", everyMinutes: 60 },
			playbook: { id: SAMPLE_PLAYBOOK, inputs: { source: BINDING_SOURCE } },
		},
	);
	bindingTaskId = created.id;
	assert.ok(bindingTaskId, "保存绑定剧本的自动化任务应返回 id");
	assert.deepEqual(
		created.playbook,
		{ id: SAMPLE_PLAYBOOK, inputs: { source: BINDING_SOURCE, audience: "直属领导" } },
		`任务应保存校验后的剧本绑定（含默认输入值）：${JSON.stringify(created.playbook)}`,
	);
	assert.equal(created.prompt, BINDING_SUPPLEMENT, "绑定剧本时 prompt 作为补充说明保存");

	const beforeRequests = mock.requests.length;
	await win.evaluate(async (id) => {
		await globalThis.kami.runAutomationNow(id);
	}, bindingTaskId);
	const run = await waitUntil(
		() =>
			win.evaluate(
				async ({ id, name }) => {
					const value = await globalThis.kami.listAutomations();
					const list = Array.isArray(value) ? value : (value?.tasks ?? []);
					const task = list.find((item) => item.id === id || item.name === name);
					const runs = task?.runs ?? [];
					const latest = runs[runs.length - 1];
					return latest?.finishedAt !== undefined ? latest : null;
				},
				{ id: bindingTaskId, name: BINDING_TASK },
			),
		{ timeout: 120_000, interval: 1000, desc: "绑定剧本的自动化运行记录落盘" },
	);
	assert.equal(run.success, true, `绑定剧本的自动化运行失败：${run.error ?? "（无错误说明）"}`);
	assert.deepEqual(
		run.playbook,
		{ id: SAMPLE_PLAYBOOK, name: SAMPLE_PLAYBOOK },
		`运行记录应带剧本标识：${JSON.stringify(run.playbook)}`,
	);

	const request = await waitUntil(
		() => {
			const hit = mock.requests.slice(beforeRequests).find((item) =>
				JSON.stringify(item?.body ?? {}).includes(BINDING_SUPPLEMENT),
			);
			return hit ?? null;
		},
		{ timeout: 30_000, desc: "mock 收到自动化绑定剧本组装后的提示词（含补充说明）" },
	);
	const body = JSON.stringify(request.body ?? {});
	assert.ok(body.includes(`# 剧本：${SAMPLE_PLAYBOOK}`), "自动化请求应包含剧本名");
	assert.ok(body.includes(BINDING_SOURCE), "自动化请求应包含剧本输入值");
	assert.ok(body.includes("直属领导"), "自动化请求应包含默认输入值");
	assert.ok(body.includes("## 补充说明"), "自动化请求应包含补充说明段");
	assert.ok(body.includes(BINDING_SUPPLEMENT), "自动化请求应包含补充说明正文");
});

await h.check("删除剧本（二次确认）后，自动化任务行与编辑表单提示已不存在", async () => {
	await openNav("剧本");
	await waitPlaybookPage();
	await waitUntil(
		() => win.evaluate((name) => document.querySelectorAll(".playbook-card").length >= 2 && [...document.querySelectorAll(".playbook-card-name")].some((el) => (el.textContent ?? "").trim() === name), SAMPLE_PLAYBOOK),
		{ timeout: 15_000, desc: "画廊加载出剧本卡片" },
	);
	await clickCardButton(SAMPLE_PLAYBOOK, "删除");
	await waitUntil(
		() =>
			win.evaluate((name) => {
				const card = [...document.querySelectorAll(".playbook-card")].find(
					(el) => (el.querySelector(".playbook-card-name")?.textContent ?? "").trim() === name,
				);
				return (card?.querySelector(".playbook-confirm-text")?.textContent ?? "").includes(name);
			}, SAMPLE_PLAYBOOK),
		{ timeout: 10_000, desc: "卡片出现删除二次确认" },
	);
	await win.evaluate((name) => {
		const card = [...document.querySelectorAll(".playbook-card")].find(
			(el) => (el.querySelector(".playbook-card-name")?.textContent ?? "").trim() === name,
		);
		const btn = [...(card?.querySelectorAll("button") ?? [])].find(
			(el) => (el.textContent ?? "").trim() === "确认删除",
		);
		btn?.click();
	}, SAMPLE_PLAYBOOK);
	await waitUntil(
		() =>
			win.evaluate((name) => ![...document.querySelectorAll(".playbook-card-name")].some((el) => (el.textContent ?? "").trim() === name), SAMPLE_PLAYBOOK),
		{ timeout: 15_000, desc: "确认后剧本卡片消失" },
	);

	await openNav("自动化");
	await waitUntil(
		() =>
			win.evaluate((name) => {
				const row = [...document.querySelectorAll(".auto-row")].find(
					(el) => (el.querySelector(".auto-row-name")?.textContent ?? "").trim() === name,
				);
				return (row?.querySelector(".auto-row-playbook")?.textContent ?? "").includes("已不存在");
			}, AUTO_TASK),
		{ timeout: 15_000, desc: "任务行提示剧本已不存在" },
	);
	const opened = await win.evaluate((name) => {
		const row = [...document.querySelectorAll(".auto-row")].find(
			(el) => (el.querySelector(".auto-row-name")?.textContent ?? "").trim() === name,
		);
		const btn = [...(row?.querySelectorAll(".auto-row-ops button") ?? [])].find(
			(el) => (el.textContent ?? "").trim() === "编辑",
		);
		btn?.click();
		return btn !== undefined;
	}, AUTO_TASK);
	assert.ok(opened, "找不到编辑按钮");
	await waitUntil(
		() =>
			win.evaluate(() =>
				(document.querySelector(".auto-playbook-field .field-error")?.textContent ?? "").includes("已不存在"),
			),
		{ timeout: 10_000, desc: "编辑表单显示剧本已不存在" },
	);
	await clickButton("取消", ".auto-form-card");
	await waitUntil(() => win.evaluate(() => document.querySelector(".auto-form-card") === null), {
		timeout: 10_000,
		desc: "取消后表单关闭",
	});
});

await h.check("自动化执行：绑定剧本被删除后运行失败并写明原因，不静默发空提示词", async () => {
	assert.ok(bindingTaskId, "绑定剧本的任务未创建");
	const beforeState = await win.evaluate(
		async ({ id, name }) => {
			const value = await globalThis.kami.listAutomations();
			const list = Array.isArray(value) ? value : (value?.tasks ?? []);
			const task = list.find((item) => item.id === id || item.name === name);
			return { runCount: (task?.runs ?? []).length };
		},
		{ id: bindingTaskId, name: BINDING_TASK },
	);
	const beforeRequests = mock.requests.length;
	await win.evaluate(async (id) => {
		await globalThis.kami.runAutomationNow(id);
	}, bindingTaskId);
	const latest = await waitUntil(
		async () => {
			const state = await win.evaluate(
				async ({ id, name }) => {
					const value = await globalThis.kami.listAutomations();
					const list = Array.isArray(value) ? value : (value?.tasks ?? []);
					const task = list.find((item) => item.id === id || item.name === name);
					const runs = task?.runs ?? [];
					return { count: runs.length, latest: runs[runs.length - 1] ?? null };
				},
				{ id: bindingTaskId, name: BINDING_TASK },
			);
			return state.count > beforeState.runCount && state.latest?.finishedAt !== undefined
				? state.latest
				: null;
		},
		{ timeout: 30_000, interval: 500, desc: "绑定失效后的失败运行记录落盘" },
	);
	assert.equal(latest.success, false, "绑定剧本被删除后该次运行应失败");
	const errorText = String(latest.error ?? "");
	assert.ok(errorText.includes("剧本不可用"), `错误应说明剧本不可用：${errorText}`);
	assert.ok(errorText.includes("找不到"), `错误应说明找不到剧本：${errorText}`);
	assert.ok(errorText.includes(SAMPLE_PLAYBOOK), `错误应指出是哪个剧本：${errorText}`);
	assert.deepEqual(
		latest.playbook,
		{ id: SAMPLE_PLAYBOOK },
		`失败运行记录仍应标出剧本身份：${JSON.stringify(latest.playbook)}`,
	);
	assert.equal(
		mock.requests.length,
		beforeRequests,
		`绑定失效时不应发出模型请求（mock 收到 ${mock.requests.length - beforeRequests} 条新请求）`,
	);
});

/* ── 9. 速令浮窗的 quick 剧本入口与执行 ───────────────────────────── */
await h.check("速令浮窗：quick 剧本入口、选中执行、无工具一次性调用、不产生会话", async () => {
	const beforeSessions = await win.evaluate(() => globalThis.kami.listSessions());
	await showQuickWithClipboard(QUICK_TEXT);
	const chip = await waitUntil(
		() =>
			quickWin.evaluate(() => {
				const el = document.querySelector(".quick-playbook-chip");
				return el === null ? null : { text: (el.textContent ?? "").trim(), id: el.getAttribute("data-playbook") };
			}),
		{ timeout: 15_000, desc: "速令浮窗出现 quick 剧本 chip" },
	);
	assert.equal(chip.text, QUICK_PLAYBOOK, `chip 文案异常：${JSON.stringify(chip)}`);
	assert.equal(
		await quickWin.evaluate((name) =>
			[...document.querySelectorAll(".quick-playbook-chip")].some((el) => (el.textContent ?? "").trim() === name),
			SAMPLE_PLAYBOOK,
		),
		false,
		"非 quick 的剧本不应出现在入口里",
	);
	await waitUntil(
		() => quickWin.evaluate((expected) => document.querySelector(".quick-input")?.value === expected, QUICK_TEXT),
		{ timeout: 10_000, desc: "剪贴板文本预填到速令输入框" },
	);
	await quickWin.evaluate(() => document.querySelector(".quick-playbook-chip")?.click());
	await waitUntil(
		() =>
			quickWin.evaluate(() =>
				document.querySelector(".quick-playbook-chip")?.getAttribute("aria-pressed") === "true",
			),
		{ timeout: 5000, desc: "剧本 chip 选中态" },
	);

	const quickOverflow = await quickWin.evaluate(() => ({
		scrollWidth: document.documentElement.scrollWidth,
		scrollHeight: document.documentElement.scrollHeight,
		innerWidth: window.innerWidth,
		innerHeight: window.innerHeight,
	}));
	assert.ok(
		quickOverflow.scrollWidth <= quickOverflow.innerWidth + 1 &&
			quickOverflow.scrollHeight <= quickOverflow.innerHeight + 1,
		`带剧本入口的速令浮窗不应溢出：${JSON.stringify(quickOverflow)}`,
	);
	await quickWin.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
	await shootQuick("quick-playbook-light");
	await quickWin.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
	await waitUntil(
		() =>
			quickWin.evaluate(
				() => getComputedStyle(document.querySelector(".quick-shell")).backgroundColor !== "rgb(242, 246, 251)",
			),
		{ timeout: 5000, desc: "浮窗深色主题生效" },
	);
	await quickWin.waitForTimeout(250);
	await shootQuick("quick-playbook-dark");
	await quickWin.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));

	const beforeRequests = mock.requests.length;
	await quickWin.evaluate(() => document.querySelector(".quick-run-btn")?.click());
	await waitUntil(() => mock.requests.length > beforeRequests, {
		timeout: 30_000,
		desc: "mock 收到速令剧本请求",
	});
	const request = mock.requests[mock.requests.length - 1];
	const body = JSON.stringify(request?.body ?? {});
	assert.ok(body.includes("整理成三条要点"), "请求应包含剧本组装后的提示词");
	assert.ok(body.includes("待处理文本："), "请求应包含 playbook 模板的待处理文本段");
	assert.ok(body.includes(QUICK_TEXT), "请求应包含剪贴板原文");
	const tools = request?.body?.tools;
	assert.ok(
		tools === undefined || (Array.isArray(tools) && tools.length === 0),
		`速令剧本请求不应携带任何工具定义：${JSON.stringify(tools)}`,
	);
	await waitUntil(
		() =>
			quickWin.evaluate((reply) => (document.querySelector(".quick-result-text")?.textContent ?? "").includes(reply), REPLY),
		{ timeout: 30_000, desc: "速令结果区出现回复" },
	);
	const afterSessions = await win.evaluate(() => globalThis.kami.listSessions());
	assert.equal(afterSessions.length, beforeSessions.length, "一次性速令剧本运行不应产生新会话");
	await hideQuick();
});

/* 先关应用再关 mock（daemon 与 mock 的长连接才会断开）。 */
await h.app().close();
await mock.close();
await h.finish();
