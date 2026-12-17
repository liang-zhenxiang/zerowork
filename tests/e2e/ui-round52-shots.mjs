// 第五十二轮截图 + 文件触发界面闭环：
// 触发方式切换 / 目录+模式+去抖等字段 / 就地校验 / 预览匹配 /
// 保存后 IPC 字段 / 编辑回填 / 卡片与运行记录 / 深浅截图
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHarness, waitUntil } from "./lib/harness.mjs";

const h = createHarness({ name: "ui-round52-shots", shots: true });

// 预览匹配要读的真实文件：监视目录 reports 下两份匹配文件 + 一份不匹配文件
const REPORTS = join(h.WORKSPACE_DIR, "reports");
mkdirSync(REPORTS, { recursive: true });
writeFileSync(join(REPORTS, "2026.md"), "正文");
writeFileSync(join(REPORTS, "2026.docx"), "正文");
writeFileSync(join(REPORTS, "ignored.txt"), "不匹配 *.md,*.docx");

// 预置一条文件任务：目录不存在 → 启动后 watcher 写 watchState=unavailable；
// 运行记录含「文件变化（12 个文件 + 1 溢出）」「手动」「老记录（无 trigger）」。
const SEEDED_ID = "aaaa0000-0000-4000-8000-00000000f001";
const SEEDED_NAME = "文件触发·运行记录";
const now = Date.now();
const seededFiles = Array.from({ length: 12 }, (_, index) => ({
  path: `reports/old-${index}.md`,
  event: index === 0 ? "create" : "modify",
}));
writeFileSync(
  join(h.CONFIG_DIR, "automations.json"),
  `${JSON.stringify(
    [
      {
        id: SEEDED_ID,
        name: SEEDED_NAME,
        prompt: "读取 reports 下的变化并汇总",
        trigger: "file",
        fileTrigger: {
          dir: "missing-dir",
          events: ["create", "modify"],
          extensions: [".md"],
          debounceMs: 2000,
          cooldownMs: 60000,
          maxRunsPerHour: 6,
        },
        cwd: h.WORKSPACE_DIR,
        status: "active",
        runs: [
          {
            sessionId: "",
            startedAt: now - 1000,
            finishedAt: now - 500,
            success: true,
            trigger: { type: "file", files: seededFiles, overflow: 1 },
          },
          {
            sessionId: "",
            startedAt: now - 20000,
            finishedAt: now - 19000,
            success: true,
            trigger: { type: "manual" },
          },
          // 老记录：没有 trigger 字段，按定时显示
          { sessionId: "", startedAt: now - 40000, finishedAt: now - 39000, success: true },
        ],
        createdAt: now - 50000,
        updatedAt: now - 50000,
      },
    ],
    null,
    2,
  )}\n`,
);

await h.launch();
const win = h.window();
await win.waitForTimeout(2400);
await h.dismissWhatsNew();

const setInput = async (selector, value) => {
  await win.evaluate(
    ({ selector, value }) => {
      const el = document.querySelector(selector);
      if (!el) throw new Error(`找不到输入框 ${selector}`);
      const proto = el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
      setter.call(el, value);
      el.dispatchEvent(new window.Event("input", { bubbles: true }));
    },
    { selector, value },
  );
};

const clickButton = async (text, scope = "document") => {
  const clicked = await win.evaluate(
    ({ text, scope }) => {
      const root =
        scope === "form"
          ? document.querySelector(".auto-form-card")
          : scope === "main"
            ? document.querySelector("main")
            : document;
      const btn = [...(root?.querySelectorAll("button") ?? [])].find(
        (el) => (el.textContent ?? "").trim() === text,
      );
      if (!btn) return false;
      btn.click();
      return true;
    },
    { text, scope },
  );
  if (!clicked) throw new Error(`找不到按钮：${text}（${scope}）`);
};

const openAutomations = async () => {
  await win.evaluate(() => {
    const nav = [...document.querySelectorAll(".sidebar .nav-item")].find((el) =>
      (el.textContent ?? "").includes("自动化"),
    );
    nav?.click();
  });
  await waitUntil(
    () =>
      win.evaluate(() =>
        [...document.querySelectorAll("main button")].some(
          (el) => (el.textContent ?? "").trim() === "新建任务",
        ),
      ),
    { timeout: 8000, desc: "自动化页出现" },
  );
};

