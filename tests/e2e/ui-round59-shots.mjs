// 第五十九轮截图：2 张（速令历史下拉 / 历史点选回填）
import { createHarness } from "./lib/harness.mjs";

const h = createHarness({ name: "ui-round59-shots", shots: true });

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);

await h.check("① 速令历史下拉出现（有记录后）", async () => {
  await win.evaluate(() => { void window.kami.quickToggle?.(); });
  await win.waitForTimeout(1500);
  const pages = win.context().pages();
  let quick = null;
  for (const p of pages) {
    const ok = await p.evaluate(() => document.querySelector(".quick-shell") !== null).catch(() => false);
    if (ok) { quick = p; break; }
  }
  if (quick === null) throw new Error("速令浮窗未找到");
  const inputSel = 'textarea[aria-label="速令输入"]';
  await quick.waitForSelector(inputSel, { timeout: 8000 });
  // 无历史时不显示按钮（初始态）
  const noHistory = await quick.evaluate(() => document.querySelector(".quick-history-btn") === null);
  if (!noHistory) throw new Error("无历史时不应显示历史按钮");
  // 填入并发起执行（记录历史）——无模型会失败但历史已记
  await quick.fill(inputSel, "历史验证第一条");
  await quick.evaluate(() => {
    const btn = document.querySelector(".quick-run-btn");
    btn?.click();
  });
  await quick.waitForTimeout(1500);
  const hasHistory = await quick.evaluate(() => document.querySelector(".quick-history-btn") !== null);
  if (!hasHistory) throw new Error("执行后历史按钮未出现");
  // 打开历史下拉
  await quick.evaluate(() => {
    const btn = document.querySelector(".quick-history-btn");
    btn?.click();
  });
  await quick.waitForTimeout(400);
  const items = await quick.evaluate(() => [...document.querySelectorAll(".quick-history-item")].map((el) => (el.textContent ?? "").trim()));
  if (items.length !== 1 || !items[0].includes("历史验证第一条")) throw new Error(`历史条目不对：${JSON.stringify(items)}`);
  await quick.screenshot({ path: `${h.SHOT_DIR}/01-history.png` });
});

await h.check("② 历史点选回填输入", async () => {
  const pages = win.context().pages();
  let quick = null;
  for (const p of pages) {
    const ok = await p.evaluate(() => document.querySelector(".quick-history-list") !== null).catch(() => false);
    if (ok) { quick = p; break; }
  }
  if (quick === null) throw new Error("历史下拉不在了");
  await quick.evaluate(() => {
    // 先清空输入
    const ta = document.querySelector('textarea[aria-label="速令输入"]');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
    setter.call(ta, "");
    ta.dispatchEvent(new window.Event("input", { bubbles: true }));
    const item = document.querySelector(".quick-history-item");
    item?.click();
  });
  await quick.waitForTimeout(400);
  const val = await quick.evaluate(() => document.querySelector('textarea[aria-label="速令输入"]')?.value ?? "");
  if (!val.includes("历史验证第一条")) throw new Error(`点选未回填：${val}`);
  const closed = await quick.evaluate(() => document.querySelector(".quick-history-list") === null);
  if (!closed) throw new Error("点选后下拉未收起");
  await quick.screenshot({ path: `${h.SHOT_DIR}/02-refilled.png` });
});

await h.finish();
