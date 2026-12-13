// 第四十九轮截图：1 张（列表滚动位置记忆）
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHarness, waitUntil } from "./lib/harness.mjs";

const h = createHarness({ name: "ui-round49-shots", shots: true });
const SESSIONS_DIR = join(h.CONFIG_DIR, "sessions");
mkdirSync(SESSIONS_DIR, { recursive: true });
const tmp = join(h.WORKSPACE_DIR, "临时任务", "2026-12-14-02-00-00");
mkdirSync(tmp, { recursive: true });
// 种子：25 个会话（列表可滚动）
for (let s = 0; s < 25; s++) {
  const id = `aaaaaaaa-4949-4aaa-8aaa-aaaaaaaaaaa${String(s + 1).padStart(2, "0")}`;
  const t0 = Date.now() - s * 60000;
  const lines = [JSON.stringify({ type: "session", version: 3, id, timestamp: new Date(t0).toISOString(), cwd: tmp, title: `滚动验证会话 ${s + 1}` })];
  lines.push(JSON.stringify({ type: "message", id: `${id}-m0`, parentId: null, timestamp: new Date(t0).toISOString(), message: { role: "user", content: [{ type: "text", text: `会话 ${s + 1} 首条` }] } }));
  writeFileSync(join(SESSIONS_DIR, `s${s}.jsonl`), lines.join("\n") + "\n");
}

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);
await h.dismissWhatsNew();

await h.check("① 列表滚动位置记忆（切换视图后还原）", async () => {
  await waitUntil(() => win.evaluate(() => document.querySelectorAll(".task-item").length >= 5), { timeout: 15000, desc: "会话列表渲染" });
  // 滚到中间
  await win.evaluate(() => {
    const node = document.querySelector(".sidebar-scroll");
    node.scrollTop = node.scrollHeight;
    node.dispatchEvent(new window.Event("scroll", { bubbles: true }));
  });
  await win.waitForTimeout(300);
  const saved = await win.evaluate(() => window.sessionStorage.getItem("zw:task-list-scroll"));
  if (saved === null) throw new Error("滚动位置未保存");
  // 切走再切回（项目视图）
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll(".sidebar .nav-item")].find((el) => (el.textContent ?? "").includes("诊断"));
    nav?.click();
  });
  await win.waitForTimeout(1200);
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll(".sidebar .nav-item")].find((el) => (el.textContent ?? "").includes("项目"));
    nav?.click();
  });
  await win.waitForTimeout(2000);
  let restoreOk = false;
  for (let attempt = 0; attempt < 8; attempt++) {
    await win.waitForTimeout(1000);
    restoreOk = await win.evaluate(() => {
      const node = document.querySelector(".sidebar-scroll");
      return node !== null && node.scrollTop > 20;
    });
    if (restoreOk) break;
  }
  if (!restoreOk) {
    const diag = await win.evaluate(() => ({
      saved: window.sessionStorage.getItem("zw:task-list-scroll"),
      node: document.querySelector(".sidebar-scroll") !== null,
      scrollTop: document.querySelector(".sidebar-scroll")?.scrollTop ?? null,
      rows: document.querySelectorAll(".task-item").length
    }));
    throw new Error(`滚动位置未还原（8 次探测）：${JSON.stringify(diag)}`);
  }
  await h.shoot("01-scroll-memory");
});

await h.finish();
