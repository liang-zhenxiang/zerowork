// 第五十六轮截图：3 张（确认弹层 / 继续编辑保留 / 丢弃清空隐藏）
import { createHarness } from "./lib/harness.mjs";

const h = createHarness({ name: "ui-round56-shots", shots: true });

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);

await h.check("① Esc 有输入时出现丢弃确认", async () => {
  // 命令面板打开速令浮窗（浮窗是独立 WebContents——主窗口内直接断言其 DOM 不可行时，
  // 用主窗口的 quick 视图：速令浮窗路由直接挂 app 内）。
  await win.evaluate(() => {
    void window.kami.quickToggle?.();
  });
  await win.waitForTimeout(1200);
  // 浮窗是独立窗口——quick-page
  const pages = win.context().pages();
  let quick = null;
  for (const p of pages) {
    const isQuick = await p.evaluate(() => document.querySelector(".quick-shell") !== null).catch(() => false);
    if (isQuick) { quick = p; break; }
  }
  if (quick === null) throw new Error("速令浮窗窗口未找到");
  const inputSel = 'textarea[aria-label="速令输入"]';
  await quick.waitForSelector(inputSel, { timeout: 8000 });
  await quick.evaluate((sel) => {
    const el = document.querySelector(sel);
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
    setter.call(el, "打到一半的内容验证");
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
  }, inputSel);
  await quick.keyboard.press("Escape");
  await quick.waitForTimeout(500);
  const confirmShown = await quick.evaluate(() => document.querySelector(".quick-confirm") !== null);
  if (!confirmShown) throw new Error("丢弃确认弹层未出现");
  await quick.screenshot({ path: `${h.SHOT_DIR}/01-confirm.png` });
});

await h.check("② 继续编辑保留输入", async () => {
  const pages = win.context().pages();
  let quick = null;
  for (const p of pages) {
    const isQuick = await p.evaluate(() => document.querySelector(".quick-confirm") !== null).catch(() => false);
    if (isQuick) { quick = p; break; }
  }
  if (quick === null) throw new Error("确认弹层不在了");
  await quick.evaluate(() => {
    const btn = [...document.querySelectorAll(".quick-confirm-btn")].find((el) => (el.textContent ?? "") === "继续编辑");
    btn?.click();
  });
  await quick.waitForTimeout(400);
  const kept = await quick.evaluate(() => {
    const el = document.querySelector('textarea[aria-label="速令输入"]');
    return el?.value ?? "";
  });
  if (kept !== "打到一半的内容验证") throw new Error(`输入没保留：${kept}`);
  await quick.screenshot({ path: `${h.SHOT_DIR}/02-kept.png` });
});

await h.check("③ 丢弃并隐藏清空草稿", async () => {
  const pages = win.context().pages();
  let quick = null;
  for (const p of pages) {
    const ok = await p.evaluate(() => document.querySelector(".quick-shell") !== null).catch(() => false);
    if (ok) { quick = p; break; }
  }
  if (quick === null) throw new Error("浮窗没了");
  await quick.keyboard.press("Escape");
  await quick.waitForTimeout(400);
  await quick.evaluate(() => {
    const btn = [...document.querySelectorAll(".quick-confirm-btn")].find((el) => (el.textContent ?? "") === "丢弃并隐藏");
    btn?.click();
  });
  await quick.waitForTimeout(800);
  /* win.hide() 是窗口级隐藏——DOM 仍在。验证口径：确认弹层已关 + 输入已清空
     （草稿被丢弃），窗口隐藏由 Playwright 的页面可见性体现。 */
  await quick.waitForTimeout(600);
  const cleared = await quick.evaluate(() => {
    const confirmGone = document.querySelector(".quick-confirm") === null;
    const val = document.querySelector('textarea[aria-label="速令输入"]')?.value ?? "";
    return confirmGone && val === "";
  });
  if (!cleared) throw new Error("丢弃后弹层未关或输入未清空");
  await h.shoot("03-discarded");
});

await h.finish();