const openCreateForm = async () => {
  await clickButton("新建任务", "main");
  await waitUntil(() => win.evaluate(() => document.querySelector("#auto-name") !== null), {
    timeout: 8000,
    desc: "新建表单出现",
  });
};

const setTheme = async (theme) => {
  await win.evaluate((value) => {
    document.documentElement.setAttribute("data-theme", value);
  }, theme);
  await waitUntil(
    () => win.evaluate((value) => document.documentElement.getAttribute("data-theme") === value, theme),
    { timeout: 5000, desc: `data-theme 切到 ${theme}` },
  );
  await win.waitForTimeout(300);
};

await h.check("① 触发方式切换：文件表单字段齐全、定时调度字段隐藏", async () => {
  await openAutomations();
  await openCreateForm();
  const chips = await win.evaluate(() =>
    [...document.querySelectorAll(".audit-time-chips .audit-chip")].map((el) =>
      (el.textContent ?? "").trim(),
    ),
  );
  assert.ok(chips.includes("定时运行"), `缺少定时运行 chip：${JSON.stringify(chips)}`);
  assert.ok(chips.includes("文件变化时运行"), `缺少文件变化 chip：${JSON.stringify(chips)}`);
  await clickButton("文件变化时运行", "form");
  await waitUntil(() => win.evaluate(() => document.querySelector("#auto-watchdir") !== null), {
    timeout: 5000,
    desc: "目录字段出现",
  });
  const fields = await win.evaluate(() => ({
    dir: document.querySelector("#auto-watchdir") !== null,
    glob: document.querySelector("#auto-watchglob") !== null,
    debounce: document.querySelector("#auto-debounce")?.value,
    cooldown: document.querySelector("#auto-cooldown")?.value,
    maxRuns: document.querySelector("#auto-maxruns")?.value,
    events: [...document.querySelectorAll(".auto-form-card .auto-toggle-row .mini-btn")].map((el) =>
      (el.textContent ?? "").trim(),
    ),
    scheduleVisible: [...document.querySelectorAll(".auto-form-card button")].some(
      (el) => (el.textContent ?? "").trim() === "每天",
    ),
  }));
  assert.ok(fields.dir && fields.glob, "文件表单缺少目录或匹配模式字段");
  assert.equal(fields.debounce, "2", "去抖默认应为 2 秒");
  assert.equal(fields.cooldown, "1", "冷却默认应为 1 分钟");
  assert.equal(fields.maxRuns, "6", "每小时上限默认应为 6");
  assert.ok(fields.events.includes("新建") && fields.events.includes("修改") && fields.events.includes("删除"), `事件类型选项缺失：${JSON.stringify(fields.events)}`);
  assert.equal(fields.scheduleVisible, false, "文件触发时不应显示定时调度字段");
  await setTheme("light");
  await h.shoot("01-trigger-type");
});

await h.check("② 非法配置就地报错（目录必填 / 去抖越界），不靠后端回传", async () => {
  await setInput("#auto-name", "文件触发验证");
  await setInput("#auto-prompt", "监视文件变化时运行");
  await setInput("#auto-cwd", h.WORKSPACE_DIR);
  // watchDir 留空
  await clickButton("保存", "form");
  await waitUntil(
    () => win.evaluate(() => (document.querySelector(".auto-form-card")?.textContent ?? "").includes("请填写监视目录")),
    { timeout: 5000, desc: "目录必填错误就地出现" },
  );
  await setInput("#auto-watchdir", "reports");
  await setInput("#auto-debounce", "0.1");
  await clickButton("保存", "form");
  await waitUntil(
    () => win.evaluate(() => (document.querySelector(".auto-form-card")?.textContent ?? "").includes("去抖需在 0.5–60 秒之间")),
    { timeout: 5000, desc: "去抖越界错误就地出现" },
  );
  const stillOpen = await win.evaluate(() => document.querySelector(".auto-form-card") !== null);
  assert.ok(stillOpen, "非法配置不应关闭表单");
  await h.shoot("02-validation");
});

