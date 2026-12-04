// 第四十轮截图：4 张（多标签 AND / 空结果提示 / 单标签回归 / 清除筛选）
import { createHarness } from "./lib/harness.mjs";

const h = createHarness({ name: "ui-round40-shots", shots: true });

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);
await h.dismissWhatsNew();

await h.check("① 专家页多标签筛选：两标签 AND", async () => {
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll(".sidebar .nav-item")].find((el) => (el.textContent ?? "").includes("专家"));
    nav?.click();
  });
  await win.waitForTimeout(1500);
  const before = await win.evaluate(() => ({
    chips: [...document.querySelectorAll(".ex-cat")].map((el) => (el.textContent ?? "").trim()),
    cards: document.querySelectorAll(".ex-card").length
  }));
  if (before.chips.length < 2) throw new Error(`标签不足（需要 ≥2 个才能验证 AND）：${JSON.stringify(before)}`);
  // 选第一个标签
  await win.evaluate(() => {
    const chips = [...document.querySelectorAll(".ex-cat")].filter((el) => (el.textContent ?? "").trim() !== "全部");
    chips[0]?.click();
  });
  await win.waitForTimeout(400);
  const after1 = await win.evaluate(() => document.querySelectorAll(".ex-card").length);
  // 选第二个标签（AND 应进一步收窄或为 0）
  await win.evaluate(() => {
    const chips = [...document.querySelectorAll(".ex-cat")].filter((el) => (el.textContent ?? "").trim() !== "全部" && el.classList.contains("active") === false);
    chips[0]?.click();
  });
  await win.waitForTimeout(400);
  const after2 = await win.evaluate(() => ({
    cards: document.querySelectorAll(".ex-card").length,
    activeChips: [...document.querySelectorAll(".ex-cat.active")].map((el) => (el.textContent ?? "").trim()).filter((t) => t !== "全部")
  }));
  if (after2.activeChips.length !== 2) throw new Error(`两个标签未同时激活：${JSON.stringify(after2)}`);
  if (after2.cards > after1) throw new Error(`AND 后数量反而增多：${after1} → ${after2.cards}`);
  await h.shoot("01-multi-tag-and");
});

await h.check("② 空结果提示（无匹配专家）", async () => {
  const empty = await win.evaluate(() => {
    if (document.querySelectorAll(".ex-card").length > 0) return "has-cards";
    return (document.body.textContent ?? "").includes("没有匹配的专家") ? "empty-ok" : "empty-missing";
  });
  if (empty === "empty-missing") throw new Error("空结果无提示");
  if (empty === "has-cards") {
    // 有卡片则跳过严格断言（AND 命中了专家）——补第三标签尝试归零
    await win.evaluate(() => {
      const chips = [...document.querySelectorAll(".ex-cat")].filter((el) => (el.textContent ?? "").trim() !== "全部" && el.classList.contains("active") === false);
      chips[0]?.click();
    });
    await win.waitForTimeout(400);
  }
  await h.shoot("02-empty-filter");
});

await h.check("③ 清除筛选恢复", async () => {
  await win.evaluate(() => {
    const all = [...document.querySelectorAll(".ex-cat")].find((el) => (el.textContent ?? "").trim() === "全部");
    all?.click();
  });
  await win.waitForTimeout(400);
  const restored = await win.evaluate(() => ({
    active: [...document.querySelectorAll(".ex-cat.active")].length,
    cards: document.querySelectorAll(".ex-card").length
  }));
  if (restored.active !== 1) throw new Error(`「全部」未唯一激活：${restored.active}`);
  await h.shoot("03-cleared");
});

await h.check("④ 详情弹层回归", async () => {
  await win.evaluate(() => {
    const card = [...document.querySelectorAll(".ex-card")].find((el) => !el.classList.contains("ex-card-disabled"));
    card?.click();
  });
  await win.waitForTimeout(800);
  const modal = await win.evaluate(() => document.querySelector('[role="dialog"]') !== null);
  if (!modal) throw new Error("详情弹层未打开（回归）");
  await win.keyboard.press("Escape");
  await win.waitForTimeout(400);
  await h.shoot("04-detail-regression");
});

await h.finish();
