// 第四十三轮截图：4 张（资料库统计+排序 / 多选+批量删除 / 大文件角标 / 片段管理）
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHarness, waitUntil } from "./lib/harness.mjs";
import { startMockModelServer } from "./mock-model-server.mjs";

const h = createHarness({ name: "ui-round43-shots", shots: true });
const mock = await startMockModelServer({ models: ["r43-model"], reply: "回复正文。", usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } });
const SESSIONS_DIR = join(h.CONFIG_DIR, "sessions");
mkdirSync(SESSIONS_DIR, { recursive: true });
const tmp = join(h.WORKSPACE_DIR, "临时任务", "2026-12-08-02-00-00");
mkdirSync(tmp, { recursive: true });
// 种子会话 + 交付物（一大一小）
const id = "aaaaaaaa-4343-4aaa-8aaa-aaaaaaaaaaa1";
const t0 = Date.now();
const big = "x".repeat(1536 * 1024);
const lines = [JSON.stringify({ type: "session", version: 3, id, timestamp: new Date(t0).toISOString(), cwd: tmp, title: "资料库操作验证" })];
lines.push(JSON.stringify({ type: "message", id: `${id}-m0`, parentId: id, timestamp: new Date(t0).toISOString(), message: { role: "user", content: [{ type: "text", text: "生成两个交付物" }] } }));
const artifacts = [
  { path: join(tmp, "big-report.md"), size: big.length, kind: "markdown", deliveredAt: new Date(t0 + 60000).toISOString() },
  { path: join(tmp, "small-note.txt"), size: 2048, kind: "text", deliveredAt: new Date(t0 + 70000).toISOString() }
];
lines.push(JSON.stringify({ type: "custom", customType: "artifacts_presented", id: `${id}-a0`, timestamp: new Date(t0 + 70000).toISOString(), data: { files: artifacts } }));
writeFileSync(join(SESSIONS_DIR, "s1.jsonl"), lines.join("\n") + "\n");
writeFileSync(join(tmp, "big-report.md"), big);
writeFileSync(join(tmp, "small-note.txt"), "小文件内容");

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);
await h.dismissWhatsNew();
await win.evaluate(async ({ baseUrl, ws }) => {
  const k = globalThis.kami;
  await k.saveCustomProvider({ id: "r43p", name: "R43", baseUrl, api: "openai-completions", authHeader: true, models: [{ id: "r43-model", name: "r43-model", reasoning: false, vision: false, contextWindow: 32000, maxTokens: 8192 }] }, "k");
  await k.setModel("r43p/r43-model");
  await k.setWorkspace(ws);
}, { baseUrl: mock.baseUrl, ws: h.WORKSPACE_DIR });
await win.waitForTimeout(1500);

await h.check("① 资料库统计行（含总大小）", async () => {
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll(".sidebar .nav-item")].find((el) => (el.textContent ?? "").includes("资料库"));
    nav?.click();
  });
  await waitUntil(() => win.evaluate(() => document.querySelector(".lib-summary-main") !== null), { timeout: 10000, desc: "统计行出现" });
  /* 切网格视图（LibraryCard/多选/大文件角标都在网格）。 */
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll("button")].find((el) => (el.textContent ?? "").trim() === "网格");
    btn?.click();
  });
  await win.waitForTimeout(500);
  const summary = await win.evaluate(() => (document.querySelector(".lib-summary-main")?.textContent ?? "").replace(/\s+/g, " ").trim());
  if (!summary.includes("共") || !(summary.includes("MB") || summary.includes("KB"))) throw new Error(`统计行缺大小：${summary}`);
  await h.shoot("01-stats");
});

await h.check("② 大文件角标", async () => {
  await waitUntil(() => win.evaluate(() => document.querySelector(".lib-card-large-badge") !== null), { timeout: 8000, desc: "大文件角标出现" });
  await h.shoot("02-large-badge");
});

await h.check("③ 多选 + 批量删除确认流", async () => {
  await win.evaluate(() => {
    const boxes = [...document.querySelectorAll(".lib-card-select-box")];
    if (boxes.length === 0) throw new Error("网格无选择框");
    boxes[0]?.click();
    boxes[1]?.click();
  });
  await win.waitForTimeout(400);
  await waitUntil(() => win.evaluate(() => document.querySelector(".ss-bulk-bar") !== null), { timeout: 6000, desc: "批量操作条出现" });
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll(".ss-bulk-bar button")].find((el) => (el.textContent ?? "") === "批量删除");
    btn?.click();
  });
  await win.waitForTimeout(300);
  const confirming = await win.evaluate(() => (document.body.textContent ?? "").includes("确认删除？文件将从磁盘移除"));
  if (!confirming) throw new Error("删除确认未出现");
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll(".ss-bulk-bar button")].find((el) => (el.textContent ?? "") === "取消");
    btn?.click();
  });
  await win.waitForTimeout(300);
  await h.shoot("03-bulk-flow");
});

await h.check("④ 片段管理：删除与编辑（数据管理页）", async () => {
  // 预置两条片段
  await win.evaluate(() => {
    window.localStorage.setItem("zw:snippets", JSON.stringify([
      { text: "片段甲内容", tag: "" },
      { text: "片段乙内容", tag: "" }
    ]));
  });
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll(".sidebar .nav-item")].find((el) => (el.textContent ?? "").includes("诊断"));
    nav?.click();
  });
  await win.waitForTimeout(600);
  await win.evaluate(() => {
    const btn = document.querySelector('[aria-label="设置"]');
    btn?.click();
  });
  await waitUntil(() => win.evaluate(() => document.querySelector(".settings-card") !== null), { timeout: 8000, desc: "设置挂上" });
  await win.evaluate(() => {
    const items = [...document.querySelectorAll(".settings-nav-item")];
    items.find((el) => (el.textContent ?? "").trim() === "数据管理")?.click();
  });
  await win.waitForTimeout(800);
  await waitUntil(() => win.evaluate(() => document.querySelector(".snippet-manage-row") !== null), { timeout: 8000, desc: "片段管理区出现" });
  // 删除一条
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll(".snippet-manage-row button")].find((el) => (el.textContent ?? "") === "删除");
    btn?.click();
  });
  await win.waitForTimeout(400);
  const after = await win.evaluate(() => document.querySelectorAll(".snippet-manage-row").length);
  if (after !== 1) throw new Error(`删除后应剩 1 行：${after}`);
  // 编辑另一条
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll(".snippet-manage-row button")].find((el) => (el.textContent ?? "") === "编辑");
    btn?.click();
  });
  await win.waitForTimeout(300);
  const input = win.locator(".snippet-manage-input");
  await input.fill("片段已编辑内容");
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll(".snippet-manage-row button")].find((el) => (el.textContent ?? "") === "保存");
    btn?.click();
  });
  await win.waitForTimeout(400);
  const saved = await win.evaluate(() => {
    const arr = JSON.parse(window.localStorage.getItem("zw:snippets") ?? "[]");
    return arr.some((s) => (typeof s === "string" ? s : s.text) === "片段已编辑内容");
  });
  if (!saved) throw new Error("编辑未持久化");
  await h.shoot("04-snippet-manage");
});

await h.finish();
mock.close().catch(() => {});
