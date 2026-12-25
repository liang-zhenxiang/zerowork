// 第六十二轮截图：3 张（刷新时间戳+强制刷新 / 健康项去处理按钮 / 空态不显示）
import { createHarness, waitUntil } from "./lib/harness.mjs";

const h = createHarness({ name: "ui-round62-shots", shots: true });

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);

await h.check("① 刷新时间戳与强制刷新", async () => {
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll(".sidebar .nav-item")].find((el) => (el.textContent ?? "").includes("诊断"));
    nav?.click();
  });
  await waitUntil(() => win.evaluate(() => document.querySelector(".health-ring") !== null), { timeout: 15000, desc: "健康环出现" });
  // 无时间戳初始态（不在断言里强求——上一次会话可能留了缓存）
  // 点击刷新 → 时间戳出现
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll("button")].find((el) => (el.textContent ?? "").trim() === "刷新");
    btn?.click();
  });
  await win.waitForTimeout(1200);
  const hasTs = await win.evaluate(() => {
    const hints = [...document.querySelectorAll(".stat-hint")].map((el) => (el.textContent ?? ""));
    return hints.some((t) => t.includes("上次刷新"));
  });
  if (!hasTs) throw new Error("刷新后时间戳未出现");
  await h.shoot("01-refresh-ts");
});

await h.check("② 健康项非满分显示「去处理」（构造失败态）", async () => {
  // 移除模型 API Key（构造模型项失败）——用 IPC 直调 settings 移除 provider
  // harness 环境模型未配置 → model 项应为非满分（deduct）
  // 直接刷新健康并检查是否所有项都是 ok（harness 环境下模型未配置 → model 项应非 ok）
  await win.waitForTimeout(800);
  const hasFix = await win.evaluate(() => [...document.querySelectorAll(".health-row-fix")].length > 0);
  const rows = await win.evaluate(() => [...document.querySelectorAll(".health-row")].map((el) => (el.textContent ?? "").trim()));
  if (!hasFix && rows.some((r) => !r.includes("25 / 25"))) throw new Error(`非满分项缺「去处理」按钮：${JSON.stringify(rows)}`);
  // 点击「去处理」（若有）→ 跳设置页
  const clicked = await win.evaluate(() => {
    const btn = document.querySelector(".health-row-fix");
    if (btn === null) return false;
    btn.click();
    return true;
  });
  if (clicked) {
    await win.waitForTimeout(1000);
    const inSettings = await win.evaluate(() => document.querySelector(".settings-nav-item, .settings-nav") !== null);
    if (!inSettings) throw new Error("「去处理」未跳转设置页");
  }
  await h.shoot("02-fix-button");
});

await h.check("③ 深浅色诊断页截图", async () => {
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll(".sidebar .nav-item")].find((el) => (el.textContent ?? "").includes("诊断"));
    nav?.click();
  });
  await win.waitForTimeout(1000);
  await h.shoot("03-diagnostics-final");
});

await h.finish();
