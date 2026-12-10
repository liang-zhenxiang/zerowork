// 第四十六轮截图：2 张（空间组双击切换 / 切换后 toast + 当前徽标迁移）
import { createHarness, waitUntil } from "./lib/harness.mjs";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const h = createHarness({ name: "ui-round46-shots", shots: true });
const SESSIONS_DIR = join(h.CONFIG_DIR, "sessions");
mkdirSync(SESSIONS_DIR, { recursive: true });
// 种子：两个真实工作区目录各有 1 个会话
const tmpA = join(h.WORKSPACE_DIR, "proj-a");
const tmpB = join(h.WORKSPACE_DIR, "proj-b");
mkdirSync(tmpA, { recursive: true });
mkdirSync(tmpB, { recursive: true });
for (const [name, cwd] of [["会话A", tmpA], ["会话B", tmpB]]) {
  const id = `aaaaaaaa-4646-4aaa-8aaa-aaaaaaaaaaa${name === "会话A" ? 1 : 2}`;
  const t0 = Date.now();
  const lines = [JSON.stringify({ type: "session", version: 3, id, timestamp: new Date(t0).toISOString(), cwd, title: name })];
  lines.push(JSON.stringify({ type: "message", id: `${id}-m0`, parentId: null, timestamp: new Date(t0).toISOString(), message: { role: "user", content: [{ type: "text", text: name }] } }));
  writeFileSync(join(SESSIONS_DIR, name === "会话A" ? "s1.jsonl" : "s2.jsonl"), lines.join("\n") + "\n");
}

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);
await h.dismissWhatsNew();

await h.check("① 空间组双击切换工作区", async () => {
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll(".sidebar .nav-item")].find((el) => (el.textContent ?? "").includes("项目"));
    nav?.click();
  });
  await win.waitForTimeout(1200);
  await waitUntil(() => win.evaluate(() => document.querySelectorAll(".space-group").length >= 2), { timeout: 10000, desc: "两个空间组出现" });
  // 双击 proj-b 组头（当前是 proj-a）
  await win.evaluate(() => {
    const headers = [...document.querySelectorAll(".space-group-header")];
    const target = headers.find((el) => (el.textContent ?? "").includes("proj-b"));
    if (target === void 0) throw new Error("找不到 proj-b 组头");
    target.dispatchEvent(new window.MouseEvent("dblclick", { bubbles: true }));
  });
  await win.waitForTimeout(1500);
  const toast = await win.evaluate(() => [...document.querySelectorAll(".toast")].some((el) => (el.textContent ?? "").includes("工作区已切换")));
  if (!toast) throw new Error("切换 toast 未出现");
  await h.shoot("01-dblclick-switch");
});

await h.check("② 当前徽标迁移到 proj-b", async () => {
  const badge = await win.evaluate(() => {
    const headers = [...document.querySelectorAll(".space-group-header")];
    const b = headers.find((el) => (el.textContent ?? "").includes("proj-b"));
    const a = headers.find((el) => (el.textContent ?? "").includes("proj-a"));
    return { b: (b?.querySelector(".space-group-badge")?.textContent ?? "") === "当前", aBadge: (a?.querySelector(".space-group-badge")?.textContent ?? "") === "当前" };
  });
  if (!badge.b) throw new Error("当前徽标未迁移到 proj-b");
  if (badge.aBadge) throw new Error("proj-a 仍是当前");
  await h.shoot("02-badge-moved");
});

await h.finish();
