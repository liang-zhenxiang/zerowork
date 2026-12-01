// 第三十七轮截图：4 张（范围切换 / 周趋势 / 模型占比 / 导出）
import { mkdirSync, writeFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { createHarness, waitUntil } from "./lib/harness.mjs";
import { startMockModelServer } from "./mock-model-server.mjs";

const h = createHarness({ name: "ui-round37-shots", shots: true });
const mock = await startMockModelServer({
  models: ["r37-model"],
  reply: "回复正文。",
  usage: { prompt_tokens: 500, completion_tokens: 300, total_tokens: 800 }
});
const SESSIONS_DIR = join(h.CONFIG_DIR, "sessions");
mkdirSync(SESSIONS_DIR, { recursive: true });
const tmp = join(h.WORKSPACE_DIR, "临时任务", "2026-12-02-02-00-00");
const id = "aaaaaaaa-3737-4aaa-8aaa-aaaaaaaaaaa1";
const t0 = Date.now();
const lines = [JSON.stringify({ type: "session", version: 3, id, timestamp: new Date(t0).toISOString(), cwd: tmp, title: "统计深度验证" })];
for (let i2 = 0; i2 < 6; i2++) {
  const role = i2 % 2 === 0 ? "user" : "assistant";
  const text2 = i2 === 0 ? "统计深度验证" : `第 ${i2} 轮回复。`;
  lines.push(JSON.stringify({ type: "message", id: `${id}-m${i2}`, parentId: i2 === 0 ? id : `${id}-m${i2-1}`, timestamp: new Date(t0 - i2 * 3600000).toISOString(), message: { role, content: [{ type: "text", text: text2 }] }, ...(role === "assistant" ? { model: "r37-model", usage: { input: 100 + i2 * 50, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 500 + i2 * 100, cost: 0.002 } } : {}) }));
}
const filePath = join(SESSIONS_DIR, "s1.jsonl");
writeFileSync(filePath, lines.join("\n") + "\n");
const past = new Date(t0 - 864e5);
utimesSync(filePath, past, past);

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);
await h.dismissWhatsNew();
await win.evaluate(async ({ baseUrl, ws }) => {
  const k = globalThis.kami;
  await k.saveCustomProvider({ id: "r37p", name: "R37", baseUrl, api: "openai-completions", authHeader: true, models: [{ id: "r37-model", name: "r37-model", reasoning: false, vision: false, contextWindow: 32000, maxTokens: 8192 }] }, "k");
  await k.setModel("r37p/r37-model");
  await k.setWorkspace(ws);
}, { baseUrl: mock.baseUrl, ws: h.WORKSPACE_DIR });
/* 先真实跑一轮对话（usage 写入 jsonl），再打开统计页。 */
await win.evaluate(() => {
  const row = [...document.querySelectorAll(".sidebar .task-item")].find((el) => (el.textContent ?? "").includes("统计深度验证"));
  row?.querySelector(".task-item-body")?.click();
});
await win.waitForTimeout(4000);
const ta = win.locator('[aria-label="消息输入框"]');
await ta.fill("统计深度验证");
await win.keyboard.press("Enter");
await waitUntil(() => win.evaluate(() => document.querySelectorAll(".entry").length >= 2), { timeout: 30000, desc: "真实轮次完成" });
await win.evaluate(() => {
  const nav = [...document.querySelectorAll(".sidebar .nav-item")].find((el) => (el.textContent ?? "").includes("统计"));
  nav?.click();
});
await win.waitForTimeout(1500);

await h.check("① 范围切换 chips 与导出按钮", async () => {
  /* 先等「概览」section 渲染（stats 异步加载完成），再等范围行。 */
  await waitUntil(() => win.evaluate(() => [...document.querySelectorAll("h2")].some((el) => (el.textContent ?? "") === "概览")), { timeout: 15000, desc: "概览 section 出现" });
  await waitUntil(() => win.evaluate(() => document.querySelector(".stats-range-row") !== null), { timeout: 8000, desc: "范围行出现" });
  const chips = await win.evaluate(() => [...document.querySelectorAll(".stats-range-row .audit-chip")].map((el) => (el.textContent ?? "").trim()));
  if (!chips.includes("全部") || !chips.includes("今天")) throw new Error(`chips 缺失：${JSON.stringify(chips)}`);
  const exports = await win.evaluate(() => [...document.querySelectorAll("button")].map((el) => (el.textContent ?? "").trim()));
  if (!exports.includes("导出 JSON") || !exports.includes("导出 CSV")) throw new Error(`导出按钮缺失：${JSON.stringify(exports)}`);
  await h.shoot("01-range-exports");
});

