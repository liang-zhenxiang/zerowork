/**
 * 文件触发器端到端测试：真实 Electron + 真实 `fs.watch` + mock SSE 模型。
 *
 * 验证的是「文件落进目录 → 匹配策略 → 调度器起会话 → 模型收到文件上下文 →
 * 运行记录落盘并显示在界面上」这条完整链路，以及它的几条硬边界：
 *
 *   ① 不匹配扩展名、忽略目录、Office 锁文件、隐藏文件不触发；
 *   ② 冷却期内的变化不触发；
 *   ③ 运行中写下的多个文件只合并成一次后续运行（防自触发风暴）；
 *   ④ 停用后不触发，重新启用后恢复；
 *   ⑤ 界面表单创建任务时字段完整落盘（dir / extensions / 数值）。
 *
 * 为什么不用 `automation-run.mjs` 那套「读本机真实模型端点」：本用例需要控制
 * 模型回复的**时长**（自触发用例要在流式回复期间写文件），mock SSE 服务
 * （`./mock-model-server.mjs`）既能断言收到的提示词，又能用 `delayMs` 造出
 * 一个足够长的运行窗口 —— 不依赖本机凭据，在 CI 上也有信号。
 *
 * 时序纪律：所有等待都是 `waitUntil`；「不触发」类断言给出去抖 + 1.6s 余量，
 * 并同时核对 mock 请求数与任务 runs 长度 —— 单看一边会漏掉「请求发了但没落盘」
 * 或「记录落了但没请求模型」的半截失败。
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHarness, waitUntil } from "./lib/harness.mjs";
import { startMockModelServer } from "./mock-model-server.mjs";

const MAIN_NAME = "文件触发·主流程";
const PAUSE_NAME = "文件触发·启停";
const SELF_NAME = "文件触发·自触发";

/** 主任务的去抖：与表单里的 0.5 秒一致。 */
const DEBOUNCE_MS = 500;
/** 「不触发」断言的额外余量：去抖结束 + 让事件循环与落盘都走完。 */
const QUIET_MARGIN_MS = 1600;

const h = createHarness({ name: "automation-file-trigger" });
const WORKSPACE = h.WORKSPACE_DIR;
const INBOX = join(WORKSPACE, "inbox");
const PAUSE_INBOX = join(WORKSPACE, "inbox-pause");
const SELF_INBOX = join(WORKSPACE, "inbox-self");

// 监视目录要在保存任务前存在，否则 watcher 会标记「监视不可用」
mkdirSync(INBOX, { recursive: true });
mkdirSync(join(INBOX, "node_modules"), { recursive: true });
mkdirSync(PAUSE_INBOX, { recursive: true });
mkdirSync(SELF_INBOX, { recursive: true });

/** 快模型：普通用例用，收到请求即回。 */
const fast = await startMockModelServer({ reply: "文件触发已处理。" });
/**
 * 慢模型：自触发用例用。分片之间等 1.2 秒，整轮约 6 秒 —— 足够测试在
 * 「模型已收到请求」之后、运行结束之前写下两个匹配文件。
 */
const SLOW_REPLY = "自触发合并测试的延迟回复：运行期间写下的文件应当合并成下一次运行，而不是形成连续触发的风暴。";
const slow = await startMockModelServer({ reply: SLOW_REPLY, delayMs: 1200 });

/** 把一次模型请求的 body 拍成字符串，供提示词断言使用（中文不会被转义）。 */
function bodyText(request) {
	return JSON.stringify(request?.body ?? {});
}

/** 等一段明确的余量（用 waitUntil 而不是固定 sleep，超时也由它统一管理）。 */
async function waitForQuietWindow(ms, desc) {
	const deadline = Date.now() + ms;
	await waitUntil(() => Date.now() >= deadline, {
		timeout: ms + 5000,
		interval: 100,
		desc,
	});
}

