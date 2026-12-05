// 第四十一轮截图：4 张（上次运行时间 / 提示词预览 / 导出 / 空列表头部按钮）
import { createHarness, waitUntil } from "./lib/harness.mjs";

const h = createHarness({ name: "ui-round41-shots", shots: true });

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);
await h.dismissWhatsNew();

await h.check("① 自动化页头部导出/导入按钮", async () => {
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll(".sidebar .nav-item")].find((el) => (el.textContent ?? "").includes("自动化"));
    nav?.click();
  });
  await win.waitForTimeout(1500);
  const buttons = await win.evaluate(() => [...document.querySelectorAll("button")].map((el) => (el.textContent ?? "").trim()));
  if (!buttons.includes("导出")) throw new Error("缺「导出」按钮");
  if (!buttons.includes("导入")) throw new Error("缺「导入」按钮");
  await h.shoot("01-head-buttons");
});

await h.check("② 空列表与空态", async () => {
  const empty = await win.evaluate(() => (document.body.textContent ?? "").match(/还没有|暂无|为空|没有/) !== null || document.querySelectorAll(".auto-row").length === 0);
  if (!empty) throw new Error("空态或空列表判断失败");
  await h.shoot("02-empty");
});

await h.check("③ 新建自动化 → 上次运行与提示词预览", async () => {
  // 打开新建表单（按钮文本是「新建任务」），等 #auto-name 挂上
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll("main button")].find((el) => (el.textContent ?? "").trim() === "新建任务");
    btn?.click();
  });
  await waitUntil(() => win.evaluate(() => document.querySelector("#auto-name") !== null), { timeout: 8000, desc: "新建表单出现" });
  const filled = await win.evaluate(() => {
    const setV = (el, val) => {
      const proto = el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
      setter.call(el, val);
      el.dispatchEvent(new window.Event("input", { bubbles: true }));
    };
    const name = document.querySelector("#auto-name");
    const prompt = document.querySelector("#auto-prompt");
    const cwd = document.querySelector("#auto-cwd");
    if (name === null || prompt === null || cwd === void 0) return { fail: `name=${name !== null} prompt=${prompt !== null} cwd=${cwd !== void 0}` };
    setV(name, "四十一轮验证任务");
    setV(prompt, "这是一段用于验证提示词预览功能的较长提示词，会展示前一百字的截断效果，超过部分用省略号表示。");
    setV(cwd, "/tmp");
    return { ok: true };
  });
  if (filled.fail !== void 0) throw new Error(`表单字段未找到：${filled.fail}`);
  // 保存
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll("button")].find((el) => (el.textContent ?? "").includes("保存"));
    btn?.click();
  });
  await win.waitForTimeout(2000);
  await waitUntil(() => win.evaluate(() => document.querySelector(".auto-row") !== null), { timeout: 15000, desc: "自动化行出现" });
  // 展开
  await win.evaluate(() => {
    const expand = document.querySelector(".auto-row-expand");
    expand?.click();
  });
  await win.waitForTimeout(400);
  const preview = await win.evaluate(() => {
    const p = document.querySelector(".auto-row-prompt");
    return p === null ? null : (p.textContent ?? "").slice(0, 30);
  });
  if (preview === null) throw new Error("提示词预览未出现");
  if (!preview.includes("这是一段用于验证")) throw new Error(`预览内容不对：${preview}`);
  await h.shoot("03-prompt-preview");
});

await h.check("④ 导出触发下载（Blob）", async () => {
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll("button")].find((el) => (el.textContent ?? "") === "导出");
    btn?.click();
  });
  await waitUntil(() => win.evaluate(() => [...document.querySelectorAll(".toast")].some((el) => (el.textContent ?? "").includes("已导出"))), { timeout: 8000, desc: "导出 toast 出现" });
  await h.shoot("04-export-toast");
});

await h.finish();
