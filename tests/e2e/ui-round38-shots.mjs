// 第三十八轮截图：4 张（批量选择+操作条 / 范围排序 / 空查询建议 / 加载更多）
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHarness, waitUntil } from "./lib/harness.mjs";
import { startMockModelServer } from "./mock-model-server.mjs";

const h = createHarness({ name: "ui-round38-shots", shots: true });
const mock = await startMockModelServer({
  models: ["r38-model"],
  reply: "回复正文，包含检索关键词会议纪要。",
  usage: { prompt_tokens: 500, completion_tokens: 300, total_tokens: 800 }
});
const SESSIONS_DIR = join(h.CONFIG_DIR, "sessions");
mkdirSync(SESSIONS_DIR, { recursive: true });
// 种子：同 cwd 下 3 个会话（含「会议纪要」正文），同 cwd 让「当前空间」范围有意义
const tmp = join(h.WORKSPACE_DIR, "临时任务", "2026-12-03-02-00-00");
const titles = ["检索批 A", "检索批 B", "检索批 C"];
for (let s = 0; s < 3; s++) {
  const id = `aaaaaaaa-3838-4aaa-8aaa-aaaaaaaaaaa${s + 1}`;
  const t0 = Date.now() - s * 3600000;
  const lines = [JSON.stringify({ type: "session", version: 3, id, timestamp: new Date(t0).toISOString(), cwd: tmp, title: titles[s] })];
  lines.push(JSON.stringify({ type: "message", id: `${id}-m0`, parentId: id, timestamp: new Date(t0).toISOString(), message: { role: "user", content: [{ type: "text", text: "帮我整理会议纪要" }] } }));
  lines.push(JSON.stringify({ type: "message", id: `${id}-m1`, parentId: `${id}-m0`, timestamp: new Date(t0 + 60000).toISOString(), message: { role: "assistant", content: [{ type: "text", text: "会议纪要如下：第一项议题已确认。" }], model: "r38-model", usage: { input: 500, output: 300, cacheRead: 0, cacheWrite: 0, totalTokens: 800, cost: 0.002 } } }));
  writeFileSync(join(SESSIONS_DIR, `s${s}.jsonl`), lines.join("\n") + "\n");
}

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);
await h.dismissWhatsNew();
await win.evaluate(async ({ baseUrl, ws }) => {
  const k = globalThis.kami;
  await k.saveCustomProvider({ id: "r38p", name: "R38", baseUrl, api: "openai-completions", authHeader: true, models: [{ id: "r38-model", name: "r38-model", reasoning: false, vision: false, contextWindow: 32000, maxTokens: 8192 }] }, "k");
  await k.setModel("r38p/r38-model");
  await k.setWorkspace(ws);
}, { baseUrl: mock.baseUrl, ws: h.WORKSPACE_DIR });
await win.waitForTimeout(1500);

await h.check("① 检索页范围/排序行出现", async () => {
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll(".sidebar .nav-item")].find((el) => (el.textContent ?? "").includes("会话检索"));
    nav?.click();
  });
  await waitUntil(() => win.evaluate(() => document.querySelector(".ss-scope-row") !== null), { timeout: 10000, desc: "范围行出现" });
  const chips = await win.evaluate(() => [...document.querySelectorAll(".ss-scope-row .audit-chip")].map((el) => (el.textContent ?? "").trim()));
  if (!chips.includes("全部空间") || !chips.includes("按相关度")) throw new Error(`chips 缺失：${JSON.stringify(chips)}`);
  await h.shoot("01-scope-sort");
});

await h.check("② 空查询建议显示最近会话", async () => {
  await waitUntil(() => win.evaluate(() => document.querySelector(".ss-idle-suggest") !== null), { timeout: 8000, desc: "空查询建议出现" });
  const rows = await win.evaluate(() => [...document.querySelectorAll(".ss-idle-title")].map((el) => (el.textContent ?? "").trim().slice(0, 20)));
  if (rows.length === 0) throw new Error("建议列表为空");
  await h.shoot("02-idle-suggest");
});

await h.check("③ 搜索命中 + 批量选择 + 批量操作条", async () => {
  await win.evaluate(() => {
    const input = document.querySelector(".ss-input");
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, "会议纪要");
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await waitUntil(() => win.evaluate(() => document.querySelectorAll(".ss-session").length >= 3), { timeout: 12000, desc: "3 个会话命中" });
  const boxes = win.locator(".ss-select-box");
  await boxes.nth(0).click();
  await boxes.nth(1).click();
  await win.waitForTimeout(300);
  await waitUntil(() => win.evaluate(() => document.querySelector(".ss-bulk-bar") !== null), { timeout: 6000, desc: "批量操作条出现" });
  const bulk = await win.evaluate(() => {
    const bar = document.querySelector(".ss-bulk-bar");
    return {
      count: (bar?.querySelector(".ss-bulk-count")?.textContent ?? "").trim(),
      buttons: [...(bar?.querySelectorAll("button") ?? [])].map((el) => (el.textContent ?? "").trim())
    };
  });
  if (!bulk.count.includes("2")) throw new Error(`计数不是 2：${JSON.stringify(bulk)}`);
  if (!bulk.buttons.includes("批量归档") || !bulk.buttons.includes("批量导出")) throw new Error(`按钮缺失：${JSON.stringify(bulk)}`);
  await h.shoot("03-bulk-bar");
});

await h.check("④ 批量归档生效", async () => {
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll(".ss-bulk-bar button")].find((el) => (el.textContent ?? "") === "批量归档");
    btn?.click();
  });
  await win.waitForTimeout(1200);
  const cleared = await win.evaluate(() => document.querySelector(".ss-bulk-bar") === null);
  if (!cleared) throw new Error("归档后选择未清空");
  /* daemon 搜索不过滤归档会话（既有架构——检索结果无 archived 字段），
     归档生效的可见信号是 toast（「已归档…」）。 */
  await waitUntil(() => win.evaluate(() => [...document.querySelectorAll(".toast")].some((el) => (el.textContent ?? "").includes("已归档"))), { timeout: 8000, desc: "归档 toast 出现" });
  await h.shoot("04-after-archive");
});

await h.finish();
mock.close().catch(() => {});
