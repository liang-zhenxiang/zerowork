// 第五十四轮截图：2 张（复制路径按钮 / 等待文件变化提示）
import { createHarness, waitUntil } from "./lib/harness.mjs";

const h = createHarness({ name: "ui-round54-shots", shots: true });

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);

await h.check("① 复制路径按钮（运行记录文件列表）", async () => {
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
    setI("#auto-name", "复制路径验证");
    setT("验证复制路径按钮");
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
  await waitUntil(() => win.evaluate(() => [...document.querySelectorAll(".auto-row-name")].some((el) => (el.textContent ?? "").includes("复制路径验证"))), { timeout: 10000, desc: "触发器行出现" });
  // 无运行记录时不应出现复制按钮（F3 只在文件列表非空时出现）
  await win.evaluate(() => {
    const rows = [...document.querySelectorAll(".auto-row")];
    const row = rows.find((el) => (el.textContent ?? "").includes("复制路径验证"));
    row?.querySelector(".auto-row-expand")?.click();
  });
  await win.waitForTimeout(500);
  const noCopy = await win.evaluate(() => document.querySelectorAll(".auto-run-file-copy").length === 0);
  if (!noCopy) throw new Error("无运行记录不应出现复制按钮");
  await h.shoot("01-no-copy-empty");
});

await h.check("② 等待文件变化提示（无 runs 的文件任务 meta）", async () => {
  const hint = await win.evaluate(() => (document.body.textContent ?? "").includes("等待文件变化"));
  if (!hint) throw new Error("「等待文件变化」提示缺失");
  await h.shoot("02-waiting-hint");
});

await h.finish();
