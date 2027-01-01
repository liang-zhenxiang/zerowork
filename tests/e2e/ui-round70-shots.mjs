// 第七十轮截图：2 张（上次刷新时间戳 / 统计页本体回归）
import { createHarness } from "./lib/harness.mjs";

const h = createHarness({ name: "ui-round70-shots", shots: true });

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);

await h.check("① 统计页「上次刷新」时间戳", async () => {
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll("button")].find((el) => (el.textContent ?? "").trim() === "统计");
    nav?.click();
  });
  await win.waitForTimeout(2500);
  // 「刷新」按钮（真实挂载标记）出现后才断言
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll("button")].find((el) => (el.textContent ?? "").trim() === "刷新");
    if (btn === undefined) throw new Error("统计页刷新按钮未挂载（等待不足）");
  });
  const hasTs = await win.evaluate(() => [...document.querySelectorAll(".stat-hint")].some((el) => (el.textContent ?? "").includes("上次刷新")));
  if (!hasTs) throw new Error("「上次刷新」时间戳未出现");
  await h.shoot("01-refresh-ts");
});

await h.check("② 统计页本体回归（概览区或空态卡渲染）", async () => {
  const ok = await win.evaluate(() => {
    const t = document.body.textContent ?? "";
    /* 空工作区无数据：时间戳 hint 出现即代表统计页本体挂载成功（概览区 /
       空态卡都建立在之上）。 */
    return t.includes("上次刷新") && (t.includes("概览") || t.includes("还没有数据") || t.includes("暂无历史任务"));
  });
  if (!ok) throw new Error("统计页本体渲染异常（既无概览也无空态卡）");
  await h.shoot("02-stats-body");
});

await h.finish();