await h.check("③ 预览匹配：与策略层同口径列出 reports 下的文件", async () => {
  await setInput("#auto-watchdir", "reports");
  await setInput("#auto-watchglob", "*.md,*.docx");
  await setInput("#auto-debounce", "5");
  await setInput("#auto-cooldown", "2");
  await setInput("#auto-maxruns", "9");
  await clickButton("预览匹配", "form");
  await waitUntil(
    () => win.evaluate(() => document.querySelector(".auto-preview-result") !== null),
    { timeout: 8000, desc: "预览结果出现" },
  );
  const preview = await win.evaluate(() => ({
    text: document.querySelector(".auto-preview-result")?.textContent ?? "",
    files: [...document.querySelectorAll(".auto-preview-list li")].map((el) =>
      (el.textContent ?? "").trim(),
    ),
  }));
  assert.ok(preview.text.includes("共匹配 2 个文件"), `预览数量不对：${preview.text}`);
  assert.deepEqual(preview.files, ["reports/2026.docx", "reports/2026.md"]);
  await h.shoot("03-preview");
});

await h.check("④ 保存后 IPC 字段正确：dir=watchDir、debounceMs=5000、无假 schedule", async () => {
  await clickButton("保存", "form");
  await waitUntil(() => win.evaluate(() => document.querySelector(".auto-form-card") === null), {
    timeout: 8000,
    desc: "保存后表单关闭",
  });
  const saved = await win.evaluate(async (name) => {
    const list = await globalThis.kami.listAutomations();
    return (Array.isArray(list) ? list : (list?.tasks ?? [])).find((task) => task.name === name);
  }, "文件触发验证");
  assert.ok(saved, "保存后列表里找不到任务");
  assert.equal(saved.trigger, "file", "trigger 应为 file");
  assert.equal(saved.fileTrigger?.dir, "reports", "fileTrigger.dir 必须用表单的 watchDir");
  assert.deepEqual(saved.fileTrigger?.extensions, [".md", ".docx"]);
  assert.deepEqual(saved.fileTrigger?.events, ["create", "modify"]);
  assert.equal(saved.fileTrigger?.debounceMs, 5000);
  assert.equal(saved.fileTrigger?.cooldownMs, 120000);
  assert.equal(saved.fileTrigger?.maxRunsPerHour, 9);
  assert.equal(saved.schedule, undefined, "文件任务不应被塞入假的 daily 09:00 schedule");
  await waitUntil(
    () => win.evaluate(() => (document.body.textContent ?? "").includes("目录监视 · reports · *.md, *.docx")),
    { timeout: 8000, desc: "卡片 meta 显示目录与模式" },
  );
});

await h.check("⑤ 编辑回填：目录 / 模式 / 事件 / 三个数值都能还原", async () => {
  const opened = await win.evaluate(() => {
    const row = [...document.querySelectorAll(".auto-row")].find((el) =>
      (el.textContent ?? "").includes("文件触发验证"),
    );
    const btn = [...(row?.querySelectorAll("button") ?? [])].find(
      (el) => (el.textContent ?? "").trim() === "编辑",
    );
    if (!btn) return false;
    btn.click();
    return true;
  });
  assert.ok(opened, "找不到「文件触发验证」的编辑按钮");
  await waitUntil(() => win.evaluate(() => document.querySelector("#auto-watchdir") !== null), {
    timeout: 5000,
    desc: "编辑表单回填出现",
  });
  const values = await win.evaluate(() => ({
    dir: document.querySelector("#auto-watchdir")?.value,
    glob: document.querySelector("#auto-watchglob")?.value,
    debounce: document.querySelector("#auto-debounce")?.value,
    cooldown: document.querySelector("#auto-cooldown")?.value,
    maxRuns: document.querySelector("#auto-maxruns")?.value,
    activeTrigger: [...document.querySelectorAll(".auto-form-card .audit-time-chips .audit-chip.is-active")].map(
      (el) => (el.textContent ?? "").trim(),
    ),
    activeEvents: [...document.querySelectorAll(".auto-form-card .auto-toggle-row .mini-btn.active")].map(
      (el) => (el.textContent ?? "").trim(),
    ),
  }));
  assert.equal(values.dir, "reports");
  assert.equal(values.glob, "*.md,*.docx");
  assert.equal(values.debounce, "5");
  assert.equal(values.cooldown, "2");
  assert.equal(values.maxRuns, "9");
  assert.deepEqual(values.activeTrigger, ["文件变化时运行"]);
  assert.deepEqual(values.activeEvents.sort(), ["修改", "新建"].sort());
  await clickButton("取消", "form");
  await waitUntil(() => win.evaluate(() => document.querySelector(".auto-form-card") === null), {
    timeout: 5000,
    desc: "取消后表单关闭",
  });
});

