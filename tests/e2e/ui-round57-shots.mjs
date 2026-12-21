// 第五十七轮截图：3 张（复制按钮与副本编辑器 / 预览自动刷新 / 变更后刷新）
import { createHarness, waitUntil } from "./lib/harness.mjs";

const h = createHarness({ name: "ui-round57-shots", shots: true });

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);
// 设工作区（剧本存在工作区 .zerowork/playbooks 下）
await win.evaluate((ws) => globalThis.kami.setWorkspace(ws), h.WORKSPACE_DIR);
await win.waitForTimeout(1200);

await h.check("① 剧本卡复制按钮 → 副本编辑器（名称带副本后缀）", async () => {
  // 进入剧本页
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll(".sidebar .nav-item")].find((el) => (el.textContent ?? "").includes("剧本"));
    nav?.click();
  });
  await waitUntil(() => win.evaluate(() => document.querySelector(".playbook-card") !== null || (document.body.textContent ?? "").includes("还没有剧本")), { timeout: 10000, desc: "剧本页加载" });
  const hasCard = await win.evaluate(() => document.querySelector(".playbook-card") !== null);
  if (!hasCard) {
    // 从示例创建一份（空态引导直达——F7 查重达标项顺便验证）
    await win.evaluate(() => {
      const btn = [...document.querySelectorAll("button")].find((el) => (el.textContent ?? "").trim() === "从示例开始");
      btn?.click();
    });
    await win.waitForTimeout(1200);
    await waitUntil(() => win.evaluate(() => document.querySelector(".playbook-sample-create") !== null), { timeout: 10000, desc: "示例列表出现" });
    await win.evaluate(() => {
      const btn = document.querySelector(".playbook-sample-create");
      btn?.click();
    });
    await waitUntil(() => win.evaluate(() => document.querySelector(".playbook-card") !== null), { timeout: 15000, desc: "示例剧本创建" });
  }
  // 点第一张卡的「复制」
  await win.evaluate(() => {
    const card = document.querySelector(".playbook-card");
    const btn = [...(card?.querySelectorAll("button") ?? [])].find((el) => (el.textContent ?? "").trim() === "复制");
    btn?.click();
  });
  await win.waitForTimeout(600);
  const editor = await win.evaluate(() => {
    const nameInput = document.querySelector("#playbook-name");
    return nameInput !== null ? nameInput.value : null;
  });
  if (editor === null) throw new Error("复制后编辑器未打开");
  if (!editor.includes("副本")) throw new Error(`副本名称缺「副本」后缀：${editor}`);
  const idCleared = await win.evaluate(() => document.querySelector(".playbook-id-hint") !== null);
  if (!idCleared) throw new Error("副本应走新建路径（显示 slug 提示）");
  await h.shoot("01-duplicate-editor");
});

await h.check("② 保存副本 → 新卡片出现", async () => {
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll(".playbook-form-actions button")].find((el) => (el.textContent ?? "").includes("保存"));
    btn?.click();
  });
  await win.waitForTimeout(1200);
  await waitUntil(() => win.evaluate(() => [...document.querySelectorAll(".playbook-card-name")].filter((el) => (el.textContent ?? "").includes("副本")).length >= 1), { timeout: 10000, desc: "副本卡片出现" });
  const count = await win.evaluate(() => [...document.querySelectorAll(".playbook-card-name")].filter((el) => (el.textContent ?? "").includes("副本")).length);
  if (count !== 1) throw new Error(`副本卡片数不对：${count}`);
  await h.shoot("02-duplicate-saved");
});

await h.check("③ 运行表单变量变化后预览自动刷新", async () => {
  // 打开第一张卡的运行表单，先手动预览一次，然后改变量值，等 600ms 断言预览更新
  await win.evaluate(() => {
    const card = [...document.querySelectorAll(".playbook-card")][0];
    const btn = [...(card?.querySelectorAll("button") ?? [])].find((el) => (el.textContent ?? "").trim() === "运行");
    btn?.click();
  });
  await waitUntil(() => win.evaluate(() => document.querySelector(".playbook-run-card") !== null), { timeout: 10000, desc: "运行表单打开" });
  // 找第一个输入项填初值
  const hasInput = await win.evaluate(() => document.querySelector(".playbook-run-input") !== null);
  if (!hasInput) throw new Error("剧本无输入项——预览自动刷新无从验证");
  // 先填初值（必填校验），再点预览
  await win.evaluate(() => {
    const input = document.querySelector(".playbook-run-input");
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
    setter.call(input, "初值");
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll(".playbook-run-card button")].find((el) => (el.textContent ?? "").trim() === "预览");
    btn?.click();
  });
  await waitUntil(() => win.evaluate(() => document.querySelector(".playbook-run-preview") !== null), { timeout: 15000, desc: "初始预览出现" });
  const before = await win.evaluate(() => document.querySelector(".playbook-run-preview")?.textContent ?? "");
  // 改变量
  await win.evaluate(() => {
    const input = document.querySelector(".playbook-run-input");
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
    setter.call(input, `${input.value}-更新`);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  // 400ms 防抖 + IPC 往返
  await win.waitForTimeout(1800);
  const after = await win.evaluate(() => document.querySelector(".playbook-run-preview")?.textContent ?? "");
  if (before === after) throw new Error("变量变化后预览未自动刷新");
  if (!after.includes("-更新")) throw new Error(`预览未包含新值：${after.slice(0, 120)}`);
  await h.shoot("03-preview-refresh");
});

await h.finish();
