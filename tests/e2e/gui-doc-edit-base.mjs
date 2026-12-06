/**
 * 修订模式底座（#456）的真实 Electron 用例：开启后 write 不落盘、建议可读、
 * 模型收到「不要原样重试」、工具卡与轨迹显示成待审而不是失败、关闭后状态撤下。
 *
 * 这里守的是「只有真跑起来才暴露」的接线：工具拦截在 daemon、状态推送经宿主、
 * 卡片状态在渲染层 —— 任何一处对不上，单测都是绿的。逐条接受/拒绝与写回的
 * 完整五条路径由 #459 在这个文件上扩展。
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import {
	DOCX_PART_DEFAULT,
	buildDocxProposal,
	buildProposal,
	buildXlsxProposal,
	saveProposal,
	sha256Bytes,
} from "../../src/main/daemon/doc-edits.js";
import JSZip from "jszip";
import { ROOT, createHarness, waitUntil } from "./lib/harness.mjs";

const runFile = promisify(execFile);

const FINAL_TEXT = "DOC_EDIT_PROBE_DONE";

function startWriteServer() {
	const requests = [];
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			let parsed;
			try {
				parsed = JSON.parse(body);
			} catch {
				parsed = undefined;
			}
			requests.push({ url: req.url, body: parsed });
			res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
			const base = { id: `chatcmpl-doc-${Date.now()}`, object: "chat.completion.chunk", created: 0, model: "mock-model" };
			const send = (delta, finish = null) => {
				res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
			};
			send({ role: "assistant", content: "" });
			const messages = parsed?.messages ?? [];
			/*
			 * 隐藏上下文（时间 / 工作区快照）也会以 user 角色出现，所以不能只看
			 * 「最后一条 user」—— 一条刚注入的时间快照就会让 mock 认不出这一轮的
			 * 真实意图（#500 的 CI 失败就是这样：模型收到用户消息后没返回工具调用）。
			 * 按顺序扫，取**最后一条带意图关键词**的 user 消息，只检查它之后的工具结果。
			 */
			let intentIndex = -1;
			let intentText = "";
			messages.forEach((message, index) => {
				if (message.role !== "user") return;
				const text = JSON.stringify(message.content ?? "");
				if (
					text.includes("docx 替换") ||
					text.includes("docx 跨 run") ||
					text.includes("docx 页眉") ||
					text.includes("docx 双页眉") ||
					text.includes("docx 表格") ||
					text.includes("xlsx 修改") ||
					text.includes("xlsx 公式") ||
					text.includes("xlsx 批量") ||
					text.includes("xlsx 行插入") ||
					text.includes("xlsx 行删除") ||
					text.includes("xlsx 行复杂") ||
					text.includes("pptx 替换") ||
					text.includes("pptx 跨 run") ||
					text.includes("pptx 批量") ||
					text.includes("跨文件批量") ||
					text.includes("正常写入")
				) {
					intentIndex = index;
					intentText = text;
				}
			});
			const hasToolResult = messages.some((message) => message.role === "tool");
			const afterLastUser = intentIndex === -1 ? [] : messages.slice(intentIndex + 1);
			const userText = intentText;
			const wantsNormalWrite = userText.includes("正常写入");
			/*
			 * #483：docx 工具的真实调用链。与 `wantsNormalWrite` 同形 —— 只在最后
			 * 一条 user 之后**还没有** tool 结果时发一次，否则同一轮会无限调用。
			 * 两条路径的差别只在参数：
			 *   · 「docx 替换」→ 能成功的唯一命中，用来验证建议生成与接受后的保真；
			 *   · 「docx 跨 run」→ 夹具里被 Word 拆开的那段文字，应当被引擎拒绝。
			 */
			const wantsOfficeBatchFail = userText.includes("跨文件批量失败");
			const wantsOfficeBatchStale = userText.includes("跨文件批量过期");
			const wantsOfficeBatch =
				!wantsOfficeBatchFail && !wantsOfficeBatchStale && userText.includes("跨文件批量：");
			const wantsPptxCrossSuccess = userText.includes("pptx 跨 run 成功");
			const wantsPptxBatchFail = userText.includes("pptx 批量失败");
			const wantsPptxBatch = !wantsPptxBatchFail && userText.includes("pptx 批量");
			const wantsPptxCrossRun = !wantsPptxCrossSuccess && userText.includes("pptx 跨 run");
			const wantsPptxReplace = !wantsPptxCrossRun && userText.includes("pptx 替换");
			const wantsXlsxRowComplex = userText.includes("xlsx 行复杂");
			const wantsXlsxRowInsert = userText.includes("xlsx 行插入");
			const wantsXlsxRowDelete = userText.includes("xlsx 行删除");
			const wantsXlsxBatchFormula = userText.includes("xlsx 批量公式");
			const wantsXlsxBatch = !wantsXlsxBatchFormula && userText.includes("xlsx 批量修改");
			const wantsXlsxSet = userText.includes("xlsx 修改");
			const wantsXlsxFormula = userText.includes("xlsx 公式");
			const wantsDocxReplace = userText.includes("docx 替换");
			const wantsDocxCrossRunMerged = userText.includes("docx 跨 run 成功");
			const wantsDocxCrossRun = !wantsDocxCrossRunMerged && userText.includes("docx 跨 run");
			/* #603：页眉 / 表格 / 双页眉三种定位场景。 */
			const wantsDocxHeaderMultiple = userText.includes("docx 双页眉");
			const wantsDocxHeader = !wantsDocxHeaderMultiple && userText.includes("docx 页眉");
			const wantsDocxTable = userText.includes("docx 表格");
			if (
				!afterLastUser.some((message) => message.role === "tool") &&
				(wantsOfficeBatch || wantsOfficeBatchFail || wantsOfficeBatchStale)
			) {
				send({
					tool_calls: [
						{
							index: 0,
							id: `call_office_batch_${requests.length}`,
							type: "function",
							function: {
								name: "batch_edit",
								arguments: JSON.stringify({
									paths: wantsOfficeBatchFail
										? ["批量甲.docx", "批量无此句.docx"]
										: wantsOfficeBatchStale
											? ["过期甲.docx", "过期乙.docx"]
											: ["批量甲.docx", "批量乙.docx", "批量丙.docx"],
									operation: {
										type: "docx-replace",
										edits: [{ find: "本季度营收", replace: "本季度净收入" }],
									},
								}),
							},
						},
					],
				});
				send({}, "tool_calls");
			} else if (
				!afterLastUser.some((message) => message.role === "tool") &&
				(wantsPptxBatch || wantsPptxBatchFail || wantsPptxCrossSuccess)
			) {
				send({
					tool_calls: [
						{
							index: 0,
							id: `call_pptx_v2_${requests.length}`,
							type: "function",
							function: {
								name: "pptx_replace",
								arguments: JSON.stringify(
									wantsPptxCrossSuccess
										? { path: "跨run成功.pptx", slide: 1, find: "跨 run 的文本", replace: "合并后的整句" }
										: wantsPptxBatchFail
											? {
													path: "批量失败演示.pptx",
													edits: [
															{ slide: 1, find: "本季度营收增长", replace: "新营收" },
														{ slide: 1, find: "不存在的整句", replace: "x" },
														],
												}
											: {
													path: "批量演示.pptx",
													edits: [
														{ slide: 1, find: "本季度营收增长", replace: "新营收" },
														{ slide: 2, find: "第二页内容", replace: "新第二页" },
													],
												},
									),
							},
						},
					],
				});
				send({}, "tool_calls");
			} else if (
				!afterLastUser.some((message) => message.role === "tool") &&
				(wantsPptxReplace || wantsPptxCrossRun)
			) {
				send({
					tool_calls: [
						{
							index: 0,
							id: `call_pptx_${requests.length}`,
							type: "function",
							function: {
								name: "pptx_replace",
								arguments: JSON.stringify({
									path: wantsPptxCrossRun ? "跨run演示.pptx" : "演示稿工具链.pptx",
									slide: 1,
									find: wantsPptxCrossRun ? "格式 不同" : "本季度营收增长",
									replace: wantsPptxCrossRun ? "改掉" : "本季度净收入增长",
								}),
							},
						},
					],
				});
				send({}, "tool_calls");
			} else if (
				!afterLastUser.some((message) => message.role === "tool") &&
				(wantsXlsxRowInsert || wantsXlsxRowDelete || wantsXlsxRowComplex)
			) {
				send({
					tool_calls: [
						{
							index: 0,
							id: `call_xlsx_rows_${requests.length}`,
							type: "function",
							function: {
								name: "xlsx_edit_rows",
								arguments: JSON.stringify({
									path: wantsXlsxRowComplex ? "行复杂.xlsx" : "行编辑工具链.xlsx",
									sheet: "数据",
									action: wantsXlsxRowInsert ? "insert" : "delete",
									row: 2,
								}),
							},
						},
					],
				});
				send({}, "tool_calls");
			} else if (
				!afterLastUser.some((message) => message.role === "tool") &&
				(wantsXlsxSet || wantsXlsxFormula || wantsXlsxBatch || wantsXlsxBatchFormula)
			) {
				send({
					tool_calls: [
						{
							index: 0,
							id: `call_xlsx_${requests.length}`,
							type: "function",
							function: {
								name: "xlsx_set_cell",
								arguments: JSON.stringify(
									wantsXlsxBatchFormula
										? {
												path: "批量公式.xlsx",
												cells: [
													{ sheet: "数据", cell: "B2", value: "x" },
													{ sheet: "数据", cell: "D2", value: "y" },
												],
											}
										: wantsXlsxBatch
											? {
													path: "批量工具链.xlsx",
													cells: [
														{ sheet: "数据", cell: "B2", value: "批量工具链一" },
														{ sheet: "数据", cell: "C2", value: "777", type: "number" },
													],
												}
											: wantsXlsxFormula
												? { path: "表格公式.xlsx", sheet: "数据", cell: "D2", value: "x" }
												: { path: "季度表格工具链.xlsx", sheet: "数据", cell: "B2", value: "工具链改后的值" },
								),
							},
						},
					],
				});
				send({}, "tool_calls");
			} else if (
				!afterLastUser.some((message) => message.role === "tool") &&
				(wantsDocxHeader || wantsDocxHeaderMultiple)
			) {
				send({
					tool_calls: [
						{
							index: 0,
							id: `call_docx_header_${requests.length}`,
							type: "function",
							function: {
								name: "docx_replace",
								arguments: JSON.stringify({
									path: wantsDocxHeaderMultiple ? "双页眉.docx" : "页眉页脚表格.docx",
									location: "header",
									find: "内部资料 · 仅供评审",
									replace: "内部资料（已修订）",
								}),
							},
						},
					],
				});
				send({}, "tool_calls");
			} else if (
				!afterLastUser.some((message) => message.role === "tool") &&
				wantsDocxTable
			) {
				send({
					tool_calls: [
						{
							index: 0,
							id: `call_docx_table_${requests.length}`,
							type: "function",
							function: {
								name: "docx_replace",
								arguments: JSON.stringify({
									path: "表格定位.docx",
									find: "营业收入",
									replace: "营业收入（调整后）",
								}),
							},
						},
					],
				});
				send({}, "tool_calls");
			} else if (
				!afterLastUser.some((message) => message.role === "tool") &&
				(wantsDocxReplace || wantsDocxCrossRun || wantsDocxCrossRunMerged)
			) {
				send({
					tool_calls: [
						{
							index: 0,
							id: `call_docx_${requests.length}`,
							type: "function",
							function: {
								name: "docx_replace",
								arguments: JSON.stringify(
									wantsDocxCrossRunMerged
										? { path: "同格式跨run.docx", find: "跨 run 的文本", replace: "合并后的整句" }
										: wantsDocxCrossRun
											? { path: "跨run.docx", find: "跨 run 的文本", replace: "改掉" }
											: { path: "季度报告工具链.docx", find: "本季度营收", replace: "本季度净收入" },
								),
							},
						},
					],
				});
				send({}, "tool_calls");
			} else if (!afterLastUser.some((message) => message.role === "tool") && wantsNormalWrite) {
				send({
					tool_calls: [
						{
							index: 0,
							id: `call_normal_${requests.length}`,
							type: "function",
							function: { name: "write", arguments: JSON.stringify({ path: "normal-target.md", content: "正常写入成功\n" }) },
						},
					],
				});
				send({}, "tool_calls");
			} else if (!hasToolResult && requests.length === 1) {
				send({
					tool_calls: [
						{
							index: 0,
							id: "call_doc_1",
							type: "function",
							function: { name: "write", arguments: JSON.stringify({ path: "revise-target.md", content: "改后的内容\n" }) },
						},
					],
				});
				send({}, "tool_calls");
			} else {
				for (const chunk of FINAL_TEXT.match(/.{1,8}/gu) ?? []) send({ content: chunk });
				send({}, "stop");
			}
			res.write("data: [DONE]\n\n");
			res.end();
		});
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			resolve({
				baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
				requests,
				close: () => new Promise((done) => server.close(done)),
			});
		});
	});
}

const h = createHarness({ name: "doc-edit-base" });
mkdirSync(h.WORKSPACE_DIR, { recursive: true });
const mock = await startWriteServer();
await h.launch();
// 关掉首启「新东西」侧栏：工作台截图要覆盖宽版双列，不能被它压到 620px 以下。
await h.dismissWhatsNew();
const win = h.window();

await h.check("注册 provider 并选中模型", async () => {
	const result = await win.evaluate(async ({ baseUrl }) => {
		const k = globalThis.kami;
		await k.saveCustomProvider(
			{
				id: "e2e-doc",
				name: "E2E Doc",
				baseUrl,
				api: "openai-completions",
				models: [{ id: "mock-model", name: "Mock Model", reasoning: false, vision: false, contextWindow: 128000, maxTokens: 4096 }],
			},
			"sk-e2e-dummy",
		);
		await k.setModel("e2e-doc/mock-model");
		return true;
	}, { baseUrl: mock.baseUrl });
	assert.equal(result, true);
});

await h.check("开启修订模式并发送消息", async () => {
	const enabled = await win.evaluate(() => globalThis.kami.setDocEditMode(true));
	assert.deepEqual(enabled, { docEditMode: true });
	// 走真实 UI 路径：直接调 kami.prompt 不会切到会话视图，界面开关也就不会渲染。
	const box = win.locator('[aria-label="消息输入框"]');
	await box.waitFor({ state: "visible", timeout: 30_000 });
	await box.fill("把 revise-target.md 改一下");
	await box.press("Enter");
	await waitUntil(() => mock.requests.length >= 1, { timeout: 40_000, interval: 500, desc: "mock 收到第 1 轮请求" });
});

await h.check("模型拿到「已记录待审建议、不要原样重试」的工具结果", async () => {
	await waitUntil(() => mock.requests.length >= 2, { timeout: 40_000, interval: 500, desc: "mock 收到第 2 轮请求" });
	const second = mock.requests[1].body;
	const toolMessage = (second?.messages ?? []).find((message) => message.role === "tool");
	assert.ok(toolMessage, "第 2 轮请求里没有 tool 结果");
	const content = JSON.stringify(toolMessage);
	assert.match(content, /待审建议/);
	assert.match(content, /不要原样重试/);
});

await h.check("建议已落盘、目标文件没有出现（未落盘）", async () => {
	const entries = await win.evaluate(() => globalThis.kami.listDocEdits());
	assert.equal(entries.length, 1, `建议条数：${JSON.stringify(entries)}`);
	assert.equal(entries[0].name, "revise-target.md");
	const proposal = await win.evaluate((id) => globalThis.kami.readDocEdit(id), entries[0].id);
	assert.equal(proposal.path.startsWith(h.WORKSPACE_DIR), true, `path 不在工作区：${proposal.path}`);
	assert.equal(proposal.before, "");
	assert.equal(proposal.after, "改后的内容\n");
	assert.equal(proposal.toolName, "write");
	assert.ok(proposal.sessionId !== "", "建议没有来源会话");
	assert.ok(proposal.baseSha256.length === 64);
	assert.ok(proposal.hunks.length > 0);
	assert.equal(existsSync(proposal.path), false, "目标文件竟然被创建了");
});

await h.check("被拦下的写入不被画成失败（#456 评审 P0）", async () => {
	// 轨迹条在折叠之外：先确认它把这段画成 pending 而不是 bad。
	const trace = await waitUntil(
		() => win.evaluate(() => {
			const seg = document.querySelector(".trace-seg.pending");
			if (seg === null) return null;
			return {
				text: (seg.textContent || "").trim(),
				aria: seg.getAttribute("aria-label") ?? "",
				badNearby: [...document.querySelectorAll(".trace-seg.bad")].length,
			};
		}),
		{ timeout: 20_000, interval: 200, desc: "轨迹出现 pending 段" },
	);
	assert.match(trace.aria, /待审建议/);
	assert.equal(trace.badNearby, 0, "同回合出现了 bad 轨迹段");
	// 展开过程，工具卡也不该是红点/失败图标。
	await win.evaluate(() => document.querySelector(".turn-header.clickable")?.click());
	const card = await waitUntil(
		() => win.evaluate(() => {
			const entry = [...document.querySelectorAll(".entry.tool")].find((node) =>
				(node.textContent || "").includes("已存为待审建议"),
			);
			if (entry === undefined) return null;
			return {
				dot: entry.querySelector(".tool-dot")?.className ?? "",
				label: entry.querySelector(".tool-label")?.textContent ?? "",
				hasFailedIcon: entry.querySelector(".tool-icon.failed") !== null,
			};
		}),
		{ timeout: 10_000, interval: 200, desc: "展开后待审建议工具卡出现" },
	);
	assert.ok(card.dot.includes("pending"), `工具点不是 pending：${card.dot}`);
	assert.equal(card.label, "已存为待审建议");
	assert.equal(card.hasFailedIcon, false, "待审建议仍用了失败图标");
	await h.shoot("tool-card-pending");
});