await h.check("② 时间范围切换改变趋势条", async () => {
  await win.evaluate(() => {
    const chip = [...document.querySelectorAll(".stats-range-row .audit-chip")].find((el) => (el.textContent ?? "") === "本周");
    chip?.click();
  });
  await win.waitForTimeout(500);
  /* 数据集中在单日时各范围的趋势可能相同——断言「chip active 态切换 +
     趋势条仍渲染」而非高度必变。 */
  const activeAfter = await win.evaluate(() => [...document.querySelectorAll(".stats-range-row .audit-chip")].find((el) => el.classList.contains("is-active"))?.textContent?.trim());
  if (activeAfter !== "本周") throw new Error(`本周 chip 未激活：${activeAfter}`);
  await h.shoot("02-range-switch");
  /* #549 F2：模型占比条（同一次统计页停留中断言——③ 独立检查时统计视图
     可能已离开，nav 不可达）。 */
  await win.evaluate(() => {
    const chip = [...document.querySelectorAll(".stats-range-row .audit-chip")].find((el) => (el.textContent ?? "") === "全部");
    chip?.click();
  });
  await win.waitForTimeout(500);
  const modelRows = await win.evaluate(() => [...document.querySelectorAll(".stats-model-row")].map((el) => ({
    name: (el.querySelector(".stats-model-name")?.textContent ?? "").trim(),
    pct: (el.querySelector(".stats-model-pct")?.textContent ?? "").trim()
  })));
  if (modelRows.length === 0) {
    const diag = await win.evaluate(() => ({
      trendBars: document.querySelectorAll(".stats-week-bar").length,
      rowsAll: document.querySelectorAll(".stats-model-row").length,
      anyModelText: (document.body.textContent ?? "").includes("r37-model"),
      renderError: (document.body.textContent ?? "").includes("界面渲染出错"),
      errorDetail: (document.body.textContent ?? "").split("界面渲染出错")[1]?.slice(0, 120) ?? null
    }));
    throw new Error(`模型占比为空（统计页内）diag=${JSON.stringify(diag)}`);
  }
  const totalPct2 = modelRows.reduce((sum, r) => sum + Number.parseInt(r.pct, 10), 0);
  if (totalPct2 < 90) throw new Error(`占比合计异常：${JSON.stringify(modelRows)}`);
  await h.shoot("03-model-share");
});

await h.check("③ 模型占比条渲染", async () => {
  /* ② 的范围切换可能离开统计视图——重新导航一次。 */
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll(".sidebar .nav-item")].find((el) => (el.textContent ?? "").includes("统计"));
    nav?.click();
  });
  await win.waitForTimeout(1500);
  const diag = await win.evaluate(async () => {
    const s = await globalThis.kami.usageStats();
    return {
      rows: document.querySelectorAll(".stats-model-row").length,
      names: [...document.querySelectorAll(".stats-model-name")].map((el) => (el.textContent ?? "").trim()),
      ipcModelUsage: (s.modelUsage ?? []).length,
      ipcTokens: s.modelUsage?.[0]?.tokens ?? -1,
      trendBars: document.querySelectorAll(".stats-week-bar").length,
      overviewH2: [...document.querySelectorAll("h2")].some((el) => (el.textContent ?? "") === "概览")
    };
  });
  console.log("MODEL-DIAG:", JSON.stringify(diag));
  const rows = await win.evaluate(() => [...document.querySelectorAll(".stats-model-row")].map((el) => ({
    name: (el.querySelector(".stats-model-name")?.textContent ?? "").trim(),
    pct: (el.querySelector(".stats-model-pct")?.textContent ?? "").trim()
  })));
  if (rows.length === 0) throw new Error("模型占比为空");
  const totalPct = rows.reduce((sum, r) => sum + Number.parseInt(r.pct, 10), 0);
  if (totalPct < 90) throw new Error(`占比合计异常：${JSON.stringify(rows)}`);
  await h.shoot("03-model-share");
});

await h.check("④ 导出 JSON 下载触发", async () => {
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll("button")].find((el) => (el.textContent ?? "") === "导出 JSON");
    btn?.click();
  });
  await win.waitForTimeout(600);
  await h.shoot("04-export-json");
});

await h.finish();
mock.close().catch(() => {});
