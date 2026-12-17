// 第五十三轮截图：2 张（文件触发器配置详情展开 / 定时任务回归）
import { createHarness, waitUntil } from "./lib/harness.mjs";

const h = createHarness({ name: "ui-round53-shots", shots: true });

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);

await h.check("① 文件触发器展开区显示完整配置", async () => {
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll(".sidebar .nav-item")].find((el) => (el.textContent ?? "").includes("自动化"));
    nav?.click();
  });
  await win.waitForTimeout(1500);
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll("main button")].find((el) => (el.textContent ?? "").trim() === "新建任务");
    btn?.click();
  });
  await waitUntil(() => win.evaluate(() => document.querySelector("#auto-name") !== null), { timeout: 8000, desc: "表单出现" });
  // 切文件触发 + 填字段（先填通用字段，切类型，补文件字段）+ 保存
  await win.evaluate(() => {
    const setI = (sel, val) => {
      const el = document.querySelector(sel);
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      setter.call(el, val);
      el.dispatchEvent(new window.Event("input", { bubbles: true }));
    };
    const setT = (val) => {
      const ta = [...document.querySelectorAll("textarea")].find((el) => el.getBoundingClientRect().width > 0);
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
      setter.call(ta, val);
      ta.dispatchEvent(new window.Event("input", { bubbles: true }));
    };
    setI("#auto-name", "配置详情验证");
    setT("监视 reports 目录");
    setI("#auto-cwd", "/tmp");
    const chip = [...document.querySelectorAll(".audit-time-chips .audit-chip")].find((el) => (el.textContent ?? "") === "文件变化时运行");
    chip?.click();
  });
  await win.waitForTimeout(300);
  await win.evaluate(() => {
    const fill = (sel, val) => {
      const el = document.querySelector(sel);
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      setter.call(el, val);
      el.dispatchEvent(new window.Event("input", { bubbles: true }));
    };
    fill("#auto-watchdir", "reports");
    fill("#auto-watchglob", "*.md,*.docx");
  });
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll("button")].find((el) => (el.textContent ?? "").includes("保存"));
    btn?.click();
  });
  await waitUntil(() => win.evaluate(() => [...document.querySelectorAll(".auto-row-name")].some((el) => (el.textContent ?? "").includes("配置详情验证"))), { timeout: 10000, desc: "触发器行出现" });
  await win.evaluate(() => {
    const rows = [...document.querySelectorAll(".auto-row")];
    const row = rows.find((el) => (el.textContent ?? "").includes("配置详情验证"));
    row?.querySelector(".auto-row-expand")?.click();
  });
  await waitUntil(() => win.evaluate(() => document.querySelector(".auto-trigger-config") !== null), { timeout: 8000, desc: "配置详情出现" });
  const config = await win.evaluate(() => [...document.querySelectorAll(".auto-trigger-config li")].map((el) => (el.textContent ?? "").replace(/\s+/g, " ").trim()));
  const joined = config.join(" | ");
  if (!joined.includes("reports")) throw new Error(`配置缺监视目录：${joined}`);
  if (!joined.includes(".md")) throw new Error(`配置缺扩展名：${joined}`);
  if (!joined.includes("60 秒")) throw new Error(`配置缺冷却：${joined}`);
  await h.shoot("01-config-detail");
});

await h.check("② 定时任务不显示配置块（回归）", async () => {
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll("main button")].find((el) => (el.textContent ?? "").trim() === "新建任务");
    btn?.click();
  });
  await win.waitForTimeout(800);
  await win.evaluate(() => {
    const setI = (sel, val) => {
      const el = document.querySelector(sel);
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      setter.call(el, val);
      el.dispatchEvent(new window.Event("input", { bubbles: true }));
    };
    const setT = (val) => {
      const ta = [...document.querySelectorAll("textarea")].find((el) => el.getBoundingClientRect().width > 0);
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
      setter.call(ta, val);
      ta.dispatchEvent(new window.Event("input", { bubbles: true }));
    };
    setI("#auto-name", "定时回归验证");
    setT("定时任务回归验证");
    setI("#auto-cwd", "/tmp");
  });
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll("button")].find((el) => (el.textContent ?? "").includes("保存"));
    btn?.click();
  });
  await win.waitForTimeout(1500);
  await waitUntil(() => win.evaluate(() => [...document.querySelectorAll(".auto-row-name")].some((el) => (el.textContent ?? "").includes("定时回归验证"))), { timeout: 10000, desc: "定时任务行出现" });
  await win.evaluate(() => {
    const rows = [...document.querySelectorAll(".auto-row")];
    const row = rows.find((el) => (el.textContent ?? "").includes("定时回归验证"));
    row?.querySelector(".auto-row-expand")?.click();
  });
  await win.waitForTimeout(500);
  const noConfig = await win.evaluate(() => document.querySelectorAll(".auto-trigger-config").length === 0);
  if (!noConfig) throw new Error("定时任务不应显示配置详情");
  await h.shoot("02-schedule-regression");
});

await h.finish();