await h.check("更多操作里有 role=switch 的开关与开启说明", async () => {
	await win.evaluate(() => document.querySelector('.composer-bar [aria-label="更多操作"]').click());
	await win.evaluate(async () => {
		const menu = document.querySelector(".plus-menu");
		await Promise.all([...menu.getAnimations({ subtree: true })].map((animation) => animation.finished));
	});
	await h.shoot("menu-open");
	const ui = await win.evaluate(() => {
		const menu = document.querySelector(".plus-menu");
		const toggle = menu === null ? null : menu.querySelector('[role="switch"]');
		if (toggle === null) return null;
		return {
			checked: toggle.getAttribute("aria-checked"),
			text: toggle.textContent,
			desc: menu.querySelector(".plus-menu-switch-desc")?.textContent ?? "",
			hint: document.querySelector(".doc-edit-hint")?.textContent ?? "",
			permissionHeight: Math.round(document.querySelector(".permission-menu-zone .context-chip").getBoundingClientRect().height),
		};
	});
	assert.ok(ui, "更多操作里找不到 role=switch");
	assert.equal(ui.checked, "true");
	assert.match(ui.text, /修订模式/);
	assert.match(ui.desc, /待审建议/);
	assert.match(ui.hint, /待审建议/);
	assert.equal(ui.permissionHeight, 32, "权限 chip 被挤到换行");
});

await h.check("点开关可关闭，状态回推且字段消失", async () => {
	await win.evaluate(() => {
		const menu = document.querySelector(".plus-menu");
		menu.querySelector('[role="switch"]').click();
	});
	await waitUntil(
		async () => {
			const snapshot = await win.evaluate(() => globalThis.kami.snapshot());
			return Object.prototype.hasOwnProperty.call(snapshot.state, "docEditMode") ? null : true;
		},
		{ timeout: 10_000, interval: 200, desc: "关闭后 snapshot 不再占 docEditMode" },
	);
	const checked = await win.evaluate(() => document.querySelector('.plus-menu [role="switch"]')?.getAttribute("aria-checked"));
	assert.equal(checked, "false");
});

/**
 * 写回（#458）：接受与过期两条**真实链路**（preload → IPC → daemon → 磁盘）。
 *
 * 单测把合并算法与三道闸钉在纯函数上；这里守的是接线：通道名、参数形状
 * （`[id, hunkIds]` 的解构）、`readDocEdit` 附带的新鲜度字段，以及「接受之后
 * 文件才变化」这个用户可感知的事实。
 *
 * 「版本可还原」要求建议基于**已存在的文件**（新建文件没有旧内容），而本用例的
 * 建议是 write 新建的 —— 所以这里断言的是配套的不变量：新建文件的建议**不许**
 * 留下一条空内容的历史版本。有旧内容时的还原路径由单测
 * `doc-edits-apply.test.mjs` 用临时目录钉住。
 */
await h.check("关闭修订模式后恢复正常写入（模型直接落盘）", async () => {
	await win.evaluate(() => document.querySelector(".ws-backdrop")?.click());
	const before = await win.evaluate(() => globalThis.kami.listDocEdits());
	// 直接走 daemon 的 prompt 通道：这一条只验证「开关关掉后写入正常落盘」，
	// 不依赖输入框的焦点与排队状态。
	await win.evaluate(() => globalThis.kami.prompt({ text: "正常写入一次，用 normal-target.md" }));
	/*
	 * 会话 cwd 可能是工作区下的任务子目录（工作区按任务分桶），所以按文件名
	 * 递归找工作区内的落点 —— 断言的是「真的写入磁盘」，不是某个拼死的绝对路径。
	 */
	const findNormalTarget = () => {
		try {
			const rel = readdirSync(h.WORKSPACE_DIR, { recursive: true })
				.map((entry) => String(entry))
				.find((entry) => entry.endsWith("normal-target.md"));
			if (rel === undefined) return null;
			const abs = join(h.WORKSPACE_DIR, rel);
			return readFileSync(abs, "utf8") === "正常写入成功\n" ? abs : null;
		} catch {
			return null;
		}
	};
	const written = await waitUntil(
		() => findNormalTarget(),
		{ timeout: 40_000, interval: 300, desc: "关闭修订模式后 write 直接落到磁盘" }
	);
	assert.ok(written.endsWith("normal-target.md"));
	const after = await win.evaluate(() => globalThis.kami.listDocEdits());
	assert.equal(after.length, before.length, "关闭修订模式后仍产生了待审建议");
	assert.equal(
		after.some((entry) => entry.name === "normal-target.md"),
		false,
		"关闭修订模式后的写入被错误地记成了建议"
	);
});

await h.check("接受建议：原文变过就拒绝，恢复到基准后才写回", async () => {
	const entries = await win.evaluate(() => globalThis.kami.listDocEdits());
	assert.equal(entries.length, 1, `建议条数：${JSON.stringify(entries)}`);
	const id = entries[0].id;
	const proposal = await win.evaluate((value) => globalThis.kami.readDocEdit(value), id);
	assert.equal(proposal.stale, false, "刚生成的建议不该是过期态");
	assert.equal(proposal.currentSha256, proposal.baseSha256, "新鲜度哈希与基准不一致");
	const hunkIds = proposal.hunks.map((hunk) => hunk.id);

	// ① 用户手动写了同一个文件 → 建议立刻过期，接受必须被拒且不覆盖手写内容。
	const manual = "用户手写的内容\n";
	writeFileSync(proposal.path, manual, "utf8");
	const staleAfterEdit = await win.evaluate((value) => globalThis.kami.readDocEdit(value), id);
	assert.equal(staleAfterEdit.stale, true, "原文被改后建议没有标过期");
	const rejection = await win.evaluate(
		async ({ proposalId, ids }) => {
			try {
				await globalThis.kami.applyDocEdit(proposalId, ids);
				return "";
			} catch (error) {
				return String(error?.message ?? error);
			}
		},
		{ proposalId: id, ids: hunkIds },
	);
	assert.match(rejection, /原文已变化/, `过期时没有拒绝：${rejection || "(没有报错)"}`);
	assert.equal(readFileSync(proposal.path, "utf8"), manual, "被拒的接受仍然改了文件");
	await h.shoot("apply-stale");

	// ② 回到建议的基准（文件不存在）再接受 → 这时才允许写回。
	rmSync(proposal.path);
	const applied = await win.evaluate(
		async ({ proposalId, ids }) => globalThis.kami.applyDocEdit(proposalId, ids),
		{ proposalId: id, ids: hunkIds },
	);
	assert.equal(applied.path, proposal.path);
	assert.equal(readFileSync(proposal.path, "utf8"), proposal.after, "写回内容与建议的 after 不一致");
	assert.deepEqual(await win.evaluate(() => globalThis.kami.listDocEdits()), [], "接受后建议没有删除");

	// 新建文件的建议没有「旧内容」可留 —— 文件历史里不该出现一条空版本。
	const history = await win.evaluate(() => globalThis.kami.listFileHistory());
	assert.equal(
		history.files.some((file) => file.path === proposal.path),
		false,
		"新建文件留下了虚假的历史版本",
	);

	// 建议已被删除：再删一次要报可读错误，而不是静默成功。
	const again = await win.evaluate(async (value) => {
		try {
			await globalThis.kami.deleteDocEdit(value);
			return "";
		} catch (error) {
			return String(error?.message ?? error);
		}
	}, id);
	assert.match(again, /找不到修订建议/);
	await h.shoot("apply-done");
});

/* ══════════════════════════════════════════════════════════════════════
 * 修订工作台（#457）：待修订队列 → 取消一段 → 接受；原文被手改 → 拒绝整条
 *
 * 建议由 `buildProposal` + `saveProposal`（daemon 的同一份实现）直接落种子，
 * 而不是再跑一轮 Agent：这一轮要钉的是「勾选 → 写回 → 文件字节」与「过期 → 禁用
 * → 拒绝 → 文件不变」，模型的输出不该为这几条断言引入运气成分。生成链路本身
 * 已由本文件上半段的真实工具调用覆盖。
 * ══════════════════════════════════════════════════════════════════════ */
const DOC_EDITS_DIR = join(h.CONFIG_DIR, "doc-edits");
const A_NAME = "工作台甲.md";
const B_NAME = "工作台乙.md";

/** 第 2 行与第 18 行各改一处 —— 相距超过上下文阈值，会分成两个 hunk。 */
const aBeforeLines = Array.from({ length: 20 }, (_, index) => `第 ${index + 1} 行：原文`);
aBeforeLines[1] = "第一处：原文";
aBeforeLines[17] = "第二处：原文";
const aAfterLines = [...aBeforeLines];
aAfterLines[1] = "第一处：改后";
aAfterLines[17] = "第二处：改后";
const aFirstOnlyLines = [...aBeforeLines];
aFirstOnlyLines[1] = "第一处：改后";
const A_BEFORE = `${aBeforeLines.join("\n")}\n`;
const A_AFTER = `${aAfterLines.join("\n")}\n`;
/** 只应用第 1 段时应落盘的内容（第 18 行仍是原文）。 */
const A_EXPECT = `${aFirstOnlyLines.join("\n")}\n`;

const B_BEFORE = "乙：原文\n第二行：不变\n";
const B_AFTER = "乙：改后\n第二行：不变\n";
const B_MANUAL = "用户手写的内容\n";

function seedDocEdit(fileName, before, after, at) {
	const absPath = join(h.WORKSPACE_DIR, fileName);
	writeFileSync(absPath, before, "utf8");
	const proposal = buildProposal({
		absPath,
		before,
		after,
		sessionId: "sess-doc-workbench-e2e",
		toolName: "edit",
		at
	});
	saveProposal(proposal, { dir: DOC_EDITS_DIR });
	return { proposal, absPath };
}

const seededA = seedDocEdit(A_NAME, A_BEFORE, A_AFTER, Date.now() - 60_000);
const seededB = seedDocEdit(B_NAME, B_BEFORE, B_AFTER, Date.now() - 120_000);
assert.equal(seededA.proposal.hunks.length, 2, "夹具应生成两段互不相邻的改动");

async function openReviewDeskFromChat() {
	const opened = await win.evaluate(() => {
		const nav = [...document.querySelectorAll(".sidebar-nav button")].find((b) =>
			(b.getAttribute("aria-label") ?? "").startsWith("文件历史")
		);
		if (nav === undefined || nav.disabled) return false;
		nav.click();
		return true;
	});
	assert.ok(opened, "侧栏找不到可点的「文件历史」导航项");
	await waitUntil(
		() =>
			win.evaluate(() => {
				const btn = [...document.querySelectorAll("main.settings .settings-head button")].find((b) =>
					(b.textContent ?? "").trim().startsWith("变更审阅")
				);
				if (btn === undefined) return false;
				btn.click();
				return true;
			}),
		{ timeout: 15_000, desc: "文件历史页头出现「变更审阅」入口" }
	);
}

/** 读工作台的可见状态；页面还没切过去时返回 null（谓词必须能返回假值）。 */
function readDocView() {
	return win.evaluate(() => {
		const main = document.querySelector("main.settings");
		if (main === null) return null;
		const card = main.querySelector("[data-doc-edit-card]");
		return {
			tabs: [...main.querySelectorAll(".rv-tabs-btn")].map((b) => ({
				text: (b.textContent ?? "").trim(),
				active: b.getAttribute("aria-pressed") === "true"
			})),
			groups: [...main.querySelectorAll(".rv-proposal-group")].map((group) => ({
				name: (group.querySelector(".rv-row-name")?.textContent ?? "").trim(),
				dir: (group.querySelector(".rv-row-dir")?.textContent ?? "").trim(),
				rows: group.querySelectorAll("[data-doc-edit-entry]").length
			})),
			cardName: (card?.querySelector(".fh-card-name")?.textContent ?? "").trim(),
			/* docx（#482）：没有 hunk，主体是「替换前 / 替换后」两块只读对照。 */
			docx: card?.getAttribute("data-docx") === "true",
			docxPart: (card?.querySelector("[data-docx-part]")?.textContent ?? "").trim(),
			docxBefore: (card?.querySelector('[data-docx-block="before"] .rv-hunk-line')?.textContent ?? "").trim(),
			docxAfter: (card?.querySelector('[data-docx-block="after"] .rv-hunk-line')?.textContent ?? "").trim(),
			docxBeforeSign: card?.querySelector('[data-docx-block="before"] .rv-hunk-sign')?.textContent ?? "",
			docxBeforeSr: card?.querySelector('[data-docx-block="before"] .sr-only')?.textContent ?? "",
			docxAfterSign: card?.querySelector('[data-docx-block="after"] .rv-hunk-sign')?.textContent ?? "",
			docxAfterSr: card?.querySelector('[data-docx-block="after"] .sr-only')?.textContent ?? "",
			docxNote: (card?.querySelector("[data-docx-note]")?.textContent ?? "").trim(),
			/* 多条（#499）：每条一个块，勾选态与前后文都读出来。 */
			docxEdits: card === null
				? []
				: [...card.querySelectorAll("[data-docx-edit]")].map((node) => ({
						index: node.getAttribute("data-docx-edit"),
						checked: node.querySelector("input[type=checkbox]")?.checked ?? false,
						label: node.querySelector("input[type=checkbox]")?.getAttribute("aria-label") ?? "",
						before: (node.querySelector('[data-docx-block$="-before"] .rv-hunk-line')?.textContent ?? "").trim(),
						after: (node.querySelector('[data-docx-block$="-after"] .rv-hunk-line')?.textContent ?? "").trim(),
					})),
			docxSummary: (card?.querySelector("[data-docx-summary]")?.textContent ?? "").trim(),
			docxWhere: (card?.querySelector("[data-docx-where]")?.textContent ?? "").trim(),
			docxContextMissing: card?.querySelector("[data-docx-context-missing]") !== null,
			xlsx: card?.getAttribute("data-xlsx") === "true",
			xlsxCell: (card?.querySelector("[data-xlsx-cell]")?.textContent ?? "").trim(),
			xlsxBefore: (card?.querySelector('[data-xlsx-block="before"] .rv-hunk-line')?.textContent ?? "").trim(),
			xlsxAfter: (card?.querySelector('[data-xlsx-block="after"] .rv-hunk-line')?.textContent ?? "").trim(),
			xlsxOldMissing: card?.querySelector("[data-xlsx-old-missing]") !== null,
			xlsxEdits: card === null
				? []
				: [...card.querySelectorAll("[data-xlsx-edit]")].map((node) => ({
						index: node.getAttribute("data-xlsx-edit"),
						checked: node.querySelector("input[type=checkbox]")?.checked ?? false,
						label: node.querySelector("input[type=checkbox]")?.getAttribute("aria-label") ?? "",
					})),
			xlsxDiscard: (card?.querySelector("[data-xlsx-discard]")?.textContent ?? "").trim(),
			/* 行列操作（#541/#542）：op 属性、位置行、操作自述与平移说明。 */
			xlsxRowOp: card?.querySelector("[data-xlsx-row-op]")?.getAttribute("data-xlsx-row-op") ?? "",
			xlsxRowWhere: (card?.querySelector("[data-xlsx-row-where]")?.textContent ?? "").trim(),
			xlsxRowText: (card?.querySelector("[data-xlsx-row-op] .rv-hunk-line")?.textContent ?? "").trim(),
			xlsxRowNote: (card?.querySelector("[data-xlsx-row-note]")?.textContent ?? "").trim(),
			/* pptx 文本替换（#560/#561）：页码与前后对照。 */
			pptx: card?.getAttribute("data-pptx") === "true",
			pptxSlide: (card?.querySelector("[data-pptx-slide]")?.textContent ?? "").trim(),
			pptxBefore: (card?.querySelector('[data-pptx-block="before"] .rv-hunk-line')?.textContent ?? "").trim(),
			pptxAfter: (card?.querySelector('[data-pptx-block="after"] .rv-hunk-line')?.textContent ?? "").trim(),
			pptxNote: (card?.querySelector("[data-pptx-note]")?.textContent ?? "").trim(),
			/* pptx v2：多条勾选、上下文与丢弃提示。 */
			pptxEdits: card === null
				? []
				: [...card.querySelectorAll("[data-pptx-edit]")].map((node) => ({
						edit: node.getAttribute("data-pptx-edit"),
						checked: node.querySelector("input[type=checkbox]")?.checked ?? false,
						label: node.querySelector("input[type=checkbox]")?.getAttribute("aria-label") ?? "",
						slide: (node.querySelector("[data-pptx-slide]")?.textContent ?? "").trim(),
						before: (node.querySelector('[data-pptx-block$="-before"] .rv-hunk-line')?.textContent ?? "").trim(),
						after: (node.querySelector('[data-pptx-block$="-after"] .rv-hunk-line')?.textContent ?? "").trim(),
					})),
			pptxSummary: (card?.querySelector("[data-pptx-summary]")?.textContent ?? "").trim(),
			pptxDiscard: (card?.querySelector("[data-pptx-discard]")?.textContent ?? "").trim(),
			pptxContext: (card?.querySelector("[data-pptx-context]")?.textContent ?? "").trim(),
			pptxContextMissing: card?.querySelector("[data-pptx-context-missing]") !== null,
			/* 跨文件批量（#588/#589）：操作摘要、文件清单与过期标记。 */
			officeBatch: card?.getAttribute("data-office-batch") === "true",
			batchOperation: (card?.querySelector("[data-batch-operation]")?.textContent ?? "").trim(),
			batchFiles: card === null
				? []
				: [...card.querySelectorAll("[data-batch-file]")].map((node) => ({
						index: node.getAttribute("data-batch-file"),
						name: (node.querySelector(".rv-hunk-head")?.textContent ?? "").trim(),
						stale: node.querySelector("[data-batch-stale]") !== null,
					})),
			batchNote: (card?.querySelector("[data-batch-note]")?.textContent ?? "").trim(),
			docxDiscard: (card?.querySelector("[data-docx-discard]")?.textContent ?? "").trim(),
			hasCheckbox: card === null ? false : card.querySelector(".rv-hunk-head input[type=checkbox]") !== null,
			hunkToolButtons: card === null ? 0 : card.querySelectorAll(".rv-hunk-tools button").length,
			rowStats: [...main.querySelectorAll("[data-doc-edit-entry] .rv-row-stats")].map((s) => (s.textContent ?? "").trim()),
			hunkBoxes: card === null
				? []
				: [...card.querySelectorAll(".rv-hunk-head input[type=checkbox]")].map((box) => ({
						checked: box.checked,
						label: box.getAttribute("aria-label") ?? ""
					})),
			summary: (card?.querySelector(".rv-hunk-summary")?.textContent ?? "").trim(),
			stale: card?.getAttribute("data-stale") === "true",
			staleText: (card?.querySelector("[data-doc-edit-stale] .rv-boundary-text")?.textContent ?? "").trim(),
			actions: card === null
				? []
				: [...card.querySelectorAll(".rv-actions button")].map((b) => ({
						text: (b.textContent ?? "").trim(),
						disabled: b.disabled
					})),
			confirm: (card?.querySelector("[data-doc-edit-confirm] .fh-confirm-text")?.textContent ?? "").trim(),
			emptyTitle: (main.querySelector(".state-empty-title")?.textContent ?? "").trim(),
			toasts: [...document.querySelectorAll(".toast-text")].map((t) => (t.textContent ?? "").trim())
		};
	});
}

