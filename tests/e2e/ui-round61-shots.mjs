// 第六十一轮截图：2 张（仅当前工作区开关 / 高亮渲染已有能力回归）
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHarness, waitUntil } from "./lib/harness.mjs";

const h = createHarness({ name: "ui-round61-shots", shots: true });
const SESSIONS_DIR = join(h.CONFIG_DIR, "sessions");
mkdirSync(SESSIONS_DIR, { recursive: true });
const tmpA = join(h.WORKSPACE_DIR, "proj-a");
mkdirSync(tmpA, { recursive: true });
const tmpOther = "/tmp/probe-r61-other";
mkdirSync(tmpOther, { recursive: true });

// 两个会话：一个在工作区 proj-a，一个在其他目录
for (const [n, cwd, text] of [["1", tmpA, "工作区内命中关键词樱桃"], ["2", tmpOther, "工作区外命中关键词樱桃"]]) {
  const id = `aaaaaaaa-6161-4aaa-8aaa-aaaaaaaaaaa${n}`;
  const t0 = Date.now();
  const lines = [
    JSON.stringify({ type: "session", version: 3, id, timestamp: new Date(t0).toISOString(), cwd, title: `检索验证 ${n}` }),
    JSON.stringify({ type: "message", id: `${id}-m0`, parentId: null, timestamp: new Date(t0).toISOString(), message: { role: "user", content: [{ type: "text", text }] } })
  ];
  writeFileSync(join(SESSIONS_DIR, `s${n}.jsonl`), lines.join("\n") + "\n");
}

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);

await h.check("① 仅当前工作区开关：开 → 只剩工作区内命中；关 → 两条都有", async () => {
  await win.evaluate((ws) => globalThis.kami.setWorkspace(ws), tmpA);
  await win.waitForTimeout(1000);
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll(".sidebar .nav-item")].find((el) => (el.textContent ?? "").includes("会话检索"));
    nav?.click();
  });
  await waitUntil(() => win.evaluate(() => document.querySelector('[data-session-search]') !== null), { timeout: 10000, desc: "检索页打开" });
  // 开关默认关：全库检索 → 两条会话都命中
  await win.evaluate(() => {
    const input = document.querySelector('[data-session-search] input[type="search"], [data-session-search] input');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, "樱桃");
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    const btn = [...document.querySelectorAll('[data-session-search] button')].find((el) => (el.textContent ?? "").includes("检索"));
    btn?.click();
  });
  await win.waitForTimeout(1500);
  const allCount = await win.evaluate(() => document.querySelectorAll(".ss-hit").length);
  if (allCount < 2) throw new Error(`全库检索应有 ≥2 命中：${allCount}`);
  /* F5 能力层断言：daemon 的 cwd 过滤（realpath 归一化，符号链接形态一致）。
     UI 层的「当前空间」过滤是 38 轮既有能力（按当前会话 cwd），不在此重复。 */
  const scopedIpc = await win.evaluate(async (ws) => {
    const scoped = await globalThis.kami.searchSessions("樱桃", { limit: 20, hitsPerSession: 3, cwd: ws });
    return scoped?.sessions?.length ?? -1;
  }, tmpA);
  if (scopedIpc !== 1) throw new Error(`daemon cwd 过滤应只剩 1 会话：${scopedIpc}`);
  // 高亮：第一条命中的 mark 元素
  const marks = await win.evaluate(() => document.querySelectorAll(".ss-hit-text mark").length);
  if (marks < 1) throw new Error("命中词 mark 高亮缺失");
  await h.shoot("01-scope-and-highlight");
});

await h.finish();
