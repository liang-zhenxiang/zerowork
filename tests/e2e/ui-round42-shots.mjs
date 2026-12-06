// 第四十二轮截图：4 张（健康档案面板 / 趋势条 / 分组状态 / 复制报告）
import { createHarness, waitUntil } from "./lib/harness.mjs";

const h = createHarness({ name: "ui-round42-shots", shots: true });

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);
await h.dismissWhatsNew();

await h.check("① 诊断页健康档案面板出现", async () => {
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll(".sidebar .nav-item")].find((el) => (el.textContent ?? "").includes("诊断"));
    nav?.click();
  });
  await waitUntil(() => win.evaluate(() => document.querySelector(".health-groups") !== null), { timeout: 15000, desc: "健康档案面板出现" });
  await h.shoot("01-archive-panel");
});

await h.check("② 检查项分组四行状态", async () => {
  const groups = await win.evaluate(() => [...document.querySelectorAll(".health-group-row")].map((el) => ({
    label: (el.querySelector(".health-group-label")?.textContent ?? "").trim(),
    state: (el.querySelector(".health-group-state")?.textContent ?? "").trim()
  })));
  if (groups.length !== 4) throw new Error(`分组行数异常：${groups.length}`);
  const labels = groups.map((g) => g.label);
  if (!labels.includes("模型配置") || !labels.includes("内置运行时")) throw new Error(`分组标签缺失：${JSON.stringify(labels)}`);
  await h.shoot("02-groups");
});

await h.check("③ 历史趋势条持久化（刷新后仍在）", async () => {
  const before = await win.evaluate(() => JSON.parse(window.localStorage.getItem("zw:health-history") ?? "[]").length);
  if (before === 0) throw new Error("历史未落盘");
  await win.reload();
  await win.waitForTimeout(3000);
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll(".sidebar .nav-item")].find((el) => (el.textContent ?? "").includes("诊断"));
    nav?.click();
  });
  await waitUntil(() => win.evaluate(() => document.querySelector(".health-history") !== null), { timeout: 15000, desc: "趋势条重新渲染" });
  const bars = await win.evaluate(() => document.querySelectorAll(".health-history-col").length);
  if (bars === 0) throw new Error("刷新后趋势条为空");
  await h.shoot("03-history-persist");
});

await h.check("④ 复制诊断报告", async () => {
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll("button")].find((el) => (el.textContent ?? "").includes("复制诊断报告"));
    btn?.click();
  });
  await win.waitForTimeout(400);
  const label = await win.evaluate(() => [...document.querySelectorAll("button")].find((el) => (el.textContent ?? "").includes("已复制")) !== null);
  if (!label) throw new Error("复制反馈未出现");
  await h.shoot("04-copy-report");
});

await h.finish();