const waitDocView = async (pred, desc, timeout = 20_000) => {
	let last;
	try {
		return await waitUntil(async () => {
			last = await readDocView();
			return last !== null && pred(last) ? last : null;
		}, { timeout, desc });
	} catch (error) {
		throw new Error(`${desc} —— 最后读到的状态：${JSON.stringify(last).slice(0, 600)}`, { cause: error });
	}
};

async function clickInDocCard(label) {
	const ok = await win.evaluate((text) => {
		const card = document.querySelector("[data-doc-edit-card]");
		const btn = card === null
			? undefined
			: [...card.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === text);
		if (btn === undefined || btn.disabled) return false;
		btn.click();
		return true;
	}, label);
	assert.ok(ok, `找不到可点的「${label}」`);
}

async function clickReviewRefresh() {
	const ok = await win.evaluate(() => {
		const btn = [...document.querySelectorAll("main.settings .settings-head button")].find((b) =>
			(b.getAttribute("title") ?? "").includes("重新拉取变更清单")
		);
		if (btn === undefined) return false;
		btn.click();
		return true;
	});
	assert.ok(ok, "页头找不到「刷新」按钮");
}

/** 切主题走与应用同一条路：localStorage 镜像 + data-theme 属性 + 偏好真源落盘。 */
async function setTheme(pref) {
	await win.evaluate(async (value) => {
		const resolved = value === "system"
			? (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")
			: value;
		localStorage.setItem("zw:theme-pref", value);
		document.documentElement.setAttribute("data-theme", resolved);
		window.dispatchEvent(new CustomEvent("zw:theme-changed"));
		await window.kami.setThemePreference(value);
	}, pref);
	await waitUntil(
		() => win.evaluate((value) => {
			const resolved = value === "system"
				? (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")
				: value;
			return document.documentElement.getAttribute("data-theme") === resolved;
		}, pref),
		{ timeout: 10_000, desc: `主题切到 ${pref}` }
	);
}

await h.check("工作台默认进入待修订：按文件分组、默认全选", async () => {
	await openReviewDeskFromChat();
	const view = await waitDocView(
		(state) => state.tabs.length === 2 && state.groups.length === 2 && state.hunkBoxes.length === 2,
		"待修订队列渲染（两个文件、两段）"
	);
	await h.waitForSettled();
	await h.shoot("doc-edit-workbench-light");

	assert.deepEqual(view.tabs.map((tab) => tab.text), ["待修订 2", "已变更"], "模式按钮文字不对");
	assert.equal(view.tabs[0].active, true, "有建议时应默认停在「待修订」，而不是「已变更」");
	assert.deepEqual(
		view.groups.map((group) => group.name).sort(),
		[A_NAME, B_NAME].sort(),
		`队列应按文件分组：${JSON.stringify(view.groups)}`
	);
	assert.ok(view.groups.every((group) => group.dir.length > 0), "组头应显示目录（不能只剩文件名）");
	assert.equal(view.cardName, A_NAME, "应默认选中最新的一条建议");
	assert.equal(view.hunkBoxes.length, 2, "两条 hunk 应各有一个勾选框");
	assert.ok(view.hunkBoxes.every((box) => box.checked), "hunk 默认全选");
	assert.match(view.hunkBoxes[1].label, /应用第 2 段/, `第二段的读屏名称不对：${view.hunkBoxes[1].label}`);
	assert.match(view.summary, /已选 2 \/ 2 段/, `汇总不对：${JSON.stringify(view.summary)}`);

	/* 暗色也要看一遍：token 是属性驱动的，同一个界面换一套底即可。 */
	await setTheme("dark");
	await h.waitForSettled();
	await h.shoot("doc-edit-workbench-dark");
	await setTheme("light");
});

await h.check("取消第二段后接受：目标文件只写回选中的段", async () => {
	await win.evaluate(() => {
		const boxes = [...document.querySelectorAll("[data-doc-edit-card] .rv-hunk-head input[type=checkbox]")];
		boxes[1].click();
	});
	await waitDocView((state) => state.summary.includes("已选 1 / 2 段"), "取消第二段后汇总变成 1 / 2");
	// 勾选状态不只靠复选框：段头文字与丢弃提示必须同时说清。
	const offState = await win.evaluate(() => {
		const off = document.querySelector("[data-doc-edit-card] .rv-hunk.is-off");
		return {
			count: document.querySelectorAll("[data-doc-edit-card] .rv-hunk.is-off").length,
			state: off?.querySelector(".rv-hunk-state")?.textContent ?? "",
			discard: document.querySelector("[data-doc-edit-card] .rv-hunk-discard")?.textContent ?? "",
		};
	});
	assert.equal(offState.count, 1, "取消勾选后应有一段标成不应用");
	assert.equal(offState.state, "不应用");
	assert.match(offState.discard, /未勾选的 1 段会.*丢弃/);
	// 增删行有符号与读屏前缀，不只靠底色。
	const lineSemantics = await win.evaluate(() => {
		const del = document.querySelector("[data-doc-edit-card] .rv-hunk-line.diff-del");
		const add = document.querySelector("[data-doc-edit-card] .rv-hunk-line.diff-add");
		return {
			delSign: del?.querySelector(".rv-hunk-sign")?.textContent ?? "",
			delSr: del?.querySelector(".sr-only")?.textContent ?? "",
			addSign: add?.querySelector(".rv-hunk-sign")?.textContent ?? "",
			addSr: add?.querySelector(".sr-only")?.textContent ?? "",
		};
	});
	assert.equal(lineSemantics.delSign, "−");
	assert.equal(lineSemantics.delSr, "删除：");
	assert.equal(lineSemantics.addSign, "+");
	assert.equal(lineSemantics.addSr, "新增：");

	await clickInDocCard("接受选中（1 段）");
	const disk = await waitUntil(
		() => {
			const text = readFileSync(seededA.absPath, "utf8");
			return text === A_EXPECT ? text : null;
		},
		{ timeout: 20_000, interval: 200, desc: "目标文件只含第一处改动（第二段未写回）" }
	);
	assert.equal(disk, A_EXPECT, "写回内容与选中段不一致");
	assert.ok(disk.includes("第二处：原文"), "未选中的第二段被写回去了");
	assert.ok(!disk.includes("第二处：改后"), "未选中的第二段被写回去了");

	const after = await waitDocView((state) => state.tabs[0]?.text === "待修订 1", "接受后队列只剩乙");
	assert.ok(
		after.toasts.some((text) => text.includes("1 / 2 段") && text.includes("其余 1 段已丢弃")),
		`toast 应报段数与未勾选段的去向：${JSON.stringify(after.toasts)}`
	);
	assert.ok(
		after.toasts.some((text) => text.includes("+1") && text.includes("−1")),
		`toast 应报增删行数：${JSON.stringify(after.toasts)}`
	);
	assert.equal((await win.evaluate(() => globalThis.kami.listDocEdits())).length, 1, "接受后建议应被删除");
	await h.shoot("doc-edit-workbench-accepted");
});

await h.check("接受后可从文件历史还原到接受前", async () => {
	const history = await win.evaluate(() => globalThis.kami.listFileHistory());
	const file = history.files.find((entry) => entry.path === seededA.absPath);
	assert.ok(file, "文件历史里没有接受前留下的版本");
	const detail = await win.evaluate(({ key }) => globalThis.kami.readFileHistory({ key }), { key: file.key });
	assert.equal(detail?.ok, true, `读版本详情失败：${JSON.stringify(detail)}`);
	const versions = detail.versions ?? [];
	assert.ok(versions.length > 0, "接受前没有留下版本记录");
	// versions 旧→新；接受前的旧内容是最早的一版。
	const oldest = versions[0];
	const restored = await win.evaluate(
		({ key, id }) => globalThis.kami.restoreFileHistory({ key, id }),
		{ key: file.key, id: oldest.id }
	);
	assert.equal(restored?.ok, true, `还原失败：${JSON.stringify(restored)}`);
	assert.equal(readFileSync(seededA.absPath, "utf8"), A_BEFORE, "还原后内容不等于接受前");
});

await h.check("原文被手改 → 过期提示、接受禁用；Esc 取消拒绝", async () => {
	writeFileSync(seededB.absPath, B_MANUAL, "utf8");
	await clickReviewRefresh();
	const stale = await waitDocView(
		(state) => state.stale === true && state.cardName === B_NAME,
		"刷新后出现「原文已变化」"
	);
	assert.match(stale.staleText, /原文已变化/, `过期条文案不对：${JSON.stringify(stale.staleText)}`);
	assert.match(stale.staleText, /重新生成/, "过期条要给「重新生成」指引");
	const accept = stale.actions.find((action) => action.text.startsWith("接受选中"));
	assert.ok(accept !== undefined, "过期时仍应显示接受按钮（禁用而不是消失）");
	assert.equal(accept.disabled, true, "过期时接受按钮必须禁用");
	await h.shoot("doc-edit-workbench-stale");

	/* 拒绝仍可用：先打开二次确认，Esc 取消后文件与建议都必须原样。 */
	await clickInDocCard("拒绝整条");
	await waitDocView((state) => state.confirm !== "", "拒绝的二次确认条出现");
	await win.keyboard.press("Escape");
	await waitDocView((state) => state.confirm === "", "Esc 取消二次确认");
	assert.equal(readFileSync(seededB.absPath, "utf8"), B_MANUAL, "取消后文件不该变");
	assert.equal((await win.evaluate(() => globalThis.kami.listDocEdits())).length, 1, "取消后建议应仍在");
});

await h.check("确认拒绝：建议消失、计数归零、目标文件不变", async () => {
	await clickInDocCard("拒绝整条");
	await waitDocView((state) => state.confirm !== "", "再次出现确认条");
	await clickInDocCard("确认拒绝");
	const view = await waitDocView((state) => state.tabs[0]?.text === "待修订 0", "拒绝后待修订归零");
	assert.equal(readFileSync(seededB.absPath, "utf8"), B_MANUAL, "拒绝整条不该改动文件");
	assert.equal((await win.evaluate(() => globalThis.kami.listDocEdits())).length, 0, "拒绝后建议应被删除");

	const empty = await waitDocView((state) => state.emptyTitle !== "", "队列清空后出现「都处理完了」空态");
	assert.equal(empty.emptyTitle, "待修订的建议都处理完了", "空态应区分「都处理完了」与「还没有建议」");
	assert.equal(view.tabs[0].active, true, "清空队列后仍停在「待修订」，由空态给出下一步");
	await h.shoot("doc-edit-workbench-empty");
});

/* ══════════════════════════════════════════════════════════════════════
 * docx 文本替换建议（#482）：显示旧→新 → 接受（真实 python 引擎）→ 可还原；
 * 以及「原文已变化 → 接受禁用、拒绝不碰文件」。
 *
 * 建议同样由 `buildDocxProposal` + `saveProposal` 直接落种子（与 #481 生成侧
 * 同一份实现），目标是夹具 a-styles.docx 的副本 —— 这样断言的是「这一处文字
 * 真的被换掉了」，而不是模型输出碰巧长成什么样。
 *
 * 接受要内置 python 运行时：本机没装时**显式 skip**（报告里看得见，退出码按
 * 有无通过判定），完整安装与覆盖在 #483 统一处理。展示与过期两段不需要 python。
 * ══════════════════════════════════════════════════════════════════════ */
const DOCX_FIXTURE = join(ROOT, "tests/fixtures/docx-revision/a-styles.docx");
const DOCX_NAME = "季度报告.docx";
/* 夹具正文里「本季度营收」是一个 run 内的纯文本（「跨 run 的文本」被拆开了，不能用）。 */
const DOCX_FIND = "本季度营收";
const DOCX_REPLACE = "本季度净收入";
let docxSeed;

function seedDocxEdit(at) {
	const absPath = join(h.WORKSPACE_DIR, DOCX_NAME);
	copyFileSync(DOCX_FIXTURE, absPath);
	const bytes = readFileSync(absPath);
	const proposal = buildDocxProposal({
		absPath,
		baseSha256: sha256Bytes(bytes),
		find: DOCX_FIND,
		replace: DOCX_REPLACE,
		part: DOCX_PART_DEFAULT,
		sessionId: "sess-doc-workbench-e2e",
		toolName: "docx_replace",
		at
	});
	saveProposal(proposal, { dir: DOC_EDITS_DIR });
	return { proposal, absPath, originalBytes: bytes };
}

function seedDocxMultiEdit(at) {
	const absPath = join(h.WORKSPACE_DIR, "批量替换.docx");
	copyFileSync(DOCX_FIXTURE, absPath);
	const bytes = readFileSync(absPath);
	const proposal = buildDocxProposal({
		absPath,
		baseSha256: sha256Bytes(bytes),
		edits: [
			{ find: DOCX_FIND, replace: DOCX_REPLACE },
			{ find: "以上数据未经审计。", replace: "以上数据已经审计。" },
		],
		part: DOCX_PART_DEFAULT,
		sessionId: "sess-doc-workbench-e2e",
		toolName: "docx_replace",
		at
	});
	saveProposal(proposal, { dir: DOC_EDITS_DIR });
	return { proposal, absPath, originalBytes: bytes };
}

await h.check("docx 建议：显示替换前/后与目标部件，没有逐段勾选", async () => {
	docxSeed = seedDocxEdit(Date.now());
	await clickReviewRefresh();
	const view = await waitDocView((state) => state.docx === true, "docx 建议卡渲染");
	await h.waitForSettled();
	await h.shoot("docx-workbench-light");

	assert.equal(view.cardName, DOCX_NAME, "右区应显示 docx 文件名");
	assert.equal(view.tabs[0]?.text, "待修订 1", "docx 建议应计入待修订");
	assert.deepEqual(view.rowStats, ["1 处替换"], "左列对 docx 应显示「1 处替换」，而不是「1 段 · +1 −1」");
	assert.equal(view.docxPart, "目标部件：正文", "应把 body 显示成人类可读的「正文」");
	assert.ok(view.docxBefore.includes(DOCX_FIND), `「替换前」没有旧文字：${JSON.stringify(view.docxBefore)}`);
	assert.ok(view.docxAfter.includes(DOCX_REPLACE), `「替换后」没有新文字：${JSON.stringify(view.docxAfter)}`);
	/* 前后不只靠底色：符号与读屏前缀是第二、第三通道。 */
	assert.equal(view.docxBeforeSign, "−");
	assert.equal(view.docxBeforeSr, "替换前：");
	assert.equal(view.docxAfterSign, "+");
	assert.equal(view.docxAfterSr, "替换后：");
	assert.match(view.docxNote, /只替换目标部件（正文 \/ 页眉 \/ 页脚）里这一处文字/);
	assert.match(view.docxNote, /不保留 Word 原生修订痕迹/);
	assert.equal(view.hasCheckbox, false, "docx 建议不该出现逐段勾选框");
	/* 种子建议没有上下文（旧版本形态）：如实说不可用，不编一个位置。 */
	assert.equal(view.docxWhere, "", "没有上下文时不该显示位置徽标");
	assert.equal(view.docxContextMissing, true, "没有上下文时应说明「位置信息不可用」");
	assert.equal(view.hunkToolButtons, 0, "docx 建议不该有全选 / 全不选");
	const accept = view.actions.find((action) => action.text === "接受替换（1 处）");
	assert.ok(accept !== undefined, `接受按钮文案不对：${JSON.stringify(view.actions)}`);
	assert.equal(accept.disabled, false, "未过期时应可接受");

	await setTheme("dark");
	await h.waitForSettled();
	await h.shoot("docx-workbench-dark");
	await setTheme("light");
});

await h.check("docx 建议：接受后正文被替换、建议消失、版本可还原", async () => {
	const label = "docx 建议：接受后正文被替换、建议消失、版本可还原";
	const py = await win.evaluate(async () => {
		const s = await globalThis.kami.runtimesSnapshot();
		const item = (s?.items ?? []).find((x) => x.id === "python");
		return { kind: item?.status?.kind, exe: item?.executable };
	});
	if (py.kind !== "ready" || !py.exe) {
		h.skip(label, `Python 运行时未就绪（${py.kind ?? "未知"}）：docx 接受需要内置运行时，本机未安装时这条不跑（#483 统一处理安装与全覆盖）`);
	}

	await clickInDocCard("接受替换（1 处）");
	const afterBytes = await waitUntil(
		() => {
			try {
				const now = readFileSync(docxSeed.absPath);
				return sha256Bytes(now) !== sha256Bytes(docxSeed.originalBytes) ? now : null;
			} catch {
				return null;
			}
		},
		{ timeout: 60_000, interval: 300, desc: "接受后目标 docx 的字节发生变化" }
	);
	assert.ok(afterBytes.length > 0, "接受后文件不该为空");

	/*
	 * 「队列清空」与「toast 出现」是两件事：分两次等会让断言读到空州先到、
	 * toast 还没挂上的那一帧（spec/testing §4 的真实教训）。放进同一个完成条件。
	 */
	const view = await waitDocView(
		(state) =>
			state.emptyTitle !== "" &&
			state.toasts.some((text) => text.includes(`已替换「${DOCX_NAME}」正文中的 1 处文字`)),
		"接受后队列清空且 toast 说明替换了 1 处文字"
	);
	assert.ok(
		view.toasts.some((text) => text.includes(`已替换「${DOCX_NAME}」正文中的 1 处文字`)),
		`toast 应说明替换了 1 处文字：${JSON.stringify(view.toasts)}`
	);
	assert.deepEqual(await win.evaluate(() => globalThis.kami.listDocEdits()), [], "接受后建议应被删除");

	/* 解压 word/document.xml 直接看正文：文字真的被换掉了，而不只是「没报错」。 */
	const script = [
		"import json,sys,zipfile",
		'x=zipfile.ZipFile(sys.argv[1]).read("word/document.xml").decode("utf-8")',
		'print(json.dumps({"find": sys.argv[2] in x, "replace": sys.argv[3] in x}))'
	].join("\n");
	const { stdout } = await runFile(py.exe, ["-c", script, docxSeed.absPath, DOCX_FIND, DOCX_REPLACE], {
		encoding: "utf8",
		timeout: 60_000
	});
	const probed = JSON.parse(stdout.trim().split("\n").pop());
	assert.equal(probed.find, false, "替换前的文字仍在正文里");
	assert.equal(probed.replace, true, "替换后的文字没有写进正文");

	/* 版本可还原：接受前的那一版是二进制快照，逐字节还原后应等于原夹具副本。 */
	const history = await win.evaluate(() => globalThis.kami.listFileHistory());
	const file = history.files.find((entry) => entry.path === docxSeed.absPath);
	assert.ok(file, "文件历史里没有接受 docx 之前留下的版本");
	const detail = await win.evaluate(({ key }) => globalThis.kami.readFileHistory({ key }), { key: file.key });
	assert.equal(detail?.ok, true, `读版本详情失败：${JSON.stringify(detail)}`);
	const oldest = (detail.versions ?? [])[0];
	assert.ok(oldest !== undefined, "接受前没有留下版本记录");
	const restored = await win.evaluate(
		({ key, id }) => globalThis.kami.restoreFileHistory({ key, id }),
		{ key: file.key, id: oldest.id }
	);
	assert.equal(restored?.ok, true, `还原失败：${JSON.stringify(restored)}`);
	assert.deepEqual(readFileSync(docxSeed.absPath), docxSeed.originalBytes, "还原后字节不等于接受前");
});

await h.check("docx 建议：原文已变化 → 接受禁用、拒绝整条不碰文件", async () => {
	const seeded = seedDocxEdit(Date.now() + 1_000);
	/* 手动在副本尾部追加一个字节 —— zip 结构不变但字节哈希变了，正是哈希守卫的判据。 */
	const changedBytes = Buffer.concat([readFileSync(seeded.absPath), Buffer.from([0])]);
	writeFileSync(seeded.absPath, changedBytes);
	await clickReviewRefresh();

	const stale = await waitDocView(
		(state) => state.docx === true && state.stale === true,
		"docx 建议刷新后出现「原文已变化」"
	);
	assert.match(stale.staleText, /原文已变化/, `过期条文案不对：${JSON.stringify(stale.staleText)}`);
	assert.match(stale.staleText, /重新生成/, "过期条要给「重新生成」指引");
	const accept = stale.actions.find((action) => action.text.startsWith("接受替换"));
	assert.ok(accept !== undefined, "过期时仍应显示接受按钮（禁用而不是消失）");
	assert.equal(accept.disabled, true, "过期时 docx 接受按钮必须禁用");
	await h.shoot("docx-workbench-stale");

	/*
	 * 不假设「队列里只有这一条」：上一条 docx 接受用例在运行时未就绪时会 SKIP，
	 * 它种下的建议仍在队列里。这里按「拒绝前后数量减一」断言，两种环境都成立。
	 */
	const beforeReject = (await win.evaluate(() => globalThis.kami.listDocEdits())).length;
	await clickInDocCard("拒绝整条");
	await waitDocView((state) => state.confirm !== "", "docx 拒绝的二次确认条出现");
	await clickInDocCard("确认拒绝");
	await waitDocView(
		(state) => state.tabs[0]?.text === `待修订 ${beforeReject - 1}`,
		"拒绝后待修订数量减一"
	);
	assert.deepEqual(readFileSync(seeded.absPath), changedBytes, "拒绝整条不该改动文件字节");
	assert.equal(
		(await win.evaluate(() => globalThis.kami.listDocEdits())).length,
		beforeReject - 1,
		"拒绝后建议应被删除"
	);
});

/* ══════════════════════════════════════════════════════════════════════
 * docx 真实工具调用链路（#483）：模型调用 `docx_replace` → 修订模式生成建议
 * → 接受 → 保真清单逐项对比 → 二进制版本还原；关闭修订模式后跨 run 被拒绝。
 *
 * 与上面两条用例的区别是「建议从哪来」：那边用 `buildDocxProposal` 直接落种子，
 * 这里走完整的模型 → 工具 → daemon 审批路径 —— 任何一处没接上（工具没注册、
 * 修订模式没读对、参数校验写错）都只有这条能抓到。
 * ══════════════════════════════════════════════════════════════════════ */
const INSPECT_SCRIPT = join(ROOT, "tests/fixtures/docx-revision/inspect_docx.py");
const DOCX_TOOL_NAME = "季度报告工具链.docx";
const DOCX_CROSS_NAME = "跨run.docx";
let docxToolProposal;
let docxToolTarget;
let docxToolBeforeBytes;

/** 内置 python 未就绪时返回 null：真实工具调用要走引擎/运行时，没有它只能 skip。 */
async function readyPython() {
	const info = await win.evaluate(async () => {
		const snapshot = await globalThis.kami.runtimesSnapshot();
		const item = (snapshot?.items ?? []).find((x) => x.id === "python");
		return { kind: item?.status?.kind, exe: item?.executable };
	});
	return info.kind === "ready" && info.exe ? info : null;
}

/** 用夹具自带的保真清单读一份 docx（与单元测试同一份事实来源，不另写解析）。 */
async function inspectDocx(py, path) {
	const { stdout } = await runFile(py.exe, [INSPECT_SCRIPT, path], { encoding: "utf8", timeout: 60_000 });
	return JSON.parse(stdout);
}

const XLSX_INSPECT_SCRIPT = join(ROOT, "tests/fixtures/xlsx/inspect_xlsx.py");

/** 读一份 xlsx 的保真清单（条目 sha / 单元格值与样式 / 合并区域）。 */
async function inspectXlsx(py, path) {
	const { stdout } = await runFile(py.exe, [XLSX_INSPECT_SCRIPT, path], { encoding: "utf8", timeout: 60_000 });
	return JSON.parse(stdout);
}

/** 当前会话的工作目录（工作区根下按会话分的子目录），工具的相对路径以它为锚。 */
async function sessionCwd() {
	const cwd = await win.evaluate(async () => (await globalThis.kami.snapshot())?.state?.cwd ?? "");
	assert.ok(cwd !== "", "拿不到当前会话的工作目录");
	return cwd;
}

await h.check("docx 多条建议：逐条勾选，未勾选的按拒绝提示", async () => {
	const seeded = seedDocxMultiEdit(Date.now() + 2_000);
	await clickReviewRefresh();
	const view = await waitDocView(
		(state) => state.docx === true && state.docxEdits.length === 2,
		"两条 docx 建议卡渲染"
	);
	await h.waitForSettled();
	assert.equal(view.docxEdits[0].label, "第 1 处替换");
	assert.equal(view.docxEdits[0].checked, true);
	assert.equal(view.docxEdits[1].checked, true);
	assert.match(view.docxSummary, /已选 2 \/ 2 处/);
	assert.equal(view.docxDiscard, "", "全选时不该出现「未勾选」提示");
	const acceptAll = view.actions.find((action) => action.text.startsWith("接受替换"));
	assert.equal(acceptAll?.text, "接受替换（2 处）");

	await win.evaluate(() => {
		document.querySelectorAll("[data-docx-edit] input[type=checkbox]")[1].click();
	});
	const one = await waitDocView(
		(state) => state.docxEdits.length === 2 && state.docxEdits[1].checked === false,
		"取消第二处后勾选态更新"
	);
	assert.match(one.docxSummary, /已选 1 \/ 2 处/);
	assert.match(one.docxDiscard, /未勾选的 1 处会在接受时一并丢弃/);
	const acceptOne = one.actions.find((action) => action.text.startsWith("接受替换"));
	assert.equal(acceptOne?.text, "接受替换（1 处）");
	await h.waitForSettled();
	await h.shoot("docx-multi-select");

	/* 只验证 UI 选择与提示；实际写回（含只写勾选项）由单测覆盖。 */
	await win.evaluate((id) => globalThis.kami.rejectDocEdit(id), seeded.proposal.id);
});

const E2E_WORD_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

/** 造一份「标题 + 同格式跨 run 的一段」的 docx（#501）：两个 run 都没有 rPr。 */
async function makeCrossRunDocx(target) {
	const zip = new JSZip();
	zip.file("[Content_Types].xml", "<Types/>", { createFolders: false });
	zip.file(
		"word/document.xml",
		`<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="${E2E_WORD_NS}"><w:body>` +
			`<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>季度报告</w:t></w:r></w:p>` +
			`<w:p><w:r><w:t xml:space="preserve">跨 run </w:t></w:r><w:r><w:t>的文本</w:t></w:r></w:p>` +
			`</w:body></w:document>`,
		{ createFolders: false },
	);
	writeFileSync(target, await zip.generateAsync({ type: "nodebuffer" }));
}

let crossRunMergedProposal;
let crossRunMergedTarget;
let crossRunMergedBeforeBytes;

await h.check("docx v2：同格式跨 run 经真实工具调用生成建议（文件不变）", async () => {
	const cwd = await sessionCwd();
	const target = join(cwd, "同格式跨run.docx");
	await makeCrossRunDocx(target);
	const beforeBytes = readFileSync(target);
	await win.evaluate(() => globalThis.kami.setDocEditMode(true));
	await win.evaluate((text) => globalThis.kami.prompt({ text }), "docx 跨 run 成功：把那段文字合并");

	const proposal = await waitUntil(
		async () => {
			const list = await win.evaluate(() => globalThis.kami.listDocEdits());
			return list.find((item) => item.kind === "docx" && item.path === target) ?? null;
		},
		{ timeout: 90_000, interval: 500, desc: "同格式跨 run 的建议出现" }
	);
	assert.deepEqual(readFileSync(target), beforeBytes, "建议阶段不该写盘");

	const detail = await win.evaluate((id) => globalThis.kami.readDocEdit(id), proposal.id);
	assert.equal(detail.edits[0].find, "跨 run 的文本");
	assert.equal(detail.edits[0].replace, "合并后的整句");
	/* 运行时就绪时上下文应指向第 2 段、标题「季度报告」。 */
	if (detail.context !== undefined) {
		assert.equal(detail.context.paragraph, 2, "上下文段落序号不对");
		assert.equal(detail.context.heading, "季度报告", "上下文标题不对");
	}
	crossRunMergedProposal = proposal;
	crossRunMergedTarget = target;
	crossRunMergedBeforeBytes = beforeBytes;
});

await h.check("docx v2：同格式跨 run 接受后段落已合并、其余条目不变", async () => {
	const py = await readyPython();
	if (py === null) {
		h.skip(
			"docx v2：同格式跨 run 接受后段落已合并、其余条目不变",
			"Python 运行时未就绪：接受与保真断言需要内置运行时"
		);
	}
	const original = `${crossRunMergedTarget}.orig`;
	writeFileSync(original, crossRunMergedBeforeBytes);

	const accepted = await win.evaluate(
		({ id }) => globalThis.kami.applyDocEdit(id, [0]),
		{ id: crossRunMergedProposal.id }
	);
	assert.equal(accepted?.replaced, 1, `接受结果不对：${JSON.stringify(accepted)}`);

	const after = await inspectDocx(py, crossRunMergedTarget);
	const before = await inspectDocx(py, original);
	assert.ok(after.document.text.some((line) => line.includes("合并后的整句")), "合并后的整句不在正文里");
	assert.ok(!after.document.text.some((line) => line.includes("跨 run 的文本")), "旧的跨 run 文字仍在正文里");
	const changed = after.entries
		.filter((entry, index) => entry.sha256 !== before.entries[index].sha256)
		.map((entry) => entry.name);
	assert.deepEqual(changed, ["word/document.xml"], `不该改动的条目：${changed.join(", ")}`);
	assert.deepEqual(after.document.paragraph_styles, before.document.paragraph_styles, "段落样式变了");
});

await h.check("docx v2：批量建议只勾一条 → 只写回那一处", async () => {
	const py = await readyPython();
	if (py === null) {
		h.skip("docx v2：批量建议只勾一条 → 只写回那一处", "Python 运行时未就绪：接受需要内置运行时");
	}
	const seeded = seedDocxMultiEdit(Date.now() + 5_000);
	const result = await win.evaluate(
		({ id }) => globalThis.kami.applyDocEdit(id, [0]),
		{ id: seeded.proposal.id }
	);
	assert.equal(result?.replaced, 1, `只该写一处：${JSON.stringify(result)}`);
	const info = await inspectDocx(py, seeded.absPath);
	assert.ok(info.document.text.some((line) => line.includes(DOCX_REPLACE)), "勾选的那处没写回");
	assert.ok(
		info.document.text.some((line) => line.includes("以上数据未经审计。")),
		"未勾选的那处被改掉了"
	);
});

await h.check("docx v2：批量中第 2 条失败 → 整次不写盘", async () => {
	const py = await readyPython();
	if (py === null) {
		h.skip("docx v2：批量中第 2 条失败 → 整次不写盘", "Python 运行时未就绪：引擎拒绝需要内置运行时");
	}
	const absPath = join(h.WORKSPACE_DIR, "批量失败.docx");
	copyFileSync(DOCX_FIXTURE, absPath);
	const bytes = readFileSync(absPath);
	const proposal = buildDocxProposal({
		absPath,
		baseSha256: sha256Bytes(bytes),
		edits: [
			{ find: DOCX_FIND, replace: DOCX_REPLACE },
			{ find: "文档里不存在的整句", replace: "改掉" },
		],
		part: DOCX_PART_DEFAULT,
		sessionId: "sess-doc-workbench-e2e",
		toolName: "docx_replace",
		at: Date.now() + 6_000,
	});
	saveProposal(proposal, { dir: DOC_EDITS_DIR });

	let error;
	try {
		await win.evaluate(({ id }) => globalThis.kami.applyDocEdit(id, [0, 1]), { id: proposal.id });
	} catch (caught) {
		error = String(caught?.message ?? caught);
	}
	assert.ok(error !== undefined, "第 2 条失败时接受应报错");
	assert.match(error, /第 2 条/, `错误没有指明第几条：${error}`);
	assert.deepEqual(readFileSync(absPath), bytes, "整次不该写盘");
	await win.evaluate((id) => globalThis.kami.rejectDocEdit(id), proposal.id);
});

const XLSX_FIXTURE = join(ROOT, "tests/fixtures/xlsx/inline-strings.xlsx");
const XLSX_NAME = "季度表格.xlsx";

function seedXlsxEdit(at, { oldReadable = true } = {}) {
	const absPath = join(h.WORKSPACE_DIR, XLSX_NAME);
	copyFileSync(XLSX_FIXTURE, absPath);
	const bytes = readFileSync(absPath);
	const proposal = buildXlsxProposal({
		absPath,
		baseSha256: sha256Bytes(bytes),
		sheet: "数据",
		cell: "B2",
		value: "改后的表格值",
		type: "string",
		old: oldReadable ? "本季度营收" : "",
		oldReadable,
		sessionId: "sess-doc-workbench-e2e",
		toolName: "xlsx_set_cell",
		at
	});
	saveProposal(proposal, { dir: DOC_EDITS_DIR });
	return { proposal, absPath, oldReadable };
}

await h.check("xlsx 建议：显示工作表!单元格与旧值→新值，没有逐段勾选", async () => {
	const seeded = seedXlsxEdit(Date.now() + 7_000);
	await clickReviewRefresh();
	const view = await waitDocView((state) => state.xlsx === true, "xlsx 建议卡渲染");
	await h.waitForSettled();
	assert.match(view.xlsxCell, /位置：数据!B2/, `位置徽标不对：${JSON.stringify(view.xlsxCell)}`);
	assert.ok(view.xlsxBefore.includes("本季度营收"), `旧值没显示：${JSON.stringify(view.xlsxBefore)}`);
	assert.ok(view.xlsxAfter.includes("改后的表格值"), `新值没显示：${JSON.stringify(view.xlsxAfter)}`);
	assert.equal(view.xlsxOldMissing, false);
	assert.ok(view.rowStats.includes("1 处修改"), `左列应报「1 处修改」：${JSON.stringify(view.rowStats)}`);
	assert.equal(view.hasCheckbox, false, "xlsx 建议不该出现逐段勾选框");
	const accept = view.actions.find((action) => action.text.startsWith("接受修改"));
	assert.equal(accept?.text, "接受修改（1 处）");
	assert.equal(accept?.disabled, false);
	await h.shoot("xlsx-workbench-light");

	/* 旧值不可读：如实说明，不显示空块冒充旧值。 */
	await win.evaluate((id) => globalThis.kami.rejectDocEdit(id), seeded.proposal.id);
	const blind = seedXlsxEdit(Date.now() + 8_000, { oldReadable: false });
	await clickReviewRefresh();
	const noOld = await waitDocView(
		(state) => state.xlsx === true && state.xlsxOldMissing === true,
		"旧值不可读的 xlsx 建议"
	);
	assert.equal(noOld.xlsxBefore, "", "旧值不可读时不该显示旧值块");
	assert.ok(noOld.xlsxAfter.includes("改后的表格值"));
	await h.shoot("xlsx-workbench-no-old");
	await win.evaluate((id) => globalThis.kami.rejectDocEdit(id), blind.proposal.id);
});

function seedXlsxBatch(at) {
	const absPath = join(h.WORKSPACE_DIR, "批量表格.xlsx");
	copyFileSync(XLSX_FIXTURE, absPath);
	const bytes = readFileSync(absPath);
	const proposal = buildXlsxProposal({
		absPath,
		baseSha256: sha256Bytes(bytes),
		cells: [
			{ sheet: "数据", cell: "B2", value: "批量一", type: "string", old: "本季度营收", oldReadable: true },
			{ sheet: "数据", cell: "C2", value: "999", type: "number", old: "123.45", oldReadable: true },
		],
		sessionId: "sess-doc-workbench-e2e",
		toolName: "xlsx_set_cell",
		at
	});
	saveProposal(proposal, { dir: DOC_EDITS_DIR });
	return { proposal, absPath };
}

await h.check("xlsx 批量建议：逐条勾选、未勾选提示、按钮条数", async () => {
	const seeded = seedXlsxBatch(Date.now() + 9_000);
	await clickReviewRefresh();
	await waitDocView(
		(state) => state.groups.some((group) => group.name === "批量表格.xlsx"),
		"左栏列出批量 xlsx 建议"
	);
	await win.evaluate((name) => {
		const row = [...document.querySelectorAll("[data-doc-edit-entry]")].find((node) =>
			(node.getAttribute("aria-label") ?? "").startsWith(`${name}，`)
		);
		row?.click();
	}, "批量表格.xlsx");
	const view = await waitDocView(
		(state) => state.xlsx === true && state.cardName === "批量表格.xlsx" && state.xlsxEdits.length === 2,
		"批量 xlsx 建议卡渲染"
	);
	await h.waitForSettled();
	assert.equal(view.xlsxEdits[0].checked, true);
	assert.equal(view.xlsxEdits[1].checked, true);
	assert.match(view.xlsxEdits[0].label, /第 1 处：数据!B2/);
	assert.equal(view.xlsxDiscard, "", "全选时不该出现未勾选提示");
	const acceptAll = view.actions.find((action) => action.text.startsWith("接受修改"));
	assert.equal(acceptAll?.text, "接受修改（2 处）");

	await win.evaluate(() => {
		document.querySelectorAll("[data-xlsx-edit] input[type=checkbox]")[1].click();
	});
	const one = await waitDocView(
		(state) => state.xlsxEdits.length === 2 && state.xlsxEdits[1].checked === false,
		"取消第二条后勾选态更新"
	);
	assert.match(one.xlsxDiscard, /未勾选的 1 处会在接受时一并丢弃/);
	const acceptOne = one.actions.find((action) => action.text.startsWith("接受修改"));
	assert.equal(acceptOne?.text, "接受修改（1 处）");
	await h.waitForSettled();
	await h.shoot("xlsx-batch-select");
	await win.evaluate((id) => globalThis.kami.rejectDocEdit(id), seeded.proposal.id);
});

await h.check("docx 工具：模型调用在修订模式下生成建议、文件不变", async () => {
	const cwd = await sessionCwd();
	const target = join(cwd, DOCX_TOOL_NAME);
	copyFileSync(DOCX_FIXTURE, target);
	const beforeBytes = readFileSync(target);
	await win.evaluate(() => globalThis.kami.setDocEditMode(true));

	/*
	 * 走 IPC 而不是输入框：上面两条 docx 用例结束时停在审阅页，那里没有消息输入框；
	 * 这里要验证的是「模型 → 工具 → 建议」这条链，不是输入框本身（那由 #456 用例覆盖）。
	 */
	await win.evaluate((text) => globalThis.kami.prompt({ text }), "用 docx 替换把营收的说法改一下");

	const proposal = await waitUntil(
		async () => {
			const list = await win.evaluate(() => globalThis.kami.listDocEdits());
			return list.find((item) => item.kind === "docx" && item.path === target) ?? null;
		},
		{ timeout: 90_000, interval: 500, desc: "模型调用 docx_replace 后出现 docx 建议" }
	);
	assert.deepEqual(readFileSync(target), beforeBytes, "修订模式下 docx_replace 不该改动文件");

	const detail = await win.evaluate((id) => globalThis.kami.readDocEdit(id), proposal.id);
	assert.equal(detail.find, DOCX_FIND, "建议里的原文不对");
	assert.equal(detail.replace, DOCX_REPLACE, "建议里的新文字不对");
	assert.equal(detail.toolName, "docx_replace", "建议来源工具不是 docx_replace");
	assert.ok(detail.sessionId !== "", "建议没有来源会话");

	await clickReviewRefresh();
	/*
	 * 队列里可能不止这一条：接受用例在运行时未就绪时会 SKIP，它种下的
	 * 「季度报告.docx」建议仍在队列里，而右区默认选中第一条。所以先按文件名
	 * 点中工具生成的这一条，再断言右区 —— 不要假设「它就是第一条」。
	 */
	const view = await waitDocView(
		(state) => state.groups.some((group) => group.name === DOCX_TOOL_NAME),
		"左栏列出工具生成的 docx"
	);
	const rowLabel = await win.evaluate((name) => {
		const row = [...document.querySelectorAll("[data-doc-edit-entry]")].find((node) =>
			(node.getAttribute("aria-label") ?? "").startsWith(`${name}，`)
		);
		if (row === undefined) return null;
		row.click();
		return row.getAttribute("aria-label") ?? "";
	}, DOCX_TOOL_NAME);
	assert.ok(rowLabel !== null, `左栏找不到工具生成的 docx 条目：${JSON.stringify(view.groups)}`);
	assert.match(rowLabel, /1 处替换/, "该条目应报「1 处替换」");
	const selected = await waitDocView(
		(state) => state.docx === true && state.cardName === DOCX_TOOL_NAME,
		"右区切到工具生成的 docx 建议"
	);
	/* 运行时就绪时，工具生成建议会带上上下文；未就绪时（CI）如实显示不可用。 */
	if (detail.context !== undefined) {
		assert.match(selected.docxWhere, /第 \d+ 段/, `位置徽标不对：${JSON.stringify(selected.docxWhere)}`);
		assert.equal(selected.docxContextMissing, false);
	} else {
		assert.equal(selected.docxContextMissing, true);
	}
	await h.waitForSettled();
	assert.ok(selected.rowStats.includes("1 处替换"), "左列应报「1 处替换」");
	await h.shoot("docx-tool-proposal-light");
	await setTheme("dark");
	await h.waitForSettled();
	await h.shoot("docx-tool-proposal-dark");
	await setTheme("light");

	docxToolProposal = proposal;
	docxToolTarget = target;
	docxToolBeforeBytes = beforeBytes;
});

await h.check("docx 工具：接受后保真清单与版本还原", async () => {
	const py = await readyPython();
	if (py === null) {
		h.skip(
			"docx 工具：接受后保真清单与版本还原",
			"Python 运行时未就绪：接受与保真断言需要内置运行时，本机未安装时这条不跑"
		);
	}
	const target = docxToolTarget;
	assert.ok(target !== undefined, "上一条用例没有留下真实链路的建议");

	/* docx 的第二个参数是替换条目下标；这条建议只有一条 → [0]。 */
	const accepted = await win.evaluate(
		({ id }) => globalThis.kami.applyDocEdit(id, [0]),
		{ id: docxToolProposal.id }
	);
	/* 成功时返回的是写回结果（不是 `{ok:true}`）；失败会抛错、由 h.check 记为失败。 */
	assert.equal(accepted?.replaced, 1, `接受结果不对：${JSON.stringify(accepted)}`);
	assert.equal(accepted?.proposalDeleted, true, "接受后建议没有被删除");
	await waitUntil(
		async () => {
			const list = await win.evaluate(() => globalThis.kami.listDocEdits());
			return list.some((item) => item.id === docxToolProposal.id) ? null : true;
		},
		{ timeout: 60_000, interval: 300, desc: "接受后建议从队列消失" }
	);

	/* ── 保真：正文变了，其余条目与版式特征逐项不变 ───────────────────── */
	const beforeList = await inspectDocx(py, DOCX_FIXTURE);
	const afterList = await inspectDocx(py, target);
	assert.ok(
		afterList.document.text.some((line) => line.includes(DOCX_REPLACE)),
		"替换后的文字没有出现在正文里"
	);
	assert.ok(
		!afterList.document.text.some((line) => line.includes(DOCX_FIND)),
		"替换前的文字仍在正文里"
	);
	assert.deepEqual(
		afterList.entries.map((entry) => entry.name),
		beforeList.entries.map((entry) => entry.name),
		"zip 条目顺序或数量变了"
	);
	const changedEntries = afterList.entries
		.filter((entry, index) => entry.sha256 !== beforeList.entries[index].sha256)
		.map((entry) => entry.name);
	assert.deepEqual(changedEntries, ["word/document.xml"], `不该被改动的条目：${changedEntries.join(", ")}`);
	assert.deepEqual(afterList.parts, beforeList.parts, "包内结构特征（样式/编号/批注等部件存在性）变了");
	assert.deepEqual(afterList.document.paragraph_styles, beforeList.document.paragraph_styles, "段落样式变了");
	assert.equal(afterList.document.numbered_paragraphs, beforeList.document.numbered_paragraphs, "编号段落数变了");
	assert.deepEqual(afterList.document.hyperlinks, beforeList.document.hyperlinks, "超链接变了");

	/* ── 版本：接受前的那一版可逐字节还原 ─────────────────────────────── */
	const history = await win.evaluate(() => globalThis.kami.listFileHistory());
	const file = history.files.find((entry) => entry.path === target);
	assert.ok(file, "文件历史里没有接受 docx 之前留下的版本");
	const historyDetail = await win.evaluate(({ key }) => globalThis.kami.readFileHistory({ key }), { key: file.key });
	assert.equal(historyDetail?.ok, true, `读版本详情失败：${JSON.stringify(historyDetail)}`);
	const oldest = (historyDetail.versions ?? [])[0];
	assert.ok(oldest !== undefined, "接受前没有留下版本记录");
	const restored = await win.evaluate(
		({ key, id }) => globalThis.kami.restoreFileHistory({ key, id }),
		{ key: file.key, id: oldest.id }
	);
	assert.equal(restored?.ok, true, `还原失败：${JSON.stringify(restored)}`);
	assert.deepEqual(readFileSync(target), docxToolBeforeBytes, "还原后字节不等于接受前");
	const restoredList = await inspectDocx(py, target);
	assert.ok(
		restoredList.document.text.some((line) => line.includes(DOCX_FIND)),
		"还原后正文没有回到替换前的文字"
	);
});

await h.check("docx 工具：跨 run 目标被拒绝、原文件不变", async () => {
	const py = await readyPython();
	if (py === null) {
		h.skip(
			"docx 工具：跨 run 目标被拒绝、原文件不变",
			"Python 运行时未就绪：直接写回路径需要引擎，跨 run 拒绝无法验证"
		);
	}
	/* 跨 run 只在直接写回路径上判定（修订模式只存建议、不调引擎），所以要关掉开关。 */
	await win.evaluate(() => globalThis.kami.setDocEditMode(false));
	const cwd = await sessionCwd();
	const target = join(cwd, DOCX_CROSS_NAME);
	copyFileSync(DOCX_FIXTURE, target);
	const beforeBytes = readFileSync(target);
	const before = mock.requests.length;

	await win.evaluate((text) => globalThis.kami.prompt({ text }), "docx 跨 run 试试");
	/*
	 * 两条请求：第一条是模型给出工具调用，第二条带着工具结果回来。等第二条，
	 * 才能看到引擎的拒绝原文（工具结果在请求的 messages 里）。
	 */
	const afterTool = await waitUntil(
		() => (mock.requests.length >= before + 2 ? mock.requests[before + 1] : null),
		{ timeout: 90_000, interval: 500, desc: "mock 收到带 docx 工具结果的第 2 轮" }
	);
	/*
	 * 请求里带的是**完整对话历史**，`find` 会拿到最早那条工具结果（第一个用例的
	 * write 建议）。本次工具结果一定在末尾，按「最后一条 tool 消息」取。
	 */
	const toolMessages = (afterTool.body?.messages ?? []).filter((message) => message.role === "tool");
	const toolMessage = toolMessages.at(-1);
	assert.ok(toolMessage, "第 2 轮请求里没有工具结果");
	const toolText = JSON.stringify(toolMessage);
	/*
	 * 只认 cross-run 分支的专属措辞。不能用宽泛的「跨 run」：not-found 的
	 * 原文回显「找不到：跨 run 的文本」也含这几个字 —— 那样即使单 run 守卫
	 * 失效（本该判跨 run 却落到 not-found）断言照样绿，反向验证也就抓不到。
	 */
	assert.match(
		toolText,
		/cross-run|拆成了多个 run|拆在多个 run|跨 w:t/,
		`工具结果里没有跨 run 的原因：${toolText.slice(0, 400)}`
	);
	assert.doesNotMatch(toolText, /not-found|找不到目标文字/, "跨 run 被误判成了「找不到」");
	assert.match(toolText, /Word 里手动修改|Word 中手动修改/, "工具结果没有给出「在 Word 里手改」的逃生指引");
	assert.deepEqual(readFileSync(target), beforeBytes, "跨 run 被拒绝时不该改动文件字节");
	await win.evaluate(() => globalThis.kami.setDocEditMode(true));
});

/* ══════════════════════════════════════════════════════════════════════
 * docx 页眉 / 表格定位（#603）：真实工具调用带 location，审阅台显示部件与
 * 表格坐标，接受后只改目标部件；双页眉同文被拒绝。
 *
 * 夹具 b-table-header-footer.docx：页眉「内部资料 · 仅供评审」、页脚「第 1 页」、
 * 正文表格第 2 行第 1 列「营业收入」。
 * ══════════════════════════════════════════════════════════════════════ */
const DOCX_PARTS_FIXTURE = join(ROOT, "tests/fixtures/docx-revision/b-table-header-footer.docx");
const DOCX_HEADER_NAME = "页眉页脚表格.docx";
const DOCX_HEADER_FIND = "内部资料 · 仅供评审";
const DOCX_HEADER_REPLACE = "内部资料（已修订）";
const DOCX_TABLE_NAME = "表格定位.docx";
const DOCX_TABLE_FIND = "营业收入";
const DOCX_TABLE_REPLACE = "营业收入（调整后）";
let docxHeaderSeed;

/** 在审阅台左栏按文件名选中一条 docx 建议，返回右区视图。 */
async function selectDocxCard(name) {
	await clickReviewRefresh();
	await waitDocView(
		(state) => state.groups.some((group) => group.name === name),
		`左栏列出 ${name}`
	);
	const rowLabel = await win.evaluate((target) => {
		const row = [...document.querySelectorAll("[data-doc-edit-entry]")].find((node) =>
			(node.getAttribute("aria-label") ?? "").startsWith(`${target}，`)
		);
		if (row === undefined) return null;
		row.click();
		return row.getAttribute("aria-label") ?? "";
	}, name);
	assert.ok(rowLabel !== null, `左栏找不到 ${name}`);
	return waitDocView(
		(state) => state.docx === true && state.cardName === name,
		`右区切到 ${name}`
	);
}

await h.check("docx 页眉：真实工具调用带 location，审阅台显示页眉部件", async () => {
	const cwd = await sessionCwd();
	const target = join(cwd, DOCX_HEADER_NAME);
	copyFileSync(DOCX_PARTS_FIXTURE, target);
	const beforeBytes = readFileSync(target);
	await win.evaluate(() => globalThis.kami.setDocEditMode(true));
	await win.evaluate((text) => globalThis.kami.prompt({ text }), "docx 页眉 替换：把页眉里的内部资料改掉");

	const proposal = await waitUntil(
		async () => {
			const list = await win.evaluate(() => globalThis.kami.listDocEdits());
			return list.find((item) => item.kind === "docx" && item.path === target) ?? null;
		},
		{ timeout: 90_000, interval: 500, desc: "页眉建议出现" }
	);
	assert.deepEqual(readFileSync(target), beforeBytes, "建议阶段不该写盘");
	const detail = await win.evaluate((id) => globalThis.kami.readDocEdit(id), proposal.id);
	assert.equal(detail.location, "header", `建议没有记录 location：${JSON.stringify(detail)}`);
	assert.equal(detail.find, DOCX_HEADER_FIND);
	assert.equal(detail.replace, DOCX_HEADER_REPLACE);

	const view = await selectDocxCard(DOCX_HEADER_NAME);
	assert.match(view.docxPart, /目标部件：页眉/, `部件标签不对：${JSON.stringify(view.docxPart)}`);
	assert.doesNotMatch(view.docxPart, /正文/, "页眉建议不该显示成正文");
	if (detail.part === "word/header1.xml") {
		assert.equal(view.docxPart, "目标部件：页眉 1", "页眉部件号没有带到界面上");
	}
	if (detail.context !== undefined) {
		assert.match(view.docxWhere, /第 \d+ 段/, `页眉位置徽标不对：${JSON.stringify(view.docxWhere)}`);
	}
	await h.waitForSettled();
	await h.shoot("docx-header-proposal");

	docxHeaderSeed = { proposal, target, beforeBytes };
});

await h.check("docx 页眉：接受只改页眉，正文与页脚不变，版本可还原", async () => {
	const py = await readyPython();
	if (py === null) {
		h.skip(
			"docx 页眉：接受只改页眉，正文与页脚不变，版本可还原",
			"Python 运行时未就绪：接受与保真断言需要内置运行时"
		);
	}
	const { proposal, target, beforeBytes } = docxHeaderSeed;
	const accepted = await win.evaluate(
		({ id }) => globalThis.kami.applyDocEdit(id, [0]),
		{ id: proposal.id }
	);
	assert.equal(accepted?.replaced, 1, `接受结果不对：${JSON.stringify(accepted)}`);
	assert.equal(accepted?.proposalDeleted, true, "接受后建议没有被删除");

	const before = await inspectDocx(py, DOCX_PARTS_FIXTURE);
	const after = await inspectDocx(py, target);
	assert.equal(after.header_footer.headers[0].text, DOCX_HEADER_REPLACE, "页眉文字没有变化");
	assert.equal(
		after.header_footer.footers[0].text,
		before.header_footer.footers[0].text,
		"页脚被误改了"
	);
	assert.deepEqual(after.document.text, before.document.text, "正文被误改了");
	const changedEntries = after.entries
		.filter((entry, index) => entry.sha256 !== before.entries[index].sha256)
		.map((entry) => entry.name);
	assert.deepEqual(changedEntries, ["word/header1.xml"], `不该被改动的条目：${changedEntries.join(", ")}`);

	const history = await win.evaluate(() => globalThis.kami.listFileHistory());
	const file = history.files.find((entry) => entry.path === target);
	assert.ok(file, "文件历史里没有接受页眉建议之前的版本");
	const historyDetail = await win.evaluate(
		({ key }) => globalThis.kami.readFileHistory({ key }),
		{ key: file.key }
	);
	const oldest = (historyDetail?.versions ?? [])[0];
	assert.ok(oldest !== undefined, "接受前没有留下版本记录");
	const restored = await win.evaluate(
		({ key, id }) => globalThis.kami.restoreFileHistory({ key, id }),
		{ key: file.key, id: oldest.id }
	);
	assert.equal(restored?.ok, true, `还原失败：${JSON.stringify(restored)}`);
	assert.deepEqual(readFileSync(target), beforeBytes, "还原后字节不等于接受前");
	const restoredList = await inspectDocx(py, target);
	assert.equal(restoredList.header_footer.headers[0].text, DOCX_HEADER_FIND, "还原后页眉没有回到原文字");
});

await h.check("docx 表格：建议显示表格行列，接受只改目标单元格", async () => {
	const cwd = await sessionCwd();
	const target = join(cwd, DOCX_TABLE_NAME);
	copyFileSync(DOCX_PARTS_FIXTURE, target);
	const beforeBytes = readFileSync(target);
	await win.evaluate(() => globalThis.kami.setDocEditMode(true));
	await win.evaluate((text) => globalThis.kami.prompt({ text }), "docx 表格 替换：把营业收入改成调整后的说法");

	const proposal = await waitUntil(
		async () => {
			const list = await win.evaluate(() => globalThis.kami.listDocEdits());
			return list.find((item) => item.kind === "docx" && item.path === target) ?? null;
		},
		{ timeout: 90_000, interval: 500, desc: "表格建议出现" }
	);
	assert.deepEqual(readFileSync(target), beforeBytes, "建议阶段不该写盘");
	const detail = await win.evaluate((id) => globalThis.kami.readDocEdit(id), proposal.id);
	assert.equal(detail.find, DOCX_TABLE_FIND);
	if (detail.context?.table === undefined) {
		h.skip(
			"docx 表格：建议显示表格行列，接受只改目标单元格",
			"Python 运行时未就绪：表格坐标与接受都需要引擎 inspect"
		);
	}
	assert.deepEqual(
		detail.context.table,
		{ index: 1, row: 2, column: 1 },
		`表格坐标不对：${JSON.stringify(detail.context.table)}`
	);
	const view = await selectDocxCard(DOCX_TABLE_NAME);
	assert.match(
		view.docxWhere,
		/第 1 张表 · 2 行 1 列/,
		`表格位置徽标不对：${JSON.stringify(view.docxWhere)}`
	);
	await h.waitForSettled();
	await h.shoot("docx-table-proposal");

	const py = await readyPython();
	if (py === null) {
		h.skip(
			"docx 表格：建议显示表格行列，接受只改目标单元格",
			"Python 运行时未就绪：接受与保真断言需要内置运行时"
		);
	}
	const accepted = await win.evaluate(
		({ id }) => globalThis.kami.applyDocEdit(id, [0]),
		{ id: proposal.id }
	);
	assert.equal(accepted?.replaced, 1, `接受结果不对：${JSON.stringify(accepted)}`);

	const before = await inspectDocx(py, DOCX_PARTS_FIXTURE);
	const after = await inspectDocx(py, target);
	assert.equal(after.document.table_text[1][0], DOCX_TABLE_REPLACE, "目标单元格文字没有变化");
	assert.deepEqual(
		after.document.table_text.map((row) => row.length),
		before.document.table_text.map((row) => row.length),
		"表格行列结构变了"
	);
	assert.deepEqual(after.header_footer, before.header_footer, "页眉页脚被误改了");
	const changedEntries = after.entries
		.filter((entry, index) => entry.sha256 !== before.entries[index].sha256)
		.map((entry) => entry.name);
	assert.deepEqual(changedEntries, ["word/document.xml"], `不该被改动的条目：${changedEntries.join(", ")}`);
});

await h.check("docx 双页眉：同一句话命中两个页眉 → 拒绝且文件不变", async () => {
	const py = await readyPython();
	if (py === null) {
		h.skip(
			"docx 双页眉：同一句话命中两个页眉 → 拒绝且文件不变",
			"Python 运行时未就绪：直接写回路径需要引擎"
		);
	}
	const cwd = await sessionCwd();
	const target = join(cwd, "双页眉.docx");
	const zip = await JSZip.loadAsync(readFileSync(DOCX_PARTS_FIXTURE));
	const header = await zip.file("word/header1.xml").async("string");
	zip.file("word/header2.xml", header, { createFolders: false });
	const rels = await zip.file("word/_rels/document.xml.rels").async("string");
	zip.file(
		"word/_rels/document.xml.rels",
		rels.replace(
			"</Relationships>",
			'<Relationship Id="rIdHdr2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header2.xml"/></Relationships>'
		),
		{ createFolders: false }
	);
	writeFileSync(target, await zip.generateAsync({ type: "nodebuffer" }));
	const beforeBytes = readFileSync(target);
	await win.evaluate(() => globalThis.kami.setDocEditMode(false));
	const before = mock.requests.length;
	await win.evaluate((text) => globalThis.kami.prompt({ text }), "docx 双页眉 试试");

	const afterTool = await waitUntil(
		() => (mock.requests.length >= before + 2 ? mock.requests[before + 1] : null),
		{ timeout: 90_000, interval: 500, desc: "mock 收到带双页眉工具结果的第 2 轮" }
	);
	const toolMessage = (afterTool.body?.messages ?? [])
		.filter((message) => message.role === "tool")
		.at(-1);
	assert.ok(toolMessage, "第 2 轮请求里没有工具结果");
	const toolText = JSON.stringify(toolMessage);
	assert.match(toolText, /multiple-matches|多个页眉/, `拒绝原因不对：${toolText.slice(0, 400)}`);
	assert.deepEqual(readFileSync(target), beforeBytes, "双页眉被拒绝时不该改动文件");
	await win.evaluate(() => globalThis.kami.setDocEditMode(true));
});

let xlsxToolProposal;
let xlsxToolTarget;
let xlsxToolBefore;

await h.check("xlsx v1：模型调用 xlsx_set_cell 生成建议（文件不变）", async () => {
	const cwd = await sessionCwd();
	const target = join(cwd, "季度表格工具链.xlsx");
	copyFileSync(XLSX_FIXTURE, target);
	const before = readFileSync(target);
	writeFileSync(`${target}.orig`, before);
	await win.evaluate(() => globalThis.kami.setDocEditMode(true));
	await win.evaluate((text) => globalThis.kami.prompt({ text }), "xlsx 修改 B2 的值");

	const proposal = await waitUntil(
		async () => {
			const list = await win.evaluate(() => globalThis.kami.listDocEdits());
			return list.find((item) => item.kind === "xlsx" && item.path === target) ?? null;
		},
		{ timeout: 90_000, interval: 500, desc: "xlsx 建议出现" }
	);
	assert.deepEqual(readFileSync(target), before, "建议阶段不该写盘");

	const detail = await win.evaluate((id) => globalThis.kami.readDocEdit(id), proposal.id);
	assert.equal(detail.sheet, "数据");
	assert.equal(detail.cell, "B2");
	assert.equal(detail.value, "工具链改后的值");
	if (detail.oldReadable === true) {
		assert.equal(detail.old, "本季度营收", "旧值应读到 B2 的原文");
	}

	await clickReviewRefresh();
	await waitDocView(
		(state) => state.groups.some((group) => group.name === "季度表格工具链.xlsx"),
		"左栏列出工具生成的 xlsx 建议"
	);
	const clicked = await win.evaluate((name) => {
		const row = [...document.querySelectorAll("[data-doc-edit-entry]")].find((node) =>
			(node.getAttribute("aria-label") ?? "").startsWith(`${name}，`)
		);
		if (row === undefined) return false;
		row.click();
		return true;
	}, "季度表格工具链.xlsx");
	assert.equal(clicked, true, "左栏找不到工具生成的 xlsx 建议");
	const view = await waitDocView(
		(state) => state.xlsx === true && state.cardName === "季度表格工具链.xlsx",
		"工作台显示 xlsx 建议"
	);
	assert.match(view.xlsxCell, /数据!B2/, `位置徽标不对：${JSON.stringify(view.xlsxCell)}`);
	assert.ok(view.xlsxAfter.includes("工具链改后的值"), "新值没显示");
	await h.shoot("xlsx-tool-proposal");

	xlsxToolProposal = proposal;
	xlsxToolTarget = target;
	xlsxToolBefore = before;
});

await h.check("xlsx v1：接受后单元格已改、其它格子与样式不变、版本可还原", async () => {
	const py = await readyPython();
	if (py === null) {
		h.skip(
			"xlsx v1：接受后单元格已改、其它格子与样式不变、版本可还原",
			"Python 运行时未就绪：接受与保真断言需要内置运行时"
		);
	}
	/* xlsx 的第二个参数是条目下标；这条建议只有一条 → [0]。 */
	const accepted = await win.evaluate(
		({ id }) => globalThis.kami.applyDocEdit(id, [0]),
		{ id: xlsxToolProposal.id }
	);
	assert.equal(accepted?.proposalDeleted, true, `接受结果不对：${JSON.stringify(accepted)}`);

	const after = await inspectXlsx(py, xlsxToolTarget);
	const before = await inspectXlsx(py, `${xlsxToolTarget}.orig`);
	const cellOf = (report, ref) => report.sheets["数据"].cells.find((cell) => cell.ref === ref);
	assert.equal(cellOf(after, "B2").value, "工具链改后的值", "B2 没被改");
	assert.equal(cellOf(after, "A2").value, "本季度营收", "A2 不该被动");
	assert.equal(cellOf(after, "C2").style, "2", "C2 的数字样式丢了");
	assert.equal(cellOf(after, "C2").value, "123.45", "C2 的值不该被动");
	assert.equal(cellOf(after, "D2").kind, "formula", "公式单元格不该被动");
	const changed = after.entries
		.filter((entry, index) => entry.sha256 !== before.entries[index].sha256)
		.map((entry) => entry.name);
	assert.deepEqual(changed, ["xl/worksheets/sheet1.xml"], `不该改动的条目：${changed.join(", ")}`);

	const history = await win.evaluate(() => globalThis.kami.listFileHistory());
	const file = history.files.find((entry) => entry.path === xlsxToolTarget);
	assert.ok(file, "文件历史里没有接受 xlsx 之前留下的版本");
	const versionDetail = await win.evaluate(({ key }) => globalThis.kami.readFileHistory({ key }), { key: file.key });
	const oldest = (versionDetail.versions ?? [])[0];
	assert.ok(oldest !== undefined, "接受前没有留下版本记录");
	const restored = await win.evaluate(
		({ key, id }) => globalThis.kami.restoreFileHistory({ key, id }),
		{ key: file.key, id: oldest.id }
	);
	assert.equal(restored?.ok, true, `还原失败：${JSON.stringify(restored)}`);
	assert.deepEqual(readFileSync(xlsxToolTarget), xlsxToolBefore, "还原后字节不等于接受前");
});

await h.check("xlsx v1：直接写回遇到公式单元格 → 拒绝、原文件不变", async () => {
	const py = await readyPython();
	if (py === null) {
		h.skip("xlsx v1：直接写回遇到公式单元格 → 拒绝、原文件不变", "Python 运行时未就绪：引擎拒绝需要内置运行时");
	}
	await win.evaluate(() => globalThis.kami.setDocEditMode(false));
	const cwd = await sessionCwd();
	const target = join(cwd, "表格公式.xlsx");
	copyFileSync(XLSX_FIXTURE, target);
	const before = readFileSync(target);
	const base = mock.requests.length;

	await win.evaluate((text) => globalThis.kami.prompt({ text }), "xlsx 公式：把 D2 改成值");
	const second = await waitUntil(
		() => (mock.requests.length >= base + 2 ? mock.requests[base + 1] : null),
		{ timeout: 90_000, interval: 500, desc: "mock 收到带 xlsx 工具结果的第 2 轮" }
	);
	const toolMessages = (second.body?.messages ?? []).filter((message) => message.role === "tool");
	const toolText = JSON.stringify(toolMessages.at(-1));
	assert.match(toolText, /formula-cell|公式单元格/, `工具结果里没有公式拒绝：${toolText.slice(0, 400)}`);
	assert.match(toolText, /先在 Excel 里处理/, "拒绝没有给出「先在 Excel 里处理」的指引");
	assert.deepEqual(readFileSync(target), before, "公式拒绝时不该改动文件");
	await win.evaluate(() => globalThis.kami.setDocEditMode(true));
});

let xlsxBatchProposal;
let xlsxBatchTarget;
let xlsxBatchBefore;

await h.check("xlsx 批量：模型调用多条生成建议，勾选态可调（文件不变）", async () => {
	const cwd = await sessionCwd();
	const target = join(cwd, "批量工具链.xlsx");
	copyFileSync(XLSX_FIXTURE, target);
	const before = readFileSync(target);
	writeFileSync(`${target}.orig`, before);
	await win.evaluate(() => globalThis.kami.setDocEditMode(true));
	await win.evaluate((text) => globalThis.kami.prompt({ text }), "xlsx 批量修改 B2 与 C2");

	const proposal = await waitUntil(
		async () => {
			const list = await win.evaluate(() => globalThis.kami.listDocEdits());
			return list.find((item) => item.kind === "xlsx" && item.path === target) ?? null;
		},
		{ timeout: 90_000, interval: 500, desc: "批量 xlsx 建议出现" }
	);
	assert.deepEqual(readFileSync(target), before, "建议阶段不该写盘");
	const detail = await win.evaluate((id) => globalThis.kami.readDocEdit(id), proposal.id);
	assert.equal(detail.cells.length, 2);
	assert.equal(detail.cells[0].cell, "B2");
	assert.equal(detail.cells[1].cell, "C2");
	assert.equal(detail.cells[1].type, "number");

	await clickReviewRefresh();
	await waitDocView(
		(state) => state.groups.some((group) => group.name === "批量工具链.xlsx"),
		"左栏列出批量建议"
	);
	await win.evaluate((name) => {
		const row = [...document.querySelectorAll("[data-doc-edit-entry]")].find((node) =>
			(node.getAttribute("aria-label") ?? "").startsWith(`${name}，`)
		);
		row?.click();
	}, "批量工具链.xlsx");
	const view = await waitDocView(
		(state) => state.xlsx === true && state.cardName === "批量工具链.xlsx" && state.xlsxEdits.length === 2,
		"批量建议卡渲染"
	);
	assert.equal(view.actions.find((action) => action.text.startsWith("接受修改"))?.text, "接受修改（2 处）");
	await win.evaluate(() => {
		document.querySelectorAll("[data-xlsx-edit] input[type=checkbox]")[1].click();
	});
	const one = await waitDocView(
		(state) => state.xlsxEdits.length === 2 && state.xlsxEdits[1].checked === false,
		"取消第二条后勾选态更新"
	);
	assert.equal(one.actions.find((action) => action.text.startsWith("接受修改"))?.text, "接受修改（1 处）");
	assert.match(one.xlsxDiscard, /未勾选的 1 处/);
	await h.waitForSettled();
	await h.shoot("xlsx-batch-tool-proposal");

	xlsxBatchProposal = proposal;
	xlsxBatchTarget = target;
	xlsxBatchBefore = before;
});

await h.check("xlsx 批量：只勾一条接受 → 只有那一处变化、版本可还原", async () => {
	const py = await readyPython();
	if (py === null) {
		h.skip(
			"xlsx 批量：只勾一条接受 → 只有那一处变化、版本可还原",
			"Python 运行时未就绪：接受与保真断言需要内置运行时"
		);
	}
	const accepted = await win.evaluate(
		({ id }) => globalThis.kami.applyDocEdit(id, [0]),
		{ id: xlsxBatchProposal.id }
	);
	assert.equal(accepted?.proposalDeleted, true, `接受结果不对：${JSON.stringify(accepted)}`);

	const after = await inspectXlsx(py, xlsxBatchTarget);
	const before = await inspectXlsx(py, `${xlsxBatchTarget}.orig`);
	const cellOf = (report, ref) => report.sheets["数据"].cells.find((cell) => cell.ref === ref);
	assert.equal(cellOf(after, "B2").value, "批量工具链一", "勾选的 B2 没写回");
	assert.equal(cellOf(after, "C2").value, "123.45", "未勾选的 C2 不该被改");
	assert.equal(cellOf(after, "C2").style, "2", "C2 的数字样式丢了");
	const changed = after.entries
		.filter((entry, index) => entry.sha256 !== before.entries[index].sha256)
		.map((entry) => entry.name);
	assert.deepEqual(changed, ["xl/worksheets/sheet1.xml"], `不该改动的条目：${changed.join(", ")}`);

	const history = await win.evaluate(() => globalThis.kami.listFileHistory());
	const file = history.files.find((entry) => entry.path === xlsxBatchTarget);
	assert.ok(file, "文件历史里没有接受之前留下的版本");
	const versionDetail = await win.evaluate(({ key }) => globalThis.kami.readFileHistory({ key }), { key: file.key });
	const oldest = (versionDetail.versions ?? [])[0];
	const restored = await win.evaluate(
		({ key, id }) => globalThis.kami.restoreFileHistory({ key, id }),
		{ key: file.key, id: oldest.id }
	);
	assert.equal(restored?.ok, true, `还原失败：${JSON.stringify(restored)}`);
	assert.deepEqual(readFileSync(xlsxBatchTarget), xlsxBatchBefore, "还原后字节不等于接受前");
});

await h.check("xlsx 批量：第 2 条公式 → 整次不写、错误指明第 2 条", async () => {
	const py = await readyPython();
	if (py === null) {
		h.skip("xlsx 批量：第 2 条公式 → 整次不写、错误指明第 2 条", "Python 运行时未就绪：引擎拒绝需要内置运行时");
	}
	await win.evaluate(() => globalThis.kami.setDocEditMode(false));
	const cwd = await sessionCwd();
	const target = join(cwd, "批量公式.xlsx");
	copyFileSync(XLSX_FIXTURE, target);
	const before = readFileSync(target);
	const base = mock.requests.length;

	await win.evaluate((text) => globalThis.kami.prompt({ text }), "xlsx 批量公式：改 B2 与 D2");
	const second = await waitUntil(
		() => (mock.requests.length >= base + 2 ? mock.requests[base + 1] : null),
		{ timeout: 90_000, interval: 500, desc: "mock 收到带批量工具结果的第 2 轮" }
	);
	const toolMessages = (second.body?.messages ?? []).filter((message) => message.role === "tool");
	const toolText = JSON.stringify(toolMessages.at(-1));
	assert.match(toolText, /formula-cell|公式单元格/, `工具结果里没有公式拒绝：${toolText.slice(0, 400)}`);
	assert.match(toolText, /第 2 条/, "拒绝没有指明第几条");
	assert.deepEqual(readFileSync(target), before, "整次不该写盘");
	await win.evaluate(() => globalThis.kami.setDocEditMode(true));
});

/* ══════════════════════════════════════════════════════════════════════
 * xlsx 行列编辑（#540 / #541 / #542）：真实工具调用 → 操作型建议 → 工作台接受
 * → 行号与单元格引用平移 → 版本还原；结构复杂的表直接拒绝且文件字节不变。
 *
 * 夹具用 data-table.xlsx（纯数据表，5 行），复杂表用 inline-strings.xlsx
 * （公式 + 合并）—— 后者是引擎明确拒绝的形态，不需要另造。
 * ══════════════════════════════════════════════════════════════════════ */
const DATA_TABLE_FIXTURE = join(ROOT, "tests/fixtures/xlsx/data-table.xlsx");
const ADD_ROW_NAME = "行编辑工具链.xlsx";
let rowEditTarget;
let rowEditBefore;

await h.check("xlsx 行编辑：模型调用生成操作型建议（文件不变）", async () => {
	const cwd = await sessionCwd();
	const target = join(cwd, ADD_ROW_NAME);
	copyFileSync(DATA_TABLE_FIXTURE, target);
	const before = readFileSync(target);
	await win.evaluate(() => globalThis.kami.setDocEditMode(true));
	await win.evaluate((text) => globalThis.kami.prompt({ text }), "xlsx 行插入：在第 2 行前插一行");

	const proposal = await waitUntil(
		async () => {
			const list = await win.evaluate(() => globalThis.kami.listDocEdits());
			return list.find((item) => item.kind === "xlsx" && item.path === target) ?? null;
		},
		{ timeout: 90_000, interval: 500, desc: "行列操作建议出现" }
	);
	assert.deepEqual(readFileSync(target), before, "建议阶段不该写盘");

	const detail = await win.evaluate((id) => globalThis.kami.readDocEdit(id), proposal.id);
	assert.equal(detail.op, "insert-row", `建议形态不对：${JSON.stringify(detail)}`);
	assert.equal(detail.sheet, "数据");
	assert.equal(detail.row, 2);

	await clickReviewRefresh();
	await waitDocView(
		(state) => state.groups.some((group) => group.name === ADD_ROW_NAME),
		"左栏列出操作型建议"
	);
	const clicked = await win.evaluate((name) => {
		const row = [...document.querySelectorAll("[data-doc-edit-entry]")].find((node) =>
			(node.getAttribute("aria-label") ?? "").startsWith(`${name}，`)
		);
		if (row === undefined) return false;
		row.click();
		return true;
	}, ADD_ROW_NAME);
	assert.equal(clicked, true, "左栏找不到操作型建议");
	const view = await waitDocView(
		(state) => state.xlsx === true && state.cardName === ADD_ROW_NAME && state.xlsxRowOp !== "",
		"右区显示操作与行号"
	);
	await h.waitForSettled();
	assert.equal(view.xlsxRowOp, "insert-row");
	assert.match(view.xlsxRowWhere, /数据/, `位置没显示工作表：${JSON.stringify(view.xlsxRowWhere)}`);
	assert.match(view.xlsxRowWhere, /第 2 行/, `位置没显示行号：${JSON.stringify(view.xlsxRowWhere)}`);
	assert.match(view.xlsxRowText, /在第 2 行前插入一行/, `操作自述不对：${JSON.stringify(view.xlsxRowText)}`);
	assert.match(view.xlsxRowNote, /一起平移/, "缺少平移说明");
	assert.equal(view.hasCheckbox, false, "行列操作不该出现逐条勾选");
	const accept = view.actions.find((action) => action.text === "接受操作");
	assert.ok(accept !== undefined, `接受按钮文案不对：${JSON.stringify(view.actions)}`);
	assert.equal(accept.disabled, false, "未过期时接受操作应可用");
	/* 左列报结构修改，而不是编一个单元格条数。 */
	assert.ok(view.rowStats.includes("1 处结构修改"), `左列统计不对：${JSON.stringify(view.rowStats)}`);
	await h.shoot("xlsx-row-proposal");

	rowEditTarget = target;
	rowEditBefore = before;
});

await h.check("xlsx 行编辑：接受后行与引用平移、其余条目不变、版本可还原", async () => {
	const py = await readyPython();
	if (py === null) {
		h.skip(
			"xlsx 行编辑：接受后行与引用平移、其余条目不变、版本可还原",
			"Python 运行时未就绪：接受与保真断言需要内置运行时"
		);
	}
	await clickInDocCard("接受操作");
	await waitDocView(
		(state) => state.toasts.some((text) => text.includes("第 2 行前插入一行") && text.includes("5 → 6")),
		"接受后 toast 报操作与行数变化"
	);

	const after = await inspectXlsx(py, rowEditTarget);
	const base = await inspectXlsx(py, DATA_TABLE_FIXTURE);
	const cellOf = (report, ref) => report.sheets["数据"].cells.find((cell) => cell.ref === ref);
	/* 第 2 行前插入空行：原 A2「本季度」→ A3，A5「备注」→ A6，新 A2 为空。 */
	assert.equal(cellOf(after, "A2"), undefined, "插入行后 A2 应为空");
	assert.equal(cellOf(after, "A3").value, "本季度", "原第 2 行没有平移到第 3 行");
	assert.equal(cellOf(after, "A4").value, "上季度", "原第 3 行没有平移到第 4 行");
	assert.equal(cellOf(after, "A6").value, "备注", "末行没有平移");
	assert.equal(cellOf(after, "B5").value, "200", "数字单元格没有一起平移");
	const changed = after.entries
		.filter((entry, index) => entry.sha256 !== base.entries[index].sha256)
		.map((entry) => entry.name);
	assert.deepEqual(changed, ["xl/worksheets/sheet1.xml"], `不该改动的条目：${changed.join(", ")}`);

	const history = await win.evaluate(() => globalThis.kami.listFileHistory());
	const file = history.files.find((entry) => entry.path === rowEditTarget);
	assert.ok(file, "文件历史里没有接受行编辑之前留下的版本");
	const versionDetail = await win.evaluate(({ key }) => globalThis.kami.readFileHistory({ key }), { key: file.key });
	const oldest = (versionDetail.versions ?? [])[0];
	assert.ok(oldest !== undefined, "接受前没有留下版本记录");
	const restored = await win.evaluate(
		({ key, id }) => globalThis.kami.restoreFileHistory({ key, id }),
		{ key: file.key, id: oldest.id }
	);
	assert.equal(restored?.ok, true, `还原失败：${JSON.stringify(restored)}`);
	assert.deepEqual(readFileSync(rowEditTarget), rowEditBefore, "还原后字节不等于接受前");
});

await h.check("xlsx 行编辑：复杂结构直接拒绝、文件字节不变", async () => {
	const py = await readyPython();
	if (py === null) {
		h.skip("xlsx 行编辑：复杂结构直接拒绝、文件字节不变", "Python 运行时未就绪：引擎拒绝需要内置运行时");
	}
	await win.evaluate(() => globalThis.kami.setDocEditMode(false));
	const cwd = await sessionCwd();
	const target = join(cwd, "行复杂.xlsx");
	copyFileSync(XLSX_FIXTURE, target);
	const before = readFileSync(target);
	const base = mock.requests.length;

	await win.evaluate((text) => globalThis.kami.prompt({ text }), "xlsx 行复杂：删除第 2 行");
	const second = await waitUntil(
		() => (mock.requests.length >= base + 2 ? mock.requests[base + 1] : null),
		{ timeout: 90_000, interval: 500, desc: "mock 收到带行编辑工具结果的第 2 轮" }
	);
	const toolMessages = (second.body?.messages ?? []).filter((message) => message.role === "tool");
	const toolText = JSON.stringify(toolMessages.at(-1));
	assert.match(toolText, /unsupported-structure|结构不受支持/, `工具结果里没有结构拒绝：${toolText.slice(0, 400)}`);
	assert.match(toolText, /先在 Excel 里处理/, "拒绝没有给出「先在 Excel 里处理」的指引");
	assert.deepEqual(readFileSync(target), before, "结构拒绝时不该改动文件");
	await win.evaluate(() => globalThis.kami.setDocEditMode(true));
});

/* ══════════════════════════════════════════════════════════════════════
 * pptx 文本修订（#559 / #560 / #561）：真实工具调用 → kind:"pptx" 建议 →
 * 工作台页码与前后对照 → 接受 → 只改目标页、其余 zip 条目不变 → 版本还原；
 * 跨 run 在直接写回时被拒绝且文件字节不变。
 * ══════════════════════════════════════════════════════════════════════ */
const PPTX_FIXTURE = join(ROOT, "tests/fixtures/pptx/text-basic.pptx");
const PPTX_INSPECT_SCRIPT = join(ROOT, "tests/fixtures/pptx/inspect_pptx.py");
const PPTX_NAME = "演示稿工具链.pptx";
const PPTX_FIND = "本季度营收增长";
const PPTX_REPLACE = "本季度净收入增长";
let pptxTarget;
let pptxBeforeBytes;

/** 读一份 pptx 的保真清单（zip sha + 每页 a:t 文本）。 */
async function inspectPptx(py, path) {
	const { stdout } = await runFile(py.exe, [PPTX_INSPECT_SCRIPT, path], { encoding: "utf8", timeout: 60_000 });
	return JSON.parse(stdout);
}

await h.check("pptx：模型调用生成建议（文件不变，页码与前后文字可读）", async () => {
	const cwd = await sessionCwd();
	const target = join(cwd, PPTX_NAME);
	copyFileSync(PPTX_FIXTURE, target);
	const before = readFileSync(target);
	await win.evaluate(() => globalThis.kami.setDocEditMode(true));
	await win.evaluate((text) => globalThis.kami.prompt({ text }), "pptx 替换：把第 1 页的营收说法改一下");

	const proposal = await waitUntil(
		async () => {
			const list = await win.evaluate(() => globalThis.kami.listDocEdits());
			return list.find((item) => item.kind === "pptx" && item.path === target) ?? null;
		},
		{ timeout: 90_000, interval: 500, desc: "pptx 建议出现" }
	);
	assert.deepEqual(readFileSync(target), before, "建议阶段不该写盘");

	const detail = await win.evaluate((id) => globalThis.kami.readDocEdit(id), proposal.id);
	assert.equal(detail.kind, "pptx");
	assert.equal(detail.slide, 1);
	assert.equal(detail.find, PPTX_FIND);
	assert.equal(detail.replace, PPTX_REPLACE);

	await clickReviewRefresh();
	await waitDocView(
		(state) => state.groups.some((group) => group.name === PPTX_NAME),
		"左栏列出 pptx 建议"
	);
	const clicked = await win.evaluate((name) => {
		const row = [...document.querySelectorAll("[data-doc-edit-entry]")].find((node) =>
			(node.getAttribute("aria-label") ?? "").startsWith(`${name}，`)
		);
		if (row === undefined) return false;
		row.click();
		return true;
	}, PPTX_NAME);
	assert.equal(clicked, true, "左栏找不到 pptx 建议");
	const view = await waitDocView(
		(state) => state.pptx === true && state.cardName === PPTX_NAME,
		"右区显示 pptx 建议"
	);
	await h.waitForSettled();
	assert.match(view.pptxSlide, /第 1 页/, `页码没显示：${JSON.stringify(view.pptxSlide)}`);
	assert.ok(view.pptxBefore.includes(PPTX_FIND), `替换前没有旧文字：${JSON.stringify(view.pptxBefore)}`);
	assert.ok(view.pptxAfter.includes(PPTX_REPLACE), `替换后没有新文字：${JSON.stringify(view.pptxAfter)}`);
	assert.match(view.pptxNote, /其余幻灯片/, "缺少「其余幻灯片不变」的说明");
	assert.equal(view.hasCheckbox, false, "pptx 建议不该出现逐段勾选框");
	assert.ok(view.rowStats.includes("1 处替换"), `左列统计不对：${JSON.stringify(view.rowStats)}`);
	const accept = view.actions.find((action) => action.text === "接受替换（1 处）");
	assert.ok(accept !== undefined, `接受按钮文案不对：${JSON.stringify(view.actions)}`);
	assert.equal(accept.disabled, false);
	await h.shoot("pptx-workbench-light");

	pptxTarget = target;
	pptxBeforeBytes = before;
});

await h.check("pptx：接受后只改目标页、其余条目不变、版本可还原", async () => {
	const py = await readyPython();
	if (py === null) {
		h.skip("pptx：接受后只改目标页、其余条目不变、版本可还原", "Python 运行时未就绪：接受与保真断言需要内置运行时");
	}
	await clickInDocCard("接受替换（1 处）");
	await waitDocView(
		(state) => state.toasts.some((text) => text.includes(`已替换「${PPTX_NAME}」第 1 页的 1 处文字`)),
		"接受后 toast 报页码与替换处数"
	);

	const after = await inspectPptx(py, pptxTarget);
	const base = await inspectPptx(py, PPTX_FIXTURE);
	assert.ok(after.slides["ppt/slides/slide1.xml"].includes(PPTX_REPLACE), "第 1 页没有替换后的文字");
	assert.ok(!after.slides["ppt/slides/slide1.xml"].includes(PPTX_FIND), "第 1 页仍留着旧文字");
	/* 第 2 页里也有同样的原文，但它不该被动。 */
	assert.ok(after.slides["ppt/slides/slide2.xml"].includes(PPTX_FIND), "第 2 页被误改了");
	const changed = after.entries
		.filter((entry, index) => entry.sha256 !== base.entries[index].sha256)
		.map((entry) => entry.name);
	assert.deepEqual(changed, ["ppt/slides/slide1.xml"], `不该改动的条目：${changed.join(", ")}`);

	const history = await win.evaluate(() => globalThis.kami.listFileHistory());
	const file = history.files.find((entry) => entry.path === pptxTarget);
	assert.ok(file, "文件历史里没有接受 pptx 之前留下的版本");
	const detail = await win.evaluate(({ key }) => globalThis.kami.readFileHistory({ key }), { key: file.key });
	const oldest = (detail.versions ?? [])[0];
	assert.ok(oldest !== undefined, "接受前没有留下版本记录");
	const restored = await win.evaluate(
		({ key, id }) => globalThis.kami.restoreFileHistory({ key, id }),
		{ key: file.key, id: oldest.id }
	);
	assert.equal(restored?.ok, true, `还原失败：${JSON.stringify(restored)}`);
	assert.deepEqual(readFileSync(pptxTarget), pptxBeforeBytes, "还原后字节不等于接受前");
});

await h.check("pptx：跨 run 目标直接写回被拒绝、原文件不变", async () => {
	const py = await readyPython();
	if (py === null) {
		h.skip("pptx：跨 run 目标直接写回被拒绝、原文件不变", "Python 运行时未就绪：引擎拒绝需要内置运行时");
	}
	await win.evaluate(() => globalThis.kami.setDocEditMode(false));
	const cwd = await sessionCwd();
	const target = join(cwd, "跨run演示.pptx");
	copyFileSync(PPTX_FIXTURE, target);
	const before = readFileSync(target);
	const base = mock.requests.length;

	await win.evaluate((text) => globalThis.kami.prompt({ text }), "pptx 跨 run：把那段文字合并一下");
	const second = await waitUntil(
		() => (mock.requests.length >= base + 2 ? mock.requests[base + 1] : null),
		{ timeout: 90_000, interval: 500, desc: "mock 收到带 pptx 工具结果的第 2 轮" }
	);
	const toolMessages = (second.body?.messages ?? []).filter((message) => message.role === "tool");
	const toolText = JSON.stringify(toolMessages.at(-1));
	assert.match(toolText, /cross-run|拆在多个 run/, `工具结果里没有跨 run 原因：${toolText.slice(0, 400)}`);
	assert.match(toolText, /PowerPoint/, "拒绝没有给出「在 PowerPoint 里手改」的指引");
	assert.deepEqual(readFileSync(target), before, "跨 run 被拒绝时不该改动文件字节");
	await win.evaluate(() => globalThis.kami.setDocEditMode(true));
});

/* ══════════════════════════════════════════════════════════════════════
 * pptx v2（#571–#574）：跨 run 合并、批量逐条勾选、第 2 条失败整次不写。
 * 建议仍由真实工具调用生成；接受走工作台/applyDocEdit 的真实链路。
 * ══════════════════════════════════════════════════════════════════════ */
const PPTX_BATCH_NAME = "批量演示.pptx";

await h.check("pptx v2：批量建议逐条勾选，只写勾选项", async () => {
	const py = await readyPython();
	if (py === null) {
		h.skip("pptx v2：批量建议逐条勾选，只写勾选项", "Python 运行时未就绪：接受与保真断言需要内置运行时");
	}
	const cwd = await sessionCwd();
	const target = join(cwd, PPTX_BATCH_NAME);
	copyFileSync(PPTX_FIXTURE, target);
	const before = readFileSync(target);
	writeFileSync(`${target}.orig`, before);
	await win.evaluate(() => globalThis.kami.setDocEditMode(true));
	await win.evaluate((text) => globalThis.kami.prompt({ text }), "pptx 批量：改两处");

	const proposal = await waitUntil(
		async () => {
			const list = await win.evaluate(() => globalThis.kami.listDocEdits());
			return list.find((item) => item.kind === "pptx" && item.path === target) ?? null;
		},
		{ timeout: 90_000, interval: 500, desc: "pptx 批量建议出现" }
	);
	assert.deepEqual(readFileSync(target), before, "建议阶段不该写盘");
	const detail = await win.evaluate((id) => globalThis.kami.readDocEdit(id), proposal.id);
	assert.equal(detail.edits.length, 2);
	assert.equal(detail.edits[1].slide, 2);

	await clickReviewRefresh();
	await waitDocView(
		(state) => state.groups.some((group) => group.name === PPTX_BATCH_NAME),
		"左栏列出批量 pptx 建议"
	);
	await win.evaluate((name) => {
		const row = [...document.querySelectorAll("[data-doc-edit-entry]")].find((node) =>
			(node.getAttribute("aria-label") ?? "").startsWith(`${name}，`)
		);
		row?.click();
	}, PPTX_BATCH_NAME);
	const view = await waitDocView(
		(state) => state.pptx === true && state.cardName === PPTX_BATCH_NAME && state.pptxEdits.length === 2,
		"批量建议卡渲染两条"
	);
	await h.waitForSettled();
	assert.equal(view.pptxEdits[0].checked, true);
	assert.equal(view.pptxEdits[1].checked, true);
	assert.match(view.pptxEdits[0].label, /第 1 处：第 1 页/);
	assert.match(view.pptxEdits[1].slide, /第 2 页/);
	assert.match(view.pptxSummary, /已选 2 \/ 2 处/);
	assert.equal(view.pptxDiscard, "", "全选时不该出现丢弃提示");
	/* 有上下文就带页码/标题/段落；没有则如实说不可用（不硬性要求运行时）。 */
	assert.ok(view.pptxContext !== "" || view.pptxContextMissing, "既没有上下文也没有「不可用」说明");
	assert.equal(view.actions.find((action) => action.text.startsWith("接受替换"))?.text, "接受替换（2 处）");
	await h.waitForSettled();
	await h.shoot("pptx-v2-batch");

	await win.evaluate(() => {
		document.querySelectorAll("[data-pptx-edit] input[type=checkbox]")[1].click();
	});
	const one = await waitDocView(
		(state) => state.pptxEdits.length === 2 && state.pptxEdits[1].checked === false,
		"取消第二处后勾选态更新"
	);
	assert.match(one.pptxSummary, /已选 1 \/ 2 处/);
	assert.match(one.pptxDiscard, /未勾选的 1 处会在接受时一并丢弃/);
	assert.equal(one.actions.find((action) => action.text.startsWith("接受替换"))?.text, "接受替换（1 处）");
	await clickInDocCard("接受替换（1 处）");
	await waitDocView(
		(state) => state.toasts.some((text) => text.includes(`已替换「${PPTX_BATCH_NAME}」第 1 页的 1 处文字`)),
		"接受后 toast 报页码"
	);

	const after = await inspectPptx(py, target);
	const base = await inspectPptx(py, PPTX_FIXTURE);
	assert.ok(after.slides["ppt/slides/slide1.xml"].includes("新营收"), "勾选的第 1 页没有写回");
	assert.ok(after.slides["ppt/slides/slide2.xml"].includes("第二页内容"), "未勾选的第 2 页被写了");
	const changed = after.entries
		.filter((entry, index) => entry.sha256 !== base.entries[index].sha256)
		.map((entry) => entry.name);
	assert.deepEqual(changed, ["ppt/slides/slide1.xml"], `不该改动的条目：${changed.join(", ")}`);
});

await h.check("pptx v2：同格式跨 run 接受后合并为整句、其余条目不变", async () => {
	const py = await readyPython();
	if (py === null) {
		h.skip("pptx v2：同格式跨 run 接受后合并为整句、其余条目不变", "Python 运行时未就绪：接受与保真断言需要内置运行时");
	}
	const cwd = await sessionCwd();
	const target = join(cwd, "跨run成功.pptx");
	copyFileSync(PPTX_FIXTURE, target);
	const before = readFileSync(target);
	await win.evaluate(() => globalThis.kami.setDocEditMode(true));
	await win.evaluate((text) => globalThis.kami.prompt({ text }), "pptx 跨 run 成功：合并那段文字");

	const proposal = await waitUntil(
		async () => {
			const list = await win.evaluate(() => globalThis.kami.listDocEdits());
			return list.find((item) => item.kind === "pptx" && item.path === target) ?? null;
		},
		{ timeout: 90_000, interval: 500, desc: "跨 run 成功建议出现" }
	);
	const accepted = await win.evaluate((id) => globalThis.kami.applyDocEdit(id, [0]), proposal.id);
	assert.equal(accepted?.proposalDeleted, true, `接受结果不对：${JSON.stringify(accepted)}`);

	const after = await inspectPptx(py, target);
	const base = await inspectPptx(py, PPTX_FIXTURE);
	assert.ok(after.slides["ppt/slides/slide1.xml"].includes("合并后的整句"), "跨 run 没有合并成整句");
	assert.ok(!after.slides["ppt/slides/slide1.xml"].includes("跨 run "), "第一个 run 的旧文字仍在");
	const changed = after.entries
		.filter((entry, index) => entry.sha256 !== base.entries[index].sha256)
		.map((entry) => entry.name);
	assert.deepEqual(changed, ["ppt/slides/slide1.xml"], `不该改动的条目：${changed.join(", ")}`);
	writeFileSync(`${target}.orig`, before);
});

await h.check("pptx v2：批量第 2 条失败 → 整次不写、错误指明第 2 条", async () => {
	const py = await readyPython();
	if (py === null) {
		h.skip("pptx v2：批量第 2 条失败 → 整次不写、错误指明第 2 条", "Python 运行时未就绪：引擎拒绝需要内置运行时");
	}
	await win.evaluate(() => globalThis.kami.setDocEditMode(false));
	const cwd = await sessionCwd();
	const target = join(cwd, "批量失败演示.pptx");
	copyFileSync(PPTX_FIXTURE, target);
	const before = readFileSync(target);
	const base = mock.requests.length;

	await win.evaluate((text) => globalThis.kami.prompt({ text }), "pptx 批量失败：改两处");
	const second = await waitUntil(
		() => (mock.requests.length >= base + 2 ? mock.requests[base + 1] : null),
		{ timeout: 90_000, interval: 500, desc: "mock 收到带批量工具结果的第 2 轮" }
	);
	const toolMessages = (second.body?.messages ?? []).filter((message) => message.role === "tool");
	const toolText = JSON.stringify(toolMessages.at(-1));
	assert.match(toolText, /第 2 条/, `错误没有指明第 2 条：${toolText.slice(0, 400)}`);
	assert.deepEqual(readFileSync(target), before, "整次不该写盘");
	await win.evaluate(() => globalThis.kami.setDocEditMode(true));
});

/* ══════════════════════════════════════════════════════════════════════
 * 跨文件批量（#587–#589）：一条建议覆盖多个文件；接受原子提交；任一文件
 * 失败整批不写；文件被改后整条过期并指出是哪个文件。
 * ══════════════════════════════════════════════════════════════════════ */
const BATCH_REPLACE = "本季度净收入";

/** 造一份只含一句话的最小 docx（用于「目标文字不存在」的失败样本）。 */
async function makeSimpleDocx(target, text) {
	const zip = new JSZip();
	zip.file("[Content_Types].xml", "<Types/>", { createFolders: false });
	zip.file(
		"word/document.xml",
		`<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="${E2E_WORD_NS}"><w:body>` +
			`<w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`,
		{ createFolders: false },
	);
	writeFileSync(target, await zip.generateAsync({ type: "nodebuffer" }));
}


await h.check("跨文件批量：一条建议覆盖三个文件，接受后全部变化、版本可还原", async () => {
	const py = await readyPython();
	if (py === null) {
		h.skip("跨文件批量：一条建议覆盖三个文件，接受后全部变化、版本可还原", "Python 运行时未就绪：接受与保真断言需要内置运行时");
	}
	const cwd = await sessionCwd();
	const names = ["批量甲.docx", "批量乙.docx", "批量丙.docx"];
	const targets = names.map((name) => join(cwd, name));
	const before = [];
	for (const target of targets) {
		copyFileSync(DOCX_FIXTURE, target);
		before.push(readFileSync(target));
	}
	await win.evaluate(() => globalThis.kami.setDocEditMode(true));
	await win.evaluate((text) => globalThis.kami.prompt({ text }), "跨文件批量：把营收的说法统一一下");

	const proposal = await waitUntil(
		async () => {
			const list = await win.evaluate(() => globalThis.kami.listDocEdits());
			return list.find((item) => item.kind === "office-batch") ?? null;
		},
		{ timeout: 90_000, interval: 500, desc: "批量建议出现" }
	);
	const detail = await win.evaluate((id) => globalThis.kami.readDocEdit(id), proposal.id);
	assert.equal(detail.files.length, 3);
	for (const target of targets) {
		assert.deepEqual(readFileSync(target), before[targets.indexOf(target)], "建议阶段不该写盘");
	}

	await clickReviewRefresh();
	await waitDocView(
		(state) => state.groups.some((group) => group.name === "批量甲.docx"),
		"左栏列出批量建议"
	);
	await win.evaluate(() => {
		const row = [...document.querySelectorAll("[data-doc-edit-entry]")].find((node) =>
			(node.getAttribute("aria-label") ?? "").startsWith("批量甲.docx，")
		);
		row?.click();
	});
	const view = await waitDocView((state) => state.officeBatch === true, "批量建议卡渲染");
	await h.waitForSettled();
	assert.match(view.batchOperation, /docx 文本替换/);
	assert.equal(view.batchFiles.length, 3);
	assert.equal(view.batchFiles[0].name.includes("批量甲.docx"), true);
	assert.match(view.batchNote, /任一失败整批不写/);
	const accept = view.actions.find((action) => action.text === "接受批量修改（3 个文件）");
	assert.equal(accept?.disabled, false);
	await h.shoot("office-batch-card");

	await clickInDocCard("接受批量修改（3 个文件）");
	await waitDocView(
		(state) => state.toasts.some((text) => text.includes("已修改 3 个文件")),
		"接受后 toast 报文件数"
	);
	for (const target of targets) {
		const info = await inspectDocx(py, target);
		assert.ok(info.document.text.some((line) => line.includes(BATCH_REPLACE)), `${target} 没有写回`);
	}
	const history = await win.evaluate(() => globalThis.kami.listFileHistory());
	for (const target of targets) {
		assert.ok(
			history.files.some((file) => file.path === target),
			`文件历史里没有 ${target} 的旧版本`
		);
	}
});

await h.check("跨文件批量：一份文件被改 → 整条过期并标出该文件", async () => {
	const cwd = await sessionCwd();
	const targets = ["过期甲.docx", "过期乙.docx"].map((name) => join(cwd, name));
	for (const target of targets) copyFileSync(DOCX_FIXTURE, target);
	await win.evaluate(() => globalThis.kami.setDocEditMode(true));
	await win.evaluate((text) => globalThis.kami.prompt({ text }), "跨文件批量过期：先看过期表现");
	const proposal = await waitUntil(
		async () => {
			const list = await win.evaluate(() => globalThis.kami.listDocEdits());
			return list.find((item) => item.kind === "office-batch" && item.path === targets[0]) ?? null;
		},
		{ timeout: 90_000, interval: 500, desc: "过期用例的批量建议出现"
	});
	writeFileSync(targets[1], Buffer.concat([readFileSync(targets[1]), Buffer.from([0])]));
	await clickReviewRefresh();
	await waitDocView(
		(state) => state.groups.some((group) => group.name === "过期甲.docx"),
		"左栏列出过期用例的批量建议"
	);
	await win.evaluate(() => {
		const row = [...document.querySelectorAll("[data-doc-edit-entry]")].find((node) =>
			(node.getAttribute("aria-label") ?? "").startsWith("过期甲.docx，")
		);
		row?.click();
	});
	const view = await waitDocView(
		(state) =>
			state.officeBatch === true &&
			state.stale === true &&
			state.cardName === "过期甲.docx" &&
			state.batchFiles.length === 2,
		"模拟改动后整条过期"
	);
	assert.equal(view.batchFiles[1].stale, true, "没有标出被改的文件");
	const accept = view.actions.find((action) => action.text.startsWith("接受批量修改"));
	assert.equal(accept?.disabled, true, "过期时接受必须禁用");
	await win.evaluate((id) => globalThis.kami.rejectDocEdit(id), proposal.id);
});

await h.check("跨文件批量：第 2 个文件目标文字不存在 → 整批不写、文件都不变", async () => {
	const py = await readyPython();
	if (py === null) {
		h.skip("跨文件批量：第 2 个文件目标文字不存在 → 整批不写、文件都不变", "Python 运行时未就绪：引擎拒绝需要内置运行时");
	}
	await win.evaluate(() => globalThis.kami.setDocEditMode(false));
	const cwd = await sessionCwd();
	const ok = join(cwd, "批量甲.docx");
	const bad = join(cwd, "批量无此句.docx");
	copyFileSync(DOCX_FIXTURE, ok);
	await makeSimpleDocx(bad, "另一份内容");
	const before = [readFileSync(ok), readFileSync(bad)];
	const base = mock.requests.length;
	await win.evaluate((text) => globalThis.kami.prompt({ text }), "跨文件批量失败：这两个文件一起改");
	const second = await waitUntil(
		() => (mock.requests.length >= base + 2 ? mock.requests[base + 1] : null),
		{ timeout: 90_000, interval: 500, desc: "mock 收到带批量工具结果的第 2 轮" }
	);
	const toolText = JSON.stringify((second.body?.messages ?? []).filter((message) => message.role === "tool").at(-1));
	assert.match(toolText, /第 2 个文件/, `错误没有指明第 2 个文件：${toolText.slice(0, 400)}`);
	assert.match(toolText, /整批未写入|所有文件未修改/, "错误没有说明整批未写入");
	assert.deepEqual(readFileSync(ok), before[0], "第 1 个文件被写了");
	assert.deepEqual(readFileSync(bad), before[1], "第 2 个文件被写了");
	await win.evaluate(() => globalThis.kami.setDocEditMode(true));
});

await mock.close();
await h.finish();
