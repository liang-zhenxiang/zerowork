// 第六十七轮截图：2 张（展开按钮出现 / 点击展开摘要全文）
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHarness, waitUntil } from "./lib/harness.mjs";

const h = createHarness({ name: "ui-round67-shots", shots: true });
const SESSIONS_DIR = join(h.CONFIG_DIR, "sessions");
mkdirSync(SESSIONS_DIR, { recursive: true });
const tmp = join(h.WORKSPACE_DIR, "proj-x");
mkdirSync(tmp, { recursive: true });
const longText = "这是一段非常长的交接摘要内容。".repeat(8);
const id = "aaaaaaaa-6767-4aaa-8aaa-aaaaaaaaaaa1";
const lines = [
  JSON.stringify({ type: "session", version: 3, id, timestamp: new Date(Date.now()).toISOString(), cwd: tmp, title: "长摘要验证" }),
  JSON.stringify({ type: "message", id: `${id}-m0`, parentId: null, timestamp: new Date(Date.now()).toISOString(), message: { role: "user", content: [{ type: "text", text: longText }] } })
];
writeFileSync(join(SESSIONS_DIR, "s1.jsonl"), lines.join("\n") + "\n");

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);

await h.check("① 首页交接卡「展开」按钮出现", async () => {
  await waitUntil(() => win.evaluate(() => document.querySelector(".home-resume-card") !== null), { timeout: 10000, desc: "交接卡出现" });
  const hasToggle = await win.evaluate(() => document.querySelector(".home-resume-digest-toggle") !== null);
  if (!hasToggle) throw new Error("展开按钮未出现（摘要有内容就应显示）");
  await h.shoot("01-toggle-visible");
});

await h.check("② 点击展开摘要全文（收起可切回）", async () => {
  await win.evaluate(() => {
    const btn = document.querySelector(".home-resume-digest-toggle");
    btn?.click();
  });
  await win.waitForTimeout(400);
  const expanded = await win.evaluate(() => document.querySelector(".home-resume-card")?.classList.contains("is-digest-expanded") ?? false);
  if (!expanded) throw new Error("点击后未展开");
  const btnText = await win.evaluate(() => document.querySelector(".home-resume-digest-toggle")?.textContent ?? "");
  if (btnText !== "收起") throw new Error(`按钮文案未切「收起」：${btnText}`);
  await h.shoot("02-expanded");
});

await h.finish();
