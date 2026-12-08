// 第四十四轮截图：3 张（片段截断 / 启动淡入+打点 / 健康缓存复用）
import { createHarness, waitUntil } from "./lib/harness.mjs";

const h = createHarness({ name: "ui-round44-shots", shots: true });

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);
await h.dismissWhatsNew();

await h.check("① 片段列表 >50 条截断提示", async () => {
  await win.evaluate(() => {
    const many = Array.from({ length: 55 }, (_, i) => ({ text: `片段 ${i + 1}`, tag: "" }));
    window.localStorage.setItem("zw:snippets", JSON.stringify(many));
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
  await waitUntil(() => win.evaluate(() => document.querySelector(".snippet-manage-list") !== null), { timeout: 8000, desc: "片段管理区出现" });
  const state = await win.evaluate(() => ({
    rows: document.querySelectorAll(".snippet-manage-row").length,
    hint: (document.body.textContent ?? "").includes("已显示前 50 条")
  }));
  if (state.rows !== 50) throw new Error(`截断后应显示 50 行：${state.rows}`);
  if (!state.hint) throw new Error("截断提示未出现");
  await h.shoot("01-snippet-truncated");
});

await h.check("② 启动淡入与打点存在", async () => {
  await win.evaluate(() => document.querySelector(".settings-card-close")?.click());
  await win.waitForTimeout(400);
  const state = await win.evaluate(() => {
    const marks = window.performance.getEntriesByName("zerowork:first-list");
    return { marks: marks.length, appClass: document.querySelector(".app") !== null };
  });
  if (state.appClass !== true) throw new Error("app 容器丢失（回归）");
  if (state.marks === 0) throw new Error("首屏打点未记录");
  await h.shoot("02-startup");
});

await h.check("③ 健康缓存：二次打开诊断页直接复用", async () => {
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll(".sidebar .nav-item")].find((el) => (el.textContent ?? "").includes("诊断"));
    nav?.click();
  });
  await waitUntil(() => win.evaluate(() => document.querySelector(".health-groups") !== null), { timeout: 15000, desc: "健康档案出现" });
  const cached = await win.evaluate(() => window.localStorage.getItem("zw:health-cache") !== null);
  if (!cached) throw new Error("健康缓存未写入");
  // 离开再回（60s 内 → 应直接复用缓存）
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll(".sidebar .nav-item")].find((el) => (el.textContent ?? "").includes("资料库"));
    nav?.click();
  });
  await win.waitForTimeout(800);
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll(".sidebar .nav-item")].find((el) => (el.textContent ?? "").includes("诊断"));
    nav?.click();
  });
  await win.waitForTimeout(600);
  const fast = await win.evaluate(() => document.querySelector(".health-groups") !== null);
  if (!fast) throw new Error("二次打开健康档案未复用");
  await h.shoot("03-health-cache");
});

await h.finish();
