// 第四十七轮截图：3 张（hover 快捷入口 / 重命名直达 / 移除确认流）
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHarness, waitUntil } from "./lib/harness.mjs";

const h = createHarness({ name: "ui-round47-shots", shots: true });
const SESSIONS_DIR = join(h.CONFIG_DIR, "sessions");
mkdirSync(SESSIONS_DIR, { recursive: true });
const tmp = join(h.WORKSPACE_DIR, "proj-x");
mkdirSync(tmp, { recursive: true });
const id = "aaaaaaaa-4747-4aaa-8aaa-aaaaaaaaaaa1";
const t0 = Date.now();
const lines = [JSON.stringify({ type: "session", version: 3, id, timestamp: new Date(t0).toISOString(), cwd: tmp, title: "空间操作验证" })];
lines.push(JSON.stringify({ type: "message", id: `${id}-m0`, parentId: null, timestamp: new Date(t0).toISOString(), message: { role: "user", content: [{ type: "text", text: "first" }] } }));
writeFileSync(join(SESSIONS_DIR, "s1.jsonl"), lines.join("\n") + "\n");

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);
await h.dismissWhatsNew();

await h.check("① hover 快捷入口含改名/移除", async () => {
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll(".sidebar .nav-item")].find((el) => (el.textContent ?? "").includes("项目"));
    nav?.click();
  });
  await waitUntil(() => win.evaluate(() => document.querySelectorAll(".space-group").length >= 1), { timeout: 10000, desc: "空间组出现" });
  const labels = await win.evaluate(() => {
    const actions = document.querySelector(".space-group-actions");
    return [...(actions?.querySelectorAll("button") ?? [])].map((el) => el.getAttribute("aria-label"));
  });
  if (!labels.includes("重命名空间")) throw new Error(`缺「重命名空间」：${JSON.stringify(labels)}`);
  if (!labels.includes("从列表移除空间")) throw new Error(`缺「从列表移除空间」：${JSON.stringify(labels)}`);
  await h.shoot("01-hover-shortcuts");
});

await h.check("② 改名直达：点后出现重命名输入框", async () => {
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll(".space-group-actions button")].find((el) => el.getAttribute("aria-label") === "重命名空间");
    btn?.click();
  });
  await win.waitForTimeout(400);
  const editing = await win.evaluate(() => document.querySelector(".space-group-editing .task-rename-input") !== null);
  if (!editing) throw new Error("重命名输入框未出现");
  await win.evaluate(() => {
    const input = document.querySelector(".space-group-editing .task-rename-input");
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, "改名后的空间");
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await win.waitForTimeout(600);
  const renamed = await win.evaluate(() => (document.body.textContent ?? "").includes("改名后的空间"));
  if (!renamed) throw new Error("重命名未生效");
  await h.shoot("02-rename-direct");
});

await h.check("③ 移除直达：确认流（不删磁盘目录文案）", async () => {
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll(".space-group-actions button")].find((el) => el.getAttribute("aria-label") === "从列表移除空间");
    btn?.click();
  });
  await win.waitForTimeout(400);
  const confirm = await win.evaluate(() => (document.body.textContent ?? "").includes("移除"));
  if (!confirm) throw new Error("移除确认流未出现");
  await win.evaluate(() => {
    const cancel = [...document.querySelectorAll(".task-confirm-btn")].find((el) => (el.textContent ?? "") === "取消");
    cancel?.click();
  });
  await win.waitForTimeout(400);
  await h.shoot("03-remove-confirm");
});

await h.finish();
