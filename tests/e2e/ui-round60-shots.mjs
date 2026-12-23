// 第六十轮截图：3 张（名称排序 / 类型筛选持久化 / 懒加载显示更多）
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createHarness } from "./lib/harness.mjs";

const h = createHarness({ name: "ui-round60-shots", shots: true });
const SESSIONS_DIR = join(h.CONFIG_DIR, "sessions");
mkdirSync(SESSIONS_DIR, { recursive: true });
const tmp = join(h.WORKSPACE_DIR, "proj-x");
mkdirSync(tmp, { recursive: true });

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);

await h.check("① 按名称排序（第三档切换）", async () => {
  await win.evaluate((ws) => globalThis.kami.setWorkspace(ws), h.WORKSPACE_DIR);
  await win.waitForTimeout(1000);
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll(".sidebar .nav-item")].find((el) => (el.textContent ?? "").includes("资料库"));
    nav?.click();
  });
  await win.waitForTimeout(2000);
  const btn = await win.evaluate(() => [...document.querySelectorAll(".lib-sort-switch button")].some((el) => (el.textContent ?? "").trim() === "按名称"));
  if (!btn) throw new Error("「按名称」排序按钮缺失");
  await win.evaluate(() => {
    const b = [...document.querySelectorAll(".lib-sort-switch button")].find((el) => (el.textContent ?? "").trim() === "按名称");
    b?.click();
  });
  await win.waitForTimeout(400);
  const active = await win.evaluate(() => [...document.querySelectorAll(".lib-sort-switch button")].find((el) => (el.textContent ?? "").trim() === "按名称")?.className ?? "");
  if (!active.includes("active")) throw new Error("点击后未激活");
  await h.shoot("01-name-sort");
});

await h.check("② 类型筛选持久化（localStorage）", async () => {
  await win.evaluate(() => {
    const sel = document.querySelector(".lib-filter select");
    if (sel !== null) {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value").set;
      const option = [...sel.options].find((o) => o.value !== "all");
      setter.call(sel, option?.value ?? "");
      sel.dispatchEvent(new window.Event("change", { bubbles: true }));
    }
  });
  await win.waitForTimeout(500);
  const saved = await win.evaluate(() => window.localStorage.getItem("zw:library-type"));
  if (saved === null) throw new Error("类型筛选未写入 localStorage");
  await h.shoot("02-type-persisted");
});

await h.check("③ 懒加载显示更多（超过 60 个才出现——此处验证空态不出现）", async () => {
  const noMore = await win.evaluate(() => document.querySelectorAll(".lib-load-more").length === 0);
  if (!noMore) throw new Error("少量产物不应出现「显示更多」");
  await h.shoot("03-no-load-more");
});

await h.finish();
