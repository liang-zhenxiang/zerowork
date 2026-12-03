// 第三十九轮截图：4 张（文件名过滤 / 空引导 / 资料库排序 / 反向联动）
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHarness } from "./lib/harness.mjs";
import { startMockModelServer } from "./mock-model-server.mjs";

const h = createHarness({ name: "ui-round39-shots", shots: true });
const mock = await startMockModelServer({ models: ["r39-model"], reply: "回复正文。", usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } });
const SESSIONS_DIR = join(h.CONFIG_DIR, "sessions");
mkdirSync(SESSIONS_DIR, { recursive: true });
mkdirSync(join(h.WORKSPACE_DIR, "临时任务", "2026-12-04-02-00-00"), { recursive: true });

/* 文件历史种子：CONFIG_DIR/versions/<key>/（meta.json + 版本正文）。 */
const VERSION_KEY = "a1b2c3d4e5f60718";
const targetPath = join(h.WORKSPACE_DIR, "proj-a", "会议纪要.md");
const verDir = join(h.CONFIG_DIR, "versions", VERSION_KEY);
mkdirSync(verDir, { recursive: true });
const v1 = "第一版内容";
const v2 = "第二版内容\n新增一行";
writeFileSync(join(verDir, "1790000000001.txt"), v1);
writeFileSync(join(verDir, "1790000000002.txt"), v2);
writeFileSync(join(verDir, "meta.json"), JSON.stringify({
  path: targetPath,
  skipped: 0,
  versions: [
    { id: "1790000000001", at: 1790000000001, size: v1.length, sessionId: "aaaaaaaa-3939-4aaa-8aaa-aaaaaaaaaaa1", tool: "edit", added: 1, removed: 0 },
    { id: "1790000000002", at: 1790000000002, size: v2.length, sessionId: "aaaaaaaa-3939-4aaa-8aaa-aaaaaaaaaaa1", tool: "edit", added: 2, removed: 1 }
  ]
}, null, 2));

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);
await h.dismissWhatsNew();
await win.evaluate(async ({ baseUrl, ws }) => {
  const k = globalThis.kami;
  await k.saveCustomProvider({ id: "r39p", name: "R39", baseUrl, api: "openai-completions", authHeader: true, models: [{ id: "r39-model", name: "r39-model", reasoning: false, vision: false, contextWindow: 32000, maxTokens: 8192 }] }, "k");
  await k.setModel("r39p/r39-model");
  await k.setWorkspace(ws);
}, { baseUrl: mock.baseUrl, ws: h.WORKSPACE_DIR });
await win.waitForTimeout(1500);

await h.check("① 文件历史：过滤框与空引导", async () => {
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll(".sidebar .nav-item")].find((el) => (el.textContent ?? "").includes("文件历史"));
    nav?.click();
  });
  await win.waitForTimeout(1500);
  /* 全部断言与操作收进单个 evaluate——跨 evaluate 的视图状态会漂移
     （此前过滤框在断言间隙消失）。 */
  const result1 = await win.evaluate(() => {
    const boxes = [...document.querySelectorAll(".fh-name-filter")];
    const rows = document.querySelectorAll(".fh-file-row").length;
    if (boxes.length === 0) return { fail: "过滤框不存在" };
    if (rows !== 1) return { fail: `种子文件应出现 1 行：${rows}` };
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    for (const input of boxes) {
      setter.call(input, "不存在xyz");
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    }
    return { ok: true };
  });
  if (result1.fail !== void 0) throw new Error(result1.fail);
  await win.waitForTimeout(400);
  const filtered = await win.evaluate(() => document.querySelectorAll(".fh-file-row").length);
  if (filtered !== 0) throw new Error(`过滤未生效：仍有 ${filtered} 行`);
  await win.evaluate(() => {
    const boxes = [...document.querySelectorAll(".fh-name-filter")];
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    for (const input of boxes) {
      setter.call(input, "");
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    }
  });
  await win.waitForTimeout(400);
  await h.shoot("01-fh-filter");
});

await h.check("② 资料库排序切换", async () => {
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll(".sidebar .nav-item")].find((el) => (el.textContent ?? "").includes("资料库"));
    nav?.click();
  });
  await win.waitForTimeout(1500);
  const sort = await win.evaluate(() => ({
    chips: [...document.querySelectorAll(".lib-sort-switch button")].map((el) => (el.textContent ?? "").trim()),
    active: [...document.querySelectorAll(".lib-sort-switch button")].find((el) => el.classList.contains("active"))?.textContent?.trim()
  }));
  if (!sort.chips.includes("按时间") || !sort.chips.includes("按大小")) throw new Error(`排序 chips 缺失：${JSON.stringify(sort)}`);
  if (sort.active !== "时间" && sort.active !== "按时间") throw new Error(`默认排序应为按时间：${sort.active}`);
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll(".lib-sort-switch button")].find((el) => (el.textContent ?? "") === "按大小");
    btn?.click();
  });
  await win.waitForTimeout(400);
  const activeAfter = await win.evaluate(() => [...document.querySelectorAll(".lib-sort-switch button")].find((el) => el.classList.contains("active"))?.textContent?.trim());
  if (activeAfter !== "按大小") throw new Error(`切换后 active 未变：${activeAfter}`);
  await h.shoot("02-lib-sort");
});

await h.check("③ 文件历史 → 资料库联动按钮", async () => {
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll(".sidebar .nav-item")].find((el) => (el.textContent ?? "").includes("文件历史"));
    nav?.click();
  });
  await win.waitForTimeout(1200);
  const bridge = await win.evaluate(() => document.querySelector(".fh-to-artifacts") !== null);
  if (!bridge) throw new Error("反向跳转按钮未出现");
  await win.evaluate(() => {
    const btn = document.querySelector(".fh-to-artifacts");
    btn?.click();
  });
  await win.waitForTimeout(1200);
  const inLib = await win.evaluate(() => (document.body.textContent ?? "").includes("交付物") && document.querySelector(".lib-sort-switch") !== null);
  if (!inLib) throw new Error("点击后未跳到资料库");
  await h.shoot("03-bridge-to-lib");
});

await h.check("④ 回归：文件历史核心操作仍在", async () => {
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll(".sidebar .nav-item")].find((el) => (el.textContent ?? "").includes("文件历史"));
    nav?.click();
  });
  await win.waitForTimeout(1200);
  const core = await win.evaluate(() => ({
    head: (document.body.textContent ?? "").includes("文件历史 ·"),
    review: [...document.querySelectorAll("button")].some((el) => (el.textContent ?? "").includes("审阅"))
  }));
  if (!core.head && !core.review) throw new Error("文件历史页核心元素缺失（回归）");
  await h.shoot("04-fh-core");
});

await h.finish();
mock.close().catch(() => {});
