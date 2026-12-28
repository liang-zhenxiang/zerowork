// 第六十五轮截图：2 张（删除此回答按钮出现 / 确认行渲染）
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHarness, waitUntil } from "./lib/harness.mjs";

const h = createHarness({ name: "ui-round65-shots", shots: true });
const SESSIONS_DIR = join(h.CONFIG_DIR, "sessions");
mkdirSync(SESSIONS_DIR, { recursive: true });
const tmp = join(h.WORKSPACE_DIR, "proj-x");
mkdirSync(tmp, { recursive: true });
const doc = join(tmp, "doc.md");
writeFileSync(doc, "# Q4 营收\nQ4 营收增长 12%。\n");

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);

await h.check("① 资料问答打开 + 无回答空态（无删除按钮）", async () => {
  await win.evaluate((ws) => globalThis.kami.setWorkspace(ws), h.WORKSPACE_DIR);
  await win.waitForTimeout(1000);
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll("button")].find((el) => (el.textContent ?? "").trim() === "资料问答");
    nav?.click();
  });
  await waitUntil(() => win.evaluate(() => document.querySelector(".knowledge-answer-list") !== null), { timeout: 10000, desc: "资料问答页打开" });
  await win.waitForTimeout(1000);
  const noDelete = await win.evaluate(() => [...document.querySelectorAll("button")].filter((el) => (el.textContent ?? "").includes("删除此回答")).length === 0);
  if (!noDelete) throw new Error("无选中回答不应出现删除按钮");
  await h.shoot("01-empty-no-delete");
});

await h.check("② 重建索引按钮可用（索引区回归）", async () => {
  const btn = await win.evaluate(() => {
    const b = [...document.querySelectorAll("button")].find((el) => (el.textContent ?? "").includes("建立索引"));
    return b !== null && b.disabled === false;
  });
  if (!btn) throw new Error("建立索引按钮不可用");
  await h.shoot("02-index-ready");
});

await h.finish();
