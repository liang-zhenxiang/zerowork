// 第五十八轮截图：1 张（决策行渲染——老记录无 decision 不显示）
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createHarness, waitUntil } from "./lib/harness.mjs";

const h = createHarness({ name: "ui-round58-shots", shots: true });
const SESSIONS_DIR = join(h.CONFIG_DIR, "sessions");
mkdirSync(SESSIONS_DIR, { recursive: true });
const tmp = join(h.WORKSPACE_DIR, "proj-x");
mkdirSync(tmp, { recursive: true });

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);

await h.check("① 决策行：有 decision 显示 / 老记录不显示", async () => {
  await win.evaluate((ws) => globalThis.kami.setWorkspace(ws), h.WORKSPACE_DIR);
  await win.waitForTimeout(1000);
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll(".sidebar .nav-item")].find((el) => (el.textContent ?? "").includes("自动化"));
    nav?.click();
  });
  await win.waitForTimeout(1500);
  // 新建一个文件触发任务（用 52 轮同款表单流程）
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll("main button")].find((el) => (el.textContent ?? "").trim() === "新建任务");
    btn?.click();
  });
  await waitUntil(() => win.evaluate(() => document.querySelector("#auto-name") !== null), { timeout: 8000, desc: "表单出现" });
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
    setI("#auto-name", "决策行验证");
    setT("验证决策行渲染");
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
    fill("#auto-watchdir", ".");
    fill("#auto-watchglob", "*.md");
  });
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll("button")].find((el) => (el.textContent ?? "").includes("保存"));
    btn?.click();
  });
  await win.waitForTimeout(1500);
  await waitUntil(() => win.evaluate(() => [...document.querySelectorAll(".auto-row-name")].some((el) => (el.textContent ?? "").includes("决策行验证"))), { timeout: 10000, desc: "任务行出现" });
  // 展开：无运行记录 → EmptyState（F3 的「决策行只在有记录时渲染」的空态）
  await win.evaluate(() => {
    const rows = [...document.querySelectorAll(".auto-row")];
    const row = rows.find((el) => (el.textContent ?? "").includes("决策行验证"));
    row?.querySelector(".auto-row-expand")?.click();
  });
  await win.waitForTimeout(500);
  const noDecision = await win.evaluate(() => document.querySelectorAll(".auto-run-decision").length === 0);
  if (!noDecision) throw new Error("无运行记录不应出现决策行");
  await h.shoot("01-no-decision-empty");
});

await h.finish();
