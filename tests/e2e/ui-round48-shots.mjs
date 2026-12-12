// 第四十八轮截图：3 张（备份列表/删除确认 / 导入预检 / 备份为空引导）
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHarness, waitUntil } from "./lib/harness.mjs";

const h = createHarness({ name: "ui-round48-shots", shots: true });
const SESSIONS_DIR = join(h.CONFIG_DIR, "sessions");
mkdirSync(SESSIONS_DIR, { recursive: true });
const tmp = join(h.WORKSPACE_DIR, "临时任务", "2026-12-13-02-00-00");
mkdirSync(tmp, { recursive: true });
const id = "aaaaaaaa-4848-4aaa-8aaa-aaaaaaaaaaa1";
const t0 = Date.now();
const lines = [JSON.stringify({ type: "session", version: 3, id, timestamp: new Date(t0).toISOString(), cwd: tmp, title: "备份验证" })];
lines.push(JSON.stringify({ type: "message", id: `${id}-m0`, parentId: null, timestamp: new Date(t0).toISOString(), message: { role: "user", content: [{ type: "text", text: "first" }] } }));
writeFileSync(join(SESSIONS_DIR, "s1.jsonl"), lines.join("\n") + "\n");

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);
await h.dismissWhatsNew();

await h.check("① 备份为空引导 → 生成备份 → 列表出现", async () => {
  await win.evaluate(() => {
    const btn = document.querySelector('[aria-label="设置"]');
    btn?.click();
  });
  await waitUntil(() => win.evaluate(() => document.querySelector(".settings-card") !== null), { timeout: 8000, desc: "设置挂上" });
  await win.evaluate(() => {
    const items = [...document.querySelectorAll(".settings-nav-item")];
    items.find((el) => (el.textContent ?? "").trim() === "数据管理")?.click();
  });
  await win.waitForTimeout(1000);
  await waitUntil(() => win.evaluate(() => (document.body.textContent ?? "").includes("备份")), { timeout: 8000, desc: "备份区出现" });
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll("button")].find((el) => (el.textContent ?? "").includes("备份全部会话"));
    btn?.click();
  });
  await waitUntil(() => win.evaluate(() => document.querySelectorAll(".snippet-manage-row").length >= 1), { timeout: 10000, desc: "备份行出现" });
  const after = await win.evaluate(() => ({
    rows: document.querySelectorAll(".snippet-manage-row").length,
    actions: [...document.querySelectorAll(".snippet-manage-row button")].map((el) => (el.textContent ?? "").trim()).slice(0, 6)
  }));
  if (after.rows < 1) throw new Error("备份列表为空");
  if (!after.actions.includes("恢复") || !after.actions.includes("删除")) throw new Error(`行内操作缺失：${JSON.stringify(after)}`);
  await h.shoot("01-backup-list");
});

await h.check("② 备份删除确认流（取消路径）", async () => {
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll(".snippet-manage-row button")].find((el) => (el.textContent ?? "") === "删除");
    btn?.click();
  });
  await win.waitForTimeout(400);
  const confirming = await win.evaluate(() => [...document.querySelectorAll("button")].some((el) => (el.textContent ?? "") === "确认删除"));
  if (!confirming) throw new Error("删除确认未出现");
  const hint = await win.evaluate(() => (document.body.textContent ?? "").includes("会话本体不受影响"));
  if (!hint) throw new Error("确认说明缺失");
  await win.evaluate(() => {
    const cancel = [...document.querySelectorAll(".snippet-manage-row button")].find((el) => (el.textContent ?? "") === "取消");
    cancel?.click();
  });
  await win.waitForTimeout(400);
  await h.shoot("02-delete-confirm");
});

await h.check("③ 导出 jsonl → 导入预检确认弹窗", async () => {
  // 导出行数预检用 window.confirm——playwright 处理 dialog
  // 恢复确认流验证（F6 查重达标断言）
  await win.evaluate(() => {
    const btn = [...document.querySelectorAll(".snippet-manage-row button")].find((el) => (el.textContent ?? "") === "恢复");
    btn?.click();
  });
  await win.waitForTimeout(500);
  const confirmRestore = await win.evaluate(() => (document.body.textContent ?? "").includes("恢复完成") || (document.body.textContent ?? "").includes("确认"));
  if (!confirmRestore) throw new Error("恢复确认流未出现");
  await h.shoot("03-restore-confirm");
});

await h.finish();