await h.check("⑥ 卡片：监视不可用徽标 + 原因；运行记录：文件变化/手动/定时与文件列表", async () => {
  await waitUntil(
    () =>
      win.evaluate(() => {
        const row = [...document.querySelectorAll(".auto-row")].find((el) =>
          (el.textContent ?? "").includes("文件触发·运行记录"),
        );
        return row !== undefined && (row.textContent ?? "").includes("监视不可用");
      }),
    { timeout: 12000, desc: "预置文件任务显示监视不可用" },
  );
  await win.evaluate(() => {
    const row = [...document.querySelectorAll(".auto-row")].find((el) =>
      (el.textContent ?? "").includes("文件触发·运行记录"),
    );
    row?.querySelector(".auto-row-expand")?.click();
  });
  await waitUntil(
    () => win.evaluate(() => document.querySelector(".auto-run-files") !== null),
    { timeout: 5000, desc: "运行记录展开" },
  );
  const record = await win.evaluate(() => {
    const row = [...document.querySelectorAll(".auto-row")].find((el) =>
      (el.textContent ?? "").includes("文件触发·运行记录"),
    );
    const text = row?.textContent ?? "";
    return {
      hasUnavailable: text.includes("监视不可用"),
      hasReason: text.includes("监视不可用：") && text.includes("不存在"),
      triggerLabels: [...(row?.querySelectorAll(".auto-run-trigger") ?? [])].map((el) =>
        (el.textContent ?? "").trim(),
      ),
      fileItems: [...(row?.querySelectorAll(".auto-run-file-list li") ?? [])].map((el) =>
        (el.textContent ?? "").trim(),
      ),
      more: [...(row?.querySelectorAll(".auto-run-file-more") ?? [])].map((el) =>
        (el.textContent ?? "").trim(),
      ),
      badge: row?.querySelector(".auto-badge-warn")?.textContent ?? "",
    };
  });
  assert.equal(record.badge, "监视不可用", "监视不可用徽标缺失");
  assert.ok(record.hasReason, `展开后缺少监视不可用原因：${record.hasReason}`);
  assert.ok(record.triggerLabels.includes("文件变化"), `缺少文件变化标签：${JSON.stringify(record.triggerLabels)}`);
  assert.ok(record.triggerLabels.includes("手动运行"), "缺少手动运行标签");
  assert.ok(record.triggerLabels.includes("定时运行"), "老记录（无 trigger）应按定时显示");
  assert.equal(record.fileItems.length, 10, "文件列表最多显示 10 个");
  assert.ok(record.fileItems[0].startsWith("reports/old-0.md"), `文件列表第一项不对：${record.fileItems[0]}`);
  assert.ok(record.more.includes("另有 3 个"), `溢出提示不对：${JSON.stringify(record.more)}`);
  await setTheme("light");
  await h.shoot("04-card-and-runs");
});

await h.check("⑦ 深色主题：卡片与文件表单截图（无横向溢出）", async () => {
  await setTheme("dark");
  await h.shoot("05-dark-card");
  // 打开编辑表单，检查窄窗/深色下字段与预览仍可用
  await win.evaluate(() => {
    const row = [...document.querySelectorAll(".auto-row")].find((el) =>
      (el.textContent ?? "").includes("文件触发验证"),
    );
    const btn = [...(row?.querySelectorAll("button") ?? [])].find(
      (el) => (el.textContent ?? "").trim() === "编辑",
    );
    btn?.click();
  });
  await waitUntil(() => win.evaluate(() => document.querySelector("#auto-watchdir") !== null), {
    timeout: 5000,
    desc: "深色下编辑表单出现",
  });
  await clickButton("预览匹配", "form");
  await waitUntil(() => win.evaluate(() => document.querySelector(".auto-preview-result") !== null), {
    timeout: 8000,
    desc: "深色下预览结果出现",
  });
  const overflow = await win.evaluate(() => {
    const card = document.querySelector(".auto-form-card");
    return card === null ? 0 : card.scrollWidth - card.clientWidth;
  });
  assert.ok(overflow <= 1, `深色表单出现横向溢出：${overflow}px`);
  await h.shoot("06-dark-form");
  await clickButton("取消", "form");
  await setTheme("light");
});

await h.finish();
