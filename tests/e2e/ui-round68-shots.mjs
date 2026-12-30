// 第六十八轮截图：2 张（技能搜索框过滤 / 清空恢复全量）
import { createHarness } from "./lib/harness.mjs";

const h = createHarness({ name: "ui-round68-shots", shots: true });

await h.launch();
await h.dismissWhatsNew?.();
const win = h.window();
await win.waitForTimeout(2400);

await h.check("① 技能搜索框过滤", async () => {
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll(".sidebar-nav button")].find((el) => (el.textContent ?? "").trim().startsWith("专家·技能·连接器"));
    nav.click();
  });
  await win.waitForTimeout(2500);
  const d = await win.evaluate(() => ({
    mainClass: document.querySelector("main")?.className ?? "",
    tabs: document.querySelectorAll(".skills-tab").length
  }));
  console.log("CHECK1:", JSON.stringify(d));
  if (d.tabs === 0) throw new Error("tabs 仍为 0");
  const dbg = await win.evaluate(() => {
    const nav = [...document.querySelectorAll(".sidebar-nav button")].find((el) => (el.textContent ?? "").trim().startsWith("专家·技能·连接器"));
    if (nav === undefined) return { nav: "missing" };
    nav.click();
    return { nav: "clicked" };
  });
  console.log("DBG_NAV:", JSON.stringify(dbg));
  await win.waitForTimeout(2500);
  const dbg2 = await win.evaluate(() => {
    const tab = [...document.querySelectorAll(".skills-tab")].find((el) => (el.textContent ?? "").trim() === "技能");
    if (tab === undefined) return { tab: "missing", tabs: [...document.querySelectorAll(".skills-tab")].map((el) => (el.textContent ?? "").trim()) };
    tab.click();
    return { tab: "clicked" };
  });
  console.log("DBG_TAB:", JSON.stringify(dbg2));
  await win.waitForTimeout(800);
  const dbg3 = await win.evaluate(() => ({ search: document.querySelector(".skills-search") !== null, mainClass: document.querySelector("main")?.className ?? "" }));
  console.log("DBG3:", JSON.stringify(dbg3));
  if (dbg3.search !== true) throw new Error("技能搜索框未出现");
  await win.evaluate(() => {
    const input = document.querySelector(".skills-search");
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, "不存在的技能名XYZ");
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await win.waitForTimeout(400);
  const after = await win.evaluate(() => document.querySelectorAll(".skill-grid > *").length);
  if (after !== 0) throw new Error(`过滤后应 0 项：${after}`);
  await h.shoot("01-skill-search-filtered");
});

await h.check("② 清空搜索恢复全量", async () => {
  await win.evaluate(() => {
    const input = document.querySelector(".skills-search");
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, "");
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await win.waitForTimeout(400);
  const restored = await win.evaluate(() => document.querySelectorAll(".skill-grid > *").length);
  if (restored === 0) throw new Error("清空后未恢复全量");
  await h.shoot("02-search-cleared");
});

await h.finish();
