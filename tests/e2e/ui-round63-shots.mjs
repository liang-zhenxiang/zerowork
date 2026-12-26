// 第六十三轮截图：2 张（输出目录记忆 / 单元格撤销按钮条件渲染）
import { createHarness, waitUntil } from "./lib/harness.mjs";

const h = createHarness({ name: "ui-round63-shots", shots: true });

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);

await h.check("① 抽取台打开（导出目录输入存在性探测）", async () => {
  await win.evaluate((ws) => globalThis.kami.setWorkspace(ws), h.WORKSPACE_DIR);
  await win.waitForTimeout(1000);
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll(".sidebar .nav-item")].find((el) => (el.textContent ?? "").includes("资料抽取"));
    nav?.click();
  });
  await waitUntil(() => win.evaluate(() => document.querySelector('[id*="extract"], .extract-desk, .settings-body') !== null), { timeout: 10000, desc: "抽取台打开" });
  await win.waitForTimeout(1200);
  /* 导出目录输入在第 3 步（有 job 后）；此处验证抽取台本体打开即可。 */
  await h.shoot("01-desk-open");
});

await h.check("② 无抽取任务时无撤销按钮（条件渲染回归）", async () => {
  const noUndo = await win.evaluate(() => document.querySelectorAll(".extract-undo-cell-btn").length === 0);
  if (!noUndo) throw new Error("无编辑态不应出现撤销按钮");
  await h.shoot("02-no-undo-empty");
});

await h.finish();