try {
	await h.launch();
	const win = h.window();
	await h.dismissWhatsNew({ timeout: 8000 });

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

	const clickButton = async (text, scope = "document") => {
		const clicked = await win.evaluate(
			({ text, scope }) => {
				const root =
					scope === "form"
						? document.querySelector(".auto-form-card")
						: scope === "main"
							? document.querySelector("main")
							: document;
				const btn = [...(root?.querySelectorAll("button") ?? [])].find(
					(el) => (el.textContent ?? "").trim() === text,
				);
				if (!btn) return false;
				btn.click();
				return true;
			},
			{ text, scope },
		);
		if (!clicked) throw new Error(`找不到按钮：${text}（${scope}）`);
	};

	const openAutomations = async () => {
		await win.evaluate(() => {
			const nav = [...document.querySelectorAll(".sidebar .nav-item")].find((el) =>
				(el.textContent ?? "").includes("自动化"),
			);
			nav?.click();
		});
		await waitUntil(
			() =>
				win.evaluate(() =>
					[...document.querySelectorAll("main button")].some(
						(el) => (el.textContent ?? "").trim() === "新建任务",
					),
				),
			{ timeout: 8000, desc: "自动化页出现" },
		);
	};

	const openCreateForm = async () => {
		await clickButton("新建任务", "main");
		await waitUntil(() => win.evaluate(() => document.querySelector("#auto-name") !== null), {
			timeout: 8000,
			desc: "新建表单出现",
		});
	};

	const setTheme = async (theme) => {
		await win.evaluate((value) => {
			document.documentElement.setAttribute("data-theme", value);
		}, theme);
		await waitUntil(
			() => win.evaluate((value) => document.documentElement.getAttribute("data-theme") === value, theme),
			{ timeout: 5000, desc: `data-theme 切到 ${theme}` },
		);
		await win.waitForTimeout(300);
	};

	/** 读取任务当前状态（含 runs / watchState / fileTrigger）。 */
	const readTask = (name) =>
		win.evaluate(async (name) => {
			const value = await globalThis.kami.listAutomations();
			const list = Array.isArray(value) ? value : (value?.tasks ?? []);
			return list.find((task) => task.name === name) ?? null;
		}, name);

	/** 通过 daemon 的保存接口创建辅助任务（主任务的界面表单链路单独验证）。 */
	const createAuxTask = (input) =>
		win.evaluate(async (input) => {
			const k = globalThis.kami;
			const value = await k.listAutomations();
			const list = Array.isArray(value) ? value : (value?.tasks ?? []);
			for (const task of list) {
				if (task.name === input.name) await k.deleteAutomation(task.id).catch(() => {});
			}
			const task = await k.saveAutomation(input);
			return { id: task.id, status: task.status, trigger: task.trigger, fileTrigger: task.fileTrigger };
		}, input);

	/** 在自动化页里点某个任务行上的按钮（暂停 / 启用）。 */
	const clickRowButton = async (name, text) => {
		const clicked = await win.evaluate(
			({ name, text }) => {
				const row = [...document.querySelectorAll(".auto-row")].find(
					(el) => (el.querySelector(".auto-row-name")?.textContent ?? "").trim() === name,
				);
				const btn = [...(row?.querySelectorAll(".auto-row-ops button") ?? [])].find(
					(el) => (el.textContent ?? "").trim() === text,
				);
				if (!btn) return false;
				btn.click();
				return true;
			},
			{ name, text },
		);
		if (!clicked) throw new Error(`找不到任务「${name}」上的按钮「${text}」`);
	};

	await h.check("配置 mock 模型与工作区", async () => {
		const r = await win.evaluate(
			async ({ fastUrl, slowUrl, ws }) => {
				const k = globalThis.kami;
				try {
					const model = {
						id: "mock-model",
						name: "Mock Model",
						reasoning: false,
						vision: false,
						contextWindow: 128000,
						maxTokens: 4096,
					};
					await k.saveCustomProvider(
						{
							id: "e2e-fast",
							name: "E2E Fast",
							baseUrl: fastUrl,
							api: "openai-completions",
							models: [model],
						},
						"sk-e2e-dummy",
					);
					await k.saveCustomProvider(
						{
							id: "e2e-slow",
							name: "E2E Slow",
							baseUrl: slowUrl,
							api: "openai-completions",
							models: [model],
						},
						"sk-e2e-dummy",
					);
					await k.setModel("e2e-fast/mock-model");
					await k.setWorkspace(ws);
					return { ok: true };
				} catch (e) {
					return { ok: false, err: String(e?.message ?? e).slice(0, 200) };
				}
			},
			{ fastUrl: fast.baseUrl, slowUrl: slow.baseUrl, ws: WORKSPACE },
		);
		assert.ok(r.ok, `配置失败: ${r.err}`);
	});

	await h.check("界面表单创建文件触发任务：字段完整落盘", async () => {
		await openAutomations();
		await openCreateForm();
		await clickButton("文件变化时运行", "form");
		await waitUntil(() => win.evaluate(() => document.querySelector("#auto-watchdir") !== null), {
			timeout: 5000,
			desc: "文件触发字段出现",
		});
		await setInput("#auto-name", MAIN_NAME);
		await setInput("#auto-prompt", "处理收件箱里新来的文件，只回复已处理");
		await setInput("#auto-cwd", WORKSPACE);
		await setInput("#auto-watchdir", "inbox");
		await setInput("#auto-watchglob", "*.md");
		await setInput("#auto-debounce", "0.5");
		await setInput("#auto-cooldown", "1");
		await setInput("#auto-maxruns", "6");
		await clickButton("保存", "form");
		await waitUntil(() => win.evaluate(() => document.querySelector(".auto-form-card") === null), {
			timeout: 8000,
			desc: "保存后表单关闭",
		});
		const task = await readTask(MAIN_NAME);
		assert.ok(task, "保存后列表里找不到任务");
		assert.equal(task.trigger, "file", "trigger 应为 file");
		assert.equal(task.fileTrigger?.dir, "inbox", "监视目录应为 inbox");
		assert.deepEqual(task.fileTrigger?.extensions, [".md"]);
		assert.deepEqual(task.fileTrigger?.events, ["create", "modify"]);
		assert.equal(task.fileTrigger?.debounceMs, 500, "去抖应为 500ms");
		assert.equal(task.fileTrigger?.cooldownMs, 60000, "冷却应为 60s");
		assert.equal(task.fileTrigger?.maxRunsPerHour, 6);
		assert.equal(task.status, "active");
		assert.equal(task.watchState, undefined, `监视不应不可用：${task.watchState?.message ?? ""}`);
	});

	await h.check("不匹配扩展名、忽略目录、锁文件与隐藏文件不触发", async () => {
		writeFileSync(join(INBOX, "b.txt"), "不匹配 *.md");
		writeFileSync(join(INBOX, "~$a.md"), "Office 锁文件");
		writeFileSync(join(INBOX, ".hidden.md"), "点开头的隐藏文件");
		writeFileSync(join(INBOX, "node_modules", "x.md"), "依赖目录里的文件");
		await waitForQuietWindow(DEBOUNCE_MS + QUIET_MARGIN_MS, "忽略与不匹配文件的事件被去抖并丢弃");
		const task = await readTask(MAIN_NAME);
		assert.equal(fast.requests.length, 0, `不匹配文件触发了模型请求：${fast.requests.length}`);
		assert.equal((task?.runs ?? []).length, 0, "不匹配文件触发了运行");
	});

	await h.check("匹配文件触发：模型收到文件上下文并落运行记录", async () => {
		writeFileSync(join(INBOX, "a.md"), "# 收件箱新文件\n");
		await waitUntil(() => fast.requests.length >= 1, {
			timeout: 30_000,
			interval: 250,
			desc: "mock 模型收到文件触发请求",
		});
		const promptText = bodyText(fast.requests[0]);
		assert.ok(promptText.includes("[文件变化触发]"), "提示词缺少 [文件变化触发] 标记");
		assert.ok(promptText.includes("inbox/a.md"), "提示词缺少触发文件路径 inbox/a.md");

		let task = null;
		await waitUntil(
			async () => {
				task = await readTask(MAIN_NAME);
				const run = task?.runs?.[0];
				return run?.success === true && run?.trigger?.type === "file" ? task : null;
			},
			{ timeout: 30_000, interval: 250, desc: "运行记录落盘（文件触发、成功）" },
		);
		const run = task.runs[0];
		assert.equal(run.trigger.type, "file");
		assert.ok(
			Array.isArray(run.trigger.files) && run.trigger.files.some((file) => file.path === "inbox/a.md"),
			`运行记录的触发文件里缺少 inbox/a.md：${JSON.stringify(run.trigger.files)}`,
		);
		assert.ok(typeof run.sessionId === "string" && run.sessionId !== "", "运行记录缺少 sessionId");

		// 界面侧：卡片显示目录/模式，展开后的运行记录标「文件变化」并列出触发文件
		await waitUntil(
			() =>
				win.evaluate((name) => {
					const row = [...document.querySelectorAll(".auto-row")].find(
						(el) => (el.querySelector(".auto-row-name")?.textContent ?? "").trim() === name,
					);
					if (!row) return null;
					const btn = row.querySelector('[aria-label="展开运行记录"]');
					if (btn !== null && btn.getAttribute("aria-expanded") !== "true") btn.click();
					return (row.textContent ?? "").includes("目录监视 · inbox · *.md") ? true : null;
				}, MAIN_NAME),
			{ timeout: 15_000, interval: 300, desc: "卡片显示目录监视信息" },
		);
		const ui = await waitUntil(
			() =>
				win.evaluate((name) => {
					const row = [...document.querySelectorAll(".auto-row")].find(
						(el) => (el.querySelector(".auto-row-name")?.textContent ?? "").trim() === name,
					);
					if (!row) return null;
					const label = row.querySelector(".auto-run-trigger-file")?.textContent?.trim() ?? "";
					const files = [...row.querySelectorAll(".auto-run-file-list li")].map(
						(el) => el.textContent ?? "",
					);
					const badge = row.querySelector(".auto-run-badge")?.textContent?.trim() ?? "";
					if (label !== "文件变化" || !files.some((text) => text.includes("inbox/a.md"))) return null;
					return { label, files, badge };
				}, MAIN_NAME),
			{ timeout: 15_000, interval: 300, desc: "运行记录显示「文件变化」与文件列表" },
		);
		assert.equal(ui.badge, "成功", `运行记录徽标应为成功，实际是 ${JSON.stringify(ui.badge)}`);

		// 先截图后断言之外，截图本身就是浅色主题下「卡片 + 运行记录」的现场
		await setTheme("light");
		await h.shoot("file-trigger-card-and-run");
	});

	await h.check("冷却期内再次写入不重复触发", async () => {
		const before = await readTask(MAIN_NAME);
		writeFileSync(join(INBOX, "c.md"), "冷却期内");
		await waitForQuietWindow(DEBOUNCE_MS + QUIET_MARGIN_MS, "冷却期内的文件事件被去抖并丢弃");
		const after = await readTask(MAIN_NAME);
		assert.equal(fast.requests.length, 1, `冷却期内触发了新的模型请求：${fast.requests.length}`);
		assert.equal(after.runs.length, before.runs.length, "冷却期内新增了运行记录");
	});

	await h.check("停用后写文件不触发，重新启用后恢复触发", async () => {
		const created = await createAuxTask({
			name: PAUSE_NAME,
			prompt: "处理启停测试目录，只回复已处理",
			cwd: WORKSPACE,
			trigger: "file",
			fileTrigger: {
				dir: "inbox-pause",
				events: ["create", "modify"],
				extensions: [".md"],
				debounceMs: DEBOUNCE_MS,
				cooldownMs: 0,
				maxRunsPerHour: 6,
			},
		});
		assert.equal(created.status, "active");

		// 启用态先跑一次，证明这条链路是通的
		writeFileSync(join(PAUSE_INBOX, "p1.md"), "启用态");
		await waitUntil(() => fast.requests.length >= 2, {
			timeout: 30_000,
			interval: 250,
			desc: "启用态文件触发请求",
		});
		await waitUntil(
			async () => {
				const task = await readTask(PAUSE_NAME);
				return task?.runs?.length >= 1 && task.runs[0]?.success === true ? task : null;
			},
			{ timeout: 30_000, interval: 250, desc: "启用态运行记录落盘" },
		);

		// 通过界面按钮暂停
		await waitUntil(
			() =>
				win.evaluate((name) => {
					const row = [...document.querySelectorAll(".auto-row")].find(
						(el) => (el.querySelector(".auto-row-name")?.textContent ?? "").trim() === name,
					);
					return row !== null && [...row.querySelectorAll(".auto-row-ops button")].some(
						(el) => (el.textContent ?? "").trim() === "暂停",
					)
						? true
						: null;
				}, PAUSE_NAME),
			{ timeout: 10_000, interval: 300, desc: "启停任务行出现在列表" },
		);
		await clickRowButton(PAUSE_NAME, "暂停");
		await waitUntil(
			async () => {
				const task = await readTask(PAUSE_NAME);
				return task?.status === "paused" ? task : null;
			},
			{ timeout: 10_000, interval: 250, desc: "任务状态变为 paused" },
		);

		const requestsWhilePaused = fast.requests.length;
		writeFileSync(join(PAUSE_INBOX, "p2.md"), "停用期间");
		await waitForQuietWindow(DEBOUNCE_MS + QUIET_MARGIN_MS, "停用期间的文件事件不触发");
		const pausedTask = await readTask(PAUSE_NAME);
		assert.equal(fast.requests.length, requestsWhilePaused, "停用期间仍触发了模型请求");
		assert.equal(pausedTask.runs.length, 1, "停用期间新增了运行记录");

		// 重新启用，写新文件应恢复触发
		await clickRowButton(PAUSE_NAME, "启用");
		await waitUntil(
			async () => {
				const task = await readTask(PAUSE_NAME);
				return task?.status === "active" ? task : null;
			},
			{ timeout: 10_000, interval: 250, desc: "任务状态恢复为 active" },
		);
		writeFileSync(join(PAUSE_INBOX, "p3.md"), "重新启用后");
		await waitUntil(() => fast.requests.length >= requestsWhilePaused + 1, {
			timeout: 30_000,
			interval: 250,
			desc: "重新启用后的文件触发请求",
		});
		await waitUntil(
			async () => {
				const task = await readTask(PAUSE_NAME);
				return task?.runs?.length >= 2 && task.runs.some((run) => run.success === true && run.trigger?.type === "file")
					? task
					: null;
			},
			{ timeout: 30_000, interval: 250, desc: "重新启用后的运行记录落盘" },
		);
		const resumed = await readTask(PAUSE_NAME);
		const resumedRun = resumed.runs.find(
			(run) =>
				run.trigger?.type === "file" &&
				(run.trigger.files ?? []).some((file) => file.path === "inbox-pause/p3.md"),
		);
		assert.ok(
			resumedRun,
			`重新启用后的运行记录缺少 inbox-pause/p3.md：${JSON.stringify(
				resumed.runs.map((run) => run.trigger),
			)}`,
		);
	});

	await h.check("自触发合并：运行中写两个文件只合并成一次后续运行", async () => {
		// 切到慢模型，给测试留出「运行进行中」的窗口
		const switched = await win.evaluate(async () => {
			try {
				await globalThis.kami.setModel("e2e-slow/mock-model");
				return { ok: true };
			} catch (e) {
				return { ok: false, err: String(e?.message ?? e).slice(0, 200) };
			}
		});
		assert.ok(switched.ok, `切换慢模型失败: ${switched.err}`);

		const created = await createAuxTask({
			name: SELF_NAME,
			prompt: "自触发合并测试：只回复已处理",
			cwd: WORKSPACE,
			trigger: "file",
			fileTrigger: {
				dir: "inbox-self",
				events: ["create", "modify"],
				extensions: [".md"],
				debounceMs: DEBOUNCE_MS,
				cooldownMs: 0,
				maxRunsPerHour: 6,
			},
		});
		assert.equal(created.status, "active");

		const base = slow.requests.length;
		writeFileSync(join(SELF_INBOX, "trigger.md"), "首次触发");
		await waitUntil(() => slow.requests.length >= base + 1, {
			timeout: 30_000,
			interval: 250,
			desc: "慢模型收到首轮请求（运行已开始）",
		});

		// 模型还在流式回复：立刻写两个匹配文件，去抖后应合并成一次待跑
		writeFileSync(join(SELF_INBOX, "self-1.md"), "运行中写入 1");
		writeFileSync(join(SELF_INBOX, "self-2.md"), "运行中写入 2");

		await waitUntil(() => slow.requests.length >= base + 2, {
			timeout: 45_000,
			interval: 500,
			desc: "首轮结束后放行一次待跑（第二只应有一次后续请求）",
		});
		await waitUntil(
			async () => {
				const task = await readTask(SELF_NAME);
				const runs = task?.runs ?? [];
				return runs.length >= 2 && runs.every((run) => run.success === true) ? task : null;
			},
			{ timeout: 45_000, interval: 500, desc: "两次运行都落盘成功" },
		);

		// 再等一个完整余量：确认没有第三轮风暴
		await waitForQuietWindow(DEBOUNCE_MS + QUIET_MARGIN_MS, "第二次运行结束后不再继续触发");
		const finalTask = await readTask(SELF_NAME);
		assert.equal(finalTask.runs.length, 2, `自触发应总计 2 次运行，实际 ${finalTask.runs.length}`);
		assert.equal(
			slow.requests.length,
			base + 2,
			`自触发应总计 2 次模型请求，实际 ${slow.requests.length - base}`,
		);

		const secondText = bodyText(slow.requests[base + 1]);
		assert.ok(secondText.includes("inbox-self/self-1.md"), "第二次运行提示词缺少 self-1.md");
		assert.ok(secondText.includes("inbox-self/self-2.md"), "第二次运行提示词缺少 self-2.md");

		const mergedRun = finalTask.runs.find(
			(run) => run.trigger?.type === "file" && (run.trigger.files ?? []).length === 2,
		);
		assert.ok(mergedRun, "应有一条运行记录含两个触发文件");
		const paths = mergedRun.trigger.files.map((file) => file.path).sort();
		assert.deepEqual(paths, ["inbox-self/self-1.md", "inbox-self/self-2.md"]);
	});

	await h.check("清理任务与监视", async () => {
		const names = [MAIN_NAME, PAUSE_NAME, SELF_NAME];
		await win.evaluate(async (names) => {
			const k = globalThis.kami;
			const value = await k.listAutomations();
			const list = Array.isArray(value) ? value : (value?.tasks ?? []);
			for (const task of list) {
				if (names.includes(task.name)) await k.deleteAutomation(task.id).catch(() => {});
			}
		}, names);
		const leftover = await win.evaluate(async (names) => {
			const value = await globalThis.kami.listAutomations();
			const list = Array.isArray(value) ? value : (value?.tasks ?? []);
			return list.filter((task) => names.includes(task.name)).length;
		}, names);
		assert.equal(leftover, 0, `还有 ${leftover} 个任务没清理掉`);
	});

	await h.check("无渲染层未捕获异常", () => assert.equal(h.pageErrors.length, 0, h.pageErrors.join("; ")));
} finally {
	await fast.close().catch(() => {});
	await slow.close().catch(() => {});
}

await h.finish();
