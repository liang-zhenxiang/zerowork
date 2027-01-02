// 第七十一轮截图：2 张（语言对记忆 / 撤销按钮条件渲染）
import { createHarness, waitUntil } from "./lib/harness.mjs";

const h = createHarness({ name: "ui-round71-shots", shots: true });

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);

await h.check("① 语言对会话内记忆（切换后打开仍在）", async () => {
  await win.evaluate((ws) => globalThis.kami.setWorkspace(ws), h.WORKSPACE_DIR);
  await win.waitForTimeout(1000);
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll("button")].find((el) => (el.textContent ?? "").trim() === "双语翻译台");
    nav?.click();
  });
  await waitUntil(() => win.evaluate(() => document.querySelector(".translation-select") !== null), { timeout: 10000, desc: "翻译台打开" });
  // 改目标语言为 en
  await win.evaluate(() => {
    const sel = document.querySelector(".translation-select");
    if (sel === null) throw new Error("目标语言下拉不存在");
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value").set;
    const enOption = [...sel.options].find((o) => (o.value ?? "").startsWith("en")) ?? [...sel.options][1];
    setter.call(sel, enOption.value);
    sel.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
  await win.waitForTimeout(500);
  const saved = await win.evaluate(() => window.sessionStorage.getItem("zw:translation-target"));
  if (saved === null || saved === "zh-CN") throw new Error(`语言选择未持久化：${saved}`);
  // 离开再进入
  await win.evaluate(() => {
    const btn = document.querySelector('[aria-label="返回"]');
    btn?.click();
  });
  await win.waitForTimeout(800);
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll("button")].find((el) => (el.textContent ?? "").trim() === "双语翻译台");
    nav?.click();
  });
  await waitUntil(() => win.evaluate(() => document.querySelector(".translation-select") !== null), { timeout: 10000, desc: "翻译台重开" });
  const restored = await win.evaluate(() => document.querySelector(".translation-select")?.value ?? "");
  if (restored === "zh-CN" || restored === "") throw new Error(`重开未恢复上次选择：${restored}`);
  await h.shoot("01-language-persist");
});

await h.check("② 无任务时无撤销按钮（条件渲染回归）", async () => {
  const noUndo = await win.evaluate(() => [...document.querySelectorAll("button")].filter((el) => (el.textContent ?? "").includes("撤销修改")).length === 0);
  if (!noUndo) throw new Error("无编辑态不应出现撤销按钮");
  await h.shoot("02-no-undo-empty");
});

await h.finish();
