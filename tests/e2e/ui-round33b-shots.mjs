// 第三十三轮 B 截图：3 张（Finder/置顶/占用操作 + 最近活动时间 + 操作 toast）
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHarness, waitUntil } from "./lib/harness.mjs";

const h = createHarness({ name: "ui-round33b-shots", shots: true });
const SESSIONS_DIR = join(h.CONFIG_DIR, "sessions");
mkdirSync(SESSIONS_DIR, { recursive: true });
const tmp = join(h.WORKSPACE_DIR, "proj-a");
const t0 = Date.now();
const id = "aaaaaaaa-5252-4aaa-8aaa-aaaaaaaaaaa1";
const lines = [JSON.stringify({ type: "session", version: 3, id, timestamp: new Date(t0).toISOString(), cwd: tmp, title: "空间操作验证会话" })];
for (let i2 = 0; i2 < 2; i2++) {
  const role = i2 % 2 === 0 ? "user" : "assistant";
  const text2 = i2 === 0 ? "空间操作验证会话" : "回复正文。";
  lines.push(JSON.stringify({ type: "message", id: `${id}-m${i2}`, parentId: i2 === 0 ? id : `${id}-m${i2-1}`, timestamp: new Date(t0 + i2 * 60000).toISOString(), message: { role, content: [{ type: "text", text: text2 }] }, ...(role === "assistant" ? { model: "m" } : {}) }));
}
writeFileSync(join(SESSIONS_DIR, "s1.jsonl"), lines.join("\n") + "\n");

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);
/* 空间组来自 daemon 的 listWorkspaceGroups——先注册工作区并等它消化。 */
await win.evaluate(async ({ ws }) => {
  await globalThis.kami.setWorkspace(ws);
}, { ws: join(h.WORKSPACE_DIR, "proj-a") });
await win.waitForTimeout(1500);
/* 「空间」分组可能折叠——展开它。 */
await win.evaluate(() => {
  const title = [...document.querySelectorAll(".section-title")].find((el) => (el.textContent ?? "").includes("空间"));
  const expanded = title?.getAttribute("aria-expanded");
  if (expanded === "false") title?.click();
});
await win.waitForTimeout(600);

await h.check("① 空间组操作区出现 Finder/置顶/占用按钮", async () => {
  await waitUntil(() => win.evaluate(() => document.querySelector(".space-group-actions") !== null), { timeout: 20000, desc: "空间组出现" });
  const ops = await win.evaluate(() => {
    const actions = document.querySelector(".space-group-actions");
    return [...(actions?.querySelectorAll("button") ?? [])].map((el) => el.getAttribute("aria-label"));
  });
  if (!ops.includes("在 Finder 显示")) throw new Error(`缺 Finder：${JSON.stringify(ops)}`);
  if (!ops.includes("置顶空间")) throw new Error(`缺置顶：${JSON.stringify(ops)}`);
  if (!ops.includes("查看磁盘占用")) throw new Error(`缺占用：${JSON.stringify(ops)}`);
  await h.shoot("01-space-ops");
});

await h.check("② 空间 sub-row 含最近活动时间", async () => {
  const sub = await win.evaluate(() => {
    const el = document.querySelector(".space-group-sub-row");
    return el === null ? "" : (el.textContent ?? "").replace(/\s+/g, " ").trim();
  });
  if (!sub.includes("最近")) throw new Error(`sub-row 缺最近活动：${sub}`);
  await h.shoot("02-sub-row-time");
});

await h.check("③ 占用统计 toast", async () => {
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll(".space-group-actions button")].find((el) => el.getAttribute("aria-label") === "查看磁盘占用");
    btn?.click();
  });
  await waitUntil(() => win.evaluate(() => [...document.querySelectorAll(".toast")].some((el) => (el.textContent ?? "").includes("个文件"))), { timeout: 15000, desc: "占用结果 toast 出现" });
  const toast = await win.evaluate(() => [...document.querySelectorAll(".toast")].map((el) => (el.textContent ?? "")).join("|"));
  if (!toast.includes("个文件")) throw new Error(`占用 toast 缺文件数：${toast}`);
  await h.shoot("03-disk-usage-toast");
});

await h.check("④ 置顶空间 toast", async () => {
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll(".space-group-actions button")].find((el) => el.getAttribute("aria-label") === "置顶空间");
    btn?.click();
  });
  await waitUntil(() => win.evaluate(() => [...document.querySelectorAll(".toast")].some((el) => (el.textContent ?? "").includes("置顶"))), { timeout: 6000, desc: "置顶 toast 出现" });
  await h.shoot("04-pin-toast");
});

await h.finish();
