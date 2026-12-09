// 第四十五轮截图：4 张（折叠徽标 / 展开全部+重新折叠 / 回到最新 / TL;DR 记忆）
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHarness, waitUntil } from "./lib/harness.mjs";
import { startMockModelServer } from "./mock-model-server.mjs";

const h = createHarness({ name: "ui-round45-shots", shots: true });
const mock = await startMockModelServer({ models: ["r45-model"], reply: "第四十五轮回复内容。", usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } });
const SESSIONS_DIR = join(h.CONFIG_DIR, "sessions");
mkdirSync(SESSIONS_DIR, { recursive: true });
const tmp = join(h.WORKSPACE_DIR, "临时任务", "2026-12-10-02-00-00");
mkdirSync(tmp, { recursive: true });
// 种子：120 轮长会话（触发窗口化阈值 100）
const id = "aaaaaaaa-4545-4aaa-8aaa-aaaaaaaaaaa1";
const t0 = Date.now();
const lines = [JSON.stringify({ type: "session", version: 3, id, timestamp: new Date(t0).toISOString(), cwd: tmp, title: "长会话窗口化验证" })];
for (let i = 0; i < 120; i++) {
  lines.push(JSON.stringify({ type: "message", id: `${id}-u${i}`, parentId: i === 0 ? id : `${id}-a${i - 1}`, timestamp: new Date(t0 + i * 60000).toISOString(), message: { role: "user", content: [{ type: "text", text: `第 ${i + 1} 轮提问` }] } }));
  lines.push(JSON.stringify({ type: "message", id: `${id}-a${i}`, parentId: `${id}-u${i}`, timestamp: new Date(t0 + i * 60000 + 30000).toISOString(), message: { role: "assistant", content: [{ type: "text", text: `第 ${i + 1} 轮回复内容。` }], model: "r45-model", usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: 0.001 } } }));
}
writeFileSync(join(SESSIONS_DIR, "s1.jsonl"), lines.join("\n") + "\n");

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);
await h.dismissWhatsNew();
await win.evaluate(async ({ baseUrl, ws }) => {
  const k = globalThis.kami;
  await k.saveCustomProvider({ id: "r45p", name: "R45", baseUrl, api: "openai-completions", authHeader: true, models: [{ id: "r45-model", name: "r45-model", reasoning: false, vision: false, contextWindow: 32000, maxTokens: 8192 }] }, "k");
  await k.setModel("r45p/r45-model");
  await k.setWorkspace(ws);
}, { baseUrl: mock.baseUrl, ws: h.WORKSPACE_DIR });
await win.waitForTimeout(1500);

await h.check("① 折叠徽标与计数（共 N 轮 · 已折叠 K 轮）", async () => {
  await win.evaluate(() => {
    const row = [...document.querySelectorAll(".sidebar .task-item")].find((el) => (el.textContent ?? "").includes("第 1 轮提问"));
    row?.querySelector(".task-item-body")?.click();
  });
  await waitUntil(() => win.evaluate(() => document.querySelector(".turn-window-banner") !== null), { timeout: 15000, desc: "折叠徽标出现" });
  const banner = await win.evaluate(() => (document.querySelector(".turn-window-banner")?.textContent ?? "").replace(/\s+/g, " ").trim());
  if (!banner.includes("已折叠")) throw new Error(`折叠徽标缺「已折叠」：${banner}`);
  await h.shoot("01-collapsed-badge");
});

await h.check("② 展开全部 → 重新折叠窗口", async () => {
  await win.evaluate(() => {
    const more = document.querySelector(".turn-window-more");
    more?.click();
  });
  await win.waitForTimeout(1500);
  await waitUntil(() => win.evaluate(() => [...document.querySelectorAll(".turn-window-banner")].some((el) => (el.textContent ?? "").includes("已展开全部"))), { timeout: 20000, desc: "展开全部横幅出现" });
  await h.shoot("02-expanded-banner");
  // 重新折叠
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll("button")].find((el) => (el.textContent ?? "") === "重新折叠窗口");
    btn?.click();
  });
  await win.waitForTimeout(800);
  const collapsed = await win.evaluate(() => (document.querySelector(".turn-window-banner")?.textContent ?? "").includes("已折叠"));
  if (!collapsed) throw new Error("重新折叠后徽标未回到折叠态");
  // 持久化断言：localStorage
  const persisted = await win.evaluate(() => window.localStorage.getItem("zw:turns-expanded"));
  if (persisted !== "0") throw new Error(`折叠状态未持久化：${persisted}`);
  await h.shoot("02b-recollapsed");
});

await h.check("③ TL;DR 展开记忆", async () => {
  await win.evaluate(() => {
    const toggle = document.querySelector(".chat-tldr-toggle");
    toggle?.click();
  });
  await win.waitForTimeout(400);
  const opened = await win.evaluate(() => document.querySelector(".chat-tldr") !== null);
  if (!opened) throw new Error("TL;DR 未展开");
  await win.reload();
  await win.waitForTimeout(3000);
  await win.evaluate(() => {
    const row = [...document.querySelectorAll(".sidebar .task-item")].find((el) => (el.textContent ?? "").includes("第 1 轮提问"));
    row?.querySelector(".task-item-body")?.click();
  });
  await waitUntil(() => win.evaluate(() => document.querySelector(".stream") !== null), { timeout: 15000, desc: "会话重新打开" });
  const stillOpen = await win.evaluate(() => document.querySelector(".chat-tldr") !== null);
  if (!stillOpen) throw new Error("TL;DR 展开状态未记忆");
  await h.shoot("03-tldr-memory");
  await win.evaluate(() => {
    const toggle = document.querySelector(".chat-tldr-toggle");
    toggle?.click();
  });
});

await h.check("④ 查找范围提示（折叠态 title）", async () => {
  const hint = await win.evaluate(() => {
    const input = document.querySelector(".chat-find-input");
    return input?.getAttribute("title") ?? "";
  });
  if (!hint.includes("已渲染的轮次")) throw new Error(`查找范围提示缺失：${hint}`);
  await h.shoot("04-find-scope-hint");
});

await h.finish();
mock.close().catch(() => {});
