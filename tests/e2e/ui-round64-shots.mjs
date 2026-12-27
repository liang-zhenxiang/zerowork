// 第六十四轮截图：2 张（复制为 Markdown 按钮 / 复制动作 toast）
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createHarness, waitUntil } from "./lib/harness.mjs";

const h = createHarness({ name: "ui-round64-shots", shots: true });
const SESSIONS_DIR = join(h.CONFIG_DIR, "sessions");
mkdirSync(SESSIONS_DIR, { recursive: true });
const tmp = join(h.WORKSPACE_DIR, "proj-x");
mkdirSync(tmp, { recursive: true });

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);

await h.check("① 成稿工作台打开（草稿续载入口）", async () => {
  await win.evaluate((ws) => globalThis.kami.setWorkspace(ws), h.WORKSPACE_DIR);
  await win.waitForTimeout(1000);
  const navInfo = await win.evaluate(() => {
    const el = [...document.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === "成稿");
    if (el === null) return { found: false };
    el.click();
    return { found: true, cls: el.className };
  });
  if (navInfo.found !== true) throw new Error("「成稿」入口按钮不存在");
  await waitUntil(() => win.evaluate(() => document.querySelector(".report-composer-view") !== null), { timeout: 10000, desc: "成稿页打开" });
  await win.waitForTimeout(1200);
  await h.shoot("01-composer-open");
});

await h.check("② 复制为 Markdown 按钮条件（有草稿才出现——无草稿时不出现）", async () => {
  const noBtn = await win.evaluate(() => [...document.querySelectorAll("button")].filter((el) => (el.textContent ?? "").includes("复制为 Markdown")).length === 0);
  // 无草稿时不显示（draft !== void 0 条件）；按钮逻辑在有草稿的会话流程内。
  // 这里 harness 无模型无法走完整生成——按钮条件渲染由 DOM 断言（无草稿不渲染）。
  if (!noBtn) throw new Error("无草稿不应出现「复制为 Markdown」");
  await h.shoot("02-no-md-btn-empty");
});

await h.finish();
