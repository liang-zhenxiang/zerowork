// 第五十二轮截图：3 张（触发方式切换 / 目录+模式字段 / 表单校验）
import { createHarness, waitUntil } from "./lib/harness.mjs";

const h = createHarness({ name: "ui-round52-shots", shots: true });

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);
await h.dismissWhatsNew();

await h.check("① 触发方式切换 chips", async () => {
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
  const chips = await win.evaluate(() => [...document.querySelectorAll(".audit-time-chips .audit-chip")].map((el) => (el.textContent ?? "").trim()));
  if (!chips.includes("定时运行") || !chips.includes("文件变化时运行")) throw new Error(`触发方式 chips 缺失：${JSON.stringify(chips)}`);
  // 切到文件触发
  await win.evaluate(() => {
    const chip = [...document.querySelectorAll(".audit-time-chips .audit-chip")].find((el) => (el.textContent ?? "") === "文件变化时运行");
    chip?.click();
  });
  await win.waitForTimeout(400);
  const dirField = await win.evaluate(() => document.querySelector("#auto-watchdir") !== null);
  if (!dirField) throw new Error("切文件触发后目录字段未出现");
  await h.shoot("01-trigger-type");
});

await h.check("② 文件触发器必填校验", async () => {
  await win.evaluate(() => {
    const setV = (el, val) => {
      const proto = el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
      setter.call(el, val);
      el.dispatchEvent(new window.Event("input", { bubbles: true }));
    };
    setV(document.querySelector("#auto-name"), "文件触发验证");
    const ta = [...document.querySelectorAll("textarea")].find((el) => el.getBoundingClientRect().width > 0);
    setV(ta, "监视文件变化时运行");
    // watchDir 留空
  });
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll("button")].find((el) => (el.textContent ?? "").includes("保存"));
    btn?.click();
  });
  await win.waitForTimeout(600);
  /* 校验按顺序：name/prompt 先于 watchDir——先把 name/prompt 填上再点保存，
     「请填写监视目录」才会出现。 */
  await win.evaluate(() => {
    const setV = (el, val) => {
      const proto = el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
      setter.call(el, val);
      el.dispatchEvent(new window.Event("input", { bubbles: true }));
    };
    setV(document.querySelector("#auto-name"), "文件触发验证");
    const ta = [...document.querySelectorAll("textarea")].find((el) => el.getBoundingClientRect().width > 0);
    setV(ta, "监视文件变化时运行");
  });
  await win.evaluate(() => {
    const cwd = document.querySelector("#auto-cwd");
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(cwd, "/tmp");
    cwd.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll("button")].find((el) => (el.textContent ?? "").includes("保存"));
    btn?.click();
  });
  await win.waitForTimeout(600);
  const err = await win.evaluate(() => (document.body.textContent ?? "").includes("请填写监视目录"));
  if (!err) throw new Error("目录必填校验未出现");
  await h.shoot("02-validation");
});

await h.check("③ 定时类型回归（切回定时后 schedule 字段恢复）", async () => {
  await win.evaluate(() => {
    const chip = [...document.querySelectorAll(".audit-time-chips .audit-chip")].find((el) => (el.textContent ?? "") === "定时运行");
    chip?.click();
  });
  await win.waitForTimeout(400);
  const scheduleBack = await win.evaluate(() => (document.body.textContent ?? "").includes("每天") || document.querySelector("select") !== null);
  if (!scheduleBack) throw new Error("切回定时后 schedule 字段未恢复");
  await h.shoot("03-schedule-regression");
});

await h.finish();
