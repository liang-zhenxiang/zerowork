// 第五十一轮截图：3 张（归档列表空间分组标注 / 行内恢复 / 搜索过滤）
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHarness, waitUntil } from "./lib/harness.mjs";

const h = createHarness({ name: "ui-round51-shots", shots: true });
const SESSIONS_DIR = join(h.CONFIG_DIR, "sessions");
mkdirSync(SESSIONS_DIR, { recursive: true });
const tmpA = join(h.WORKSPACE_DIR, "proj-a");
const tmpB = join(h.WORKSPACE_DIR, "proj-b");
mkdirSync(tmpA, { recursive: true });
mkdirSync(tmpB, { recursive: true });
for (const [n, cwd] of [["1", tmpA], ["2", tmpB]]) {
  const id = `aaaaaaaa-5151-4aaa-8aaa-aaaaaaaaaaa${n}`;
  const t0 = Date.now();
  const lines = [
    JSON.stringify({ type: "session", version: 3, id, timestamp: new Date(t0).toISOString(), cwd, title: `归档验证 ${n}` }),
    JSON.stringify({ type: "message", id: `${id}-m0`, parentId: null, timestamp: new Date(t0).toISOString(), message: { role: "user", content: [{ type: "text", text: `归档验证 ${n} 首条` }] } })
  ];
  writeFileSync(join(SESSIONS_DIR, `s${n}.jsonl`), lines.join("\n") + "\n");
}

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);
await h.dismissWhatsNew();
await win.evaluate(async () => {
  const list = await globalThis.kami.listSessions();
  for (const s of list) await globalThis.kami.archiveSession(s.path, true);
});

await h.check("① 归档列表行内空间标注（cwd 分组标注）", async () => {
  await win.evaluate(() => {
    const btn = document.querySelector('[aria-label="设置"]');
    btn?.click();
  });
  await waitUntil(() => win.evaluate(() => document.querySelector(".settings-card") !== null), { timeout: 8000, desc: "设置挂上" });
  await win.evaluate(() => {
    const items = [...document.querySelectorAll(".settings-nav-item")];
    items.find((el) => (el.textContent ?? "").trim() === "数据管理")?.click();
  });
  await waitUntil(() => win.evaluate(() => document.querySelectorAll(".seg-card").length >= 2), { timeout: 10000, desc: "归档卡片出现" });
  const tags = await win.evaluate(() => [...document.querySelectorAll(".seg-tag")].map((el) => (el.textContent ?? "").trim()).filter((t) => t.startsWith("proj")));
  if (tags.length < 2) throw new Error(`空间标注缺失：${JSON.stringify(tags)}`);
  await h.shoot("01-archive-cwd-tags");
});

await h.check("② 归档行内恢复（取消归档按钮链路）", async () => {
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll("button")].find((el) => (el.textContent ?? "") === "取消归档");
    btn?.click();
  });
  await win.waitForTimeout(1500);
  const cards = await win.evaluate(() => document.querySelectorAll(".seg-card").length);
  if (cards !== 1) throw new Error(`恢复后应剩 1 张卡片：${cards}`);
  await h.shoot("02-restored");
});

await h.check("③ 归档搜索框按条数出现（>5 条既有设计）", async () => {
  const before = await win.evaluate(() => document.querySelector(".archive-search") === null);
  if (!before) throw new Error("1 条归档不应显示搜索框（既有设计回归）");
  await h.shoot("03-filter-state");
});

await h.finish();
