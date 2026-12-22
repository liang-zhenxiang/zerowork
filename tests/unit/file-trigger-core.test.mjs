/**
 * 文件触发器界面纯逻辑（`src/renderer/src/file-trigger-core.js`）的单测。
 *
 * 守的是「表单看着填了、保存下去却变了样」这一类只在界面上才暴露的缺陷：
 * 匹配模式与扩展名数组的双向转换、三个数值字段的范围换算、编辑回填、
 * 以及运行记录里「文件变化 / 手动 / 定时」的判定。
 */
import { describe, expect, it } from "vitest";
import {
	buildFileTriggerFromDraft,
	describeRunFiles,
	fileTriggerNumberDrafts,
	formatExtensions,
	formatWatchGlob,
	lastFileTriggerFileCount,
	normalizeWatchDir,
	parseWatchGlob,
	runTriggerKind,
	runDecisionSummary,
	runTriggerLabel,
	validateFileTriggerNumbers,
	validateWatchGlob,
	watchMetaText,
} from "../../src/renderer/src/file-trigger-core.js";

describe("匹配模式（watchGlob）解析与反向拼装", () => {
	it("*.md,*.docx → extensions 数组", () => {
		expect(parseWatchGlob("*.md,*.docx")).toEqual([".md", ".docx"]);
	});

	it("支持 .md / md / 大写 / 中文逗号 / 重复项", () => {
		expect(parseWatchGlob(".md")).toEqual([".md"]);
		expect(parseWatchGlob("md")).toEqual([".md"]);
		expect(parseWatchGlob("*.MD, *.md，*.DOCX")).toEqual([".md", ".docx"]);
	});

	it("留空与 * 都表示所有非忽略文件", () => {
		expect(parseWatchGlob("")).toEqual([]);
		expect(parseWatchGlob("  ")).toEqual([]);
		expect(parseWatchGlob("*")).toEqual([]);
		expect(validateWatchGlob("")).toEqual({ ok: true, extensions: [] });
		expect(validateWatchGlob("*")).toEqual({ ok: true, extensions: [] });
	});

	it("反向拼装：空数组 → *，否则 *.md,*.docx", () => {
		expect(formatWatchGlob([])).toBe("*");
		expect(formatWatchGlob([".md", ".docx"])).toBe("*.md,*.docx");
		expect(formatWatchGlob(["md"])).toBe("*.md");
	});

	it("解析与反向拼装互逆（往返一致）", () => {
		const extensions = parseWatchGlob("*.md,*.docx");
		expect(parseWatchGlob(formatWatchGlob(extensions))).toEqual(extensions);
		expect(parseWatchGlob(formatWatchGlob([]))).toEqual([]);
	});

	it("无法识别的片段报错，不静默丢掉", () => {
		const result = validateWatchGlob("*.md,??");
		expect(result.ok).toBe(false);
		expect(result.message).toContain("??");
	});

	it("扩展名超过 16 项报错", () => {
		const many = Array.from({ length: 17 }, (_, index) => `*.e${index}`).join(",");
		const result = validateWatchGlob(many);
		expect(result.ok).toBe(false);
		expect(result.message).toContain("16");
	});
});

describe("监视目录归一化", () => {
	it("去尾斜杠、反斜杠转正斜杠、空路径归一为 .", () => {
		expect(normalizeWatchDir("reports/")).toEqual({ ok: true, dir: "reports" });
		expect(normalizeWatchDir("reports\\2026")).toEqual({ ok: true, dir: "reports/2026" });
		expect(normalizeWatchDir(".")).toEqual({ ok: true, dir: "." });
		expect(normalizeWatchDir("./reports//sub")).toEqual({ ok: true, dir: "reports/sub" });
	});

	it("中间 .. 弹栈，与 daemon 同口径", () => {
		expect(normalizeWatchDir("reports/../notes")).toEqual({ ok: true, dir: "notes" });
	});

	it("留空、绝对路径、跑出工作区都报错", () => {
		expect(normalizeWatchDir("").ok).toBe(false);
		expect(normalizeWatchDir("  ").ok).toBe(false);
		expect(normalizeWatchDir("/etc").ok).toBe(false);
		expect(normalizeWatchDir("C:\\Users").ok).toBe(false);
		expect(normalizeWatchDir("../outside").ok).toBe(false);
	});
});

describe("数值字段校验（与 daemon 范围一致）", () => {
	it("默认草稿换算成毫秒与次数", () => {
		expect(
			validateFileTriggerNumbers({
				debounceSeconds: "2",
				cooldownMinutes: "1",
				maxRunsPerHour: "6",
			}),
		).toEqual({
			ok: true,
			value: { debounceMs: 2000, cooldownMs: 60000, maxRunsPerHour: 6 },
		});
	});

	it("边界值：0.5 秒 → 500ms，60 秒 → 60000ms，0 分钟 → 0ms，1440 分钟 → 86400000ms", () => {
		expect(
			validateFileTriggerNumbers({
				debounceSeconds: "0.5",
				cooldownMinutes: "0",
				maxRunsPerHour: "1",
			}).value,
		).toEqual({ debounceMs: 500, cooldownMs: 0, maxRunsPerHour: 1 });
		expect(
			validateFileTriggerNumbers({
				debounceSeconds: "60",
				cooldownMinutes: "1440",
				maxRunsPerHour: "60",
			}).value,
		).toEqual({ debounceMs: 60000, cooldownMs: 86400000, maxRunsPerHour: 60 });
	});

	it("越界与非法输入按字段报错", () => {
		const result = validateFileTriggerNumbers({
			debounceSeconds: "0.4",
			cooldownMinutes: "-1",
			maxRunsPerHour: "1.5",
		});
		expect(result.ok).toBe(false);
		expect(Object.keys(result.errors).sort()).toEqual([
			"cooldownMinutes",
			"debounceSeconds",
			"maxRunsPerHour",
		]);
		expect(result.errors.debounceSeconds).toContain("0.5–60");
		expect(result.errors.cooldownMinutes).toContain("0–1440");
		expect(result.errors.maxRunsPerHour).toContain("1–60");
	});

	it("空串与非数字报错（不悄悄当成 0）", () => {
		const result = validateFileTriggerNumbers({
			debounceSeconds: "",
			cooldownMinutes: "abc",
			maxRunsPerHour: "",
		});
		expect(result.ok).toBe(false);
		expect(Object.keys(result.errors)).toHaveLength(3);
	});

	it("编辑回填：缺字段时给安全默认，不崩溃", () => {
		expect(fileTriggerNumberDrafts(undefined)).toEqual({
			debounceSeconds: "2",
			cooldownMinutes: "1",
			maxRunsPerHour: "6",
		});
		expect(
			fileTriggerNumberDrafts({
				debounceMs: 500,
				cooldownMs: 90000,
				maxRunsPerHour: 12,
			}),
		).toEqual({
			debounceSeconds: "0.5",
			cooldownMinutes: "1.5",
			maxRunsPerHour: "12",
		});
	});
});

describe("buildFileTriggerFromDraft", () => {
	const base = {
		watchDir: "reports/",
		watchGlob: "*.md,*.docx",
		watchEvents: ["create", "modify"],
		debounceSeconds: "2",
		cooldownMinutes: "1",
		maxRunsPerHour: "6",
	};

	it("构造完整 fileTrigger（dir 用表单的 watchDir，不再写死 .）", () => {
		const result = buildFileTriggerFromDraft(base);
		expect(result).toEqual({
			ok: true,
			fileTrigger: {
				dir: "reports",
				events: ["create", "modify"],
				extensions: [".md", ".docx"],
				debounceMs: 2000,
				cooldownMs: 60000,
				maxRunsPerHour: 6,
			},
		});
	});

	it("匹配模式留空 = 所有非忽略文件，合法", () => {
		const result = buildFileTriggerFromDraft({ ...base, watchGlob: "" });
		expect(result.ok).toBe(true);
		expect(result.fileTrigger.extensions).toEqual([]);
	});

	it("非法字段按字段名返回错误（就地显示）", () => {
		const result = buildFileTriggerFromDraft({
			...base,
			watchDir: "../outside",
			watchGlob: "??",
			watchEvents: [],
			debounceSeconds: "99",
		});
		expect(result.ok).toBe(false);
		expect(Object.keys(result.errors).sort()).toEqual([
			"debounceSeconds",
			"watchDir",
			"watchEvents",
			"watchGlob",
		]);
	});
});

describe("卡片摘要与运行记录触发来源", () => {
	it("watchMetaText 显示目录与模式", () => {
		expect(watchMetaText({ dir: "reports", extensions: [".md", ".docx"] })).toBe(
			"目录监视 · reports · *.md, *.docx",
		);
		expect(watchMetaText({ dir: ".", extensions: [] })).toBe("目录监视 · . · 所有文件");
		expect(formatExtensions([])).toBe("所有文件");
	});

	it("运行记录触发来源：file / manual / schedule，老记录按定时", () => {
		expect(runTriggerKind({ trigger: { type: "file", files: [] } })).toBe("file");
		expect(runTriggerKind({ trigger: { type: "manual" } })).toBe("manual");
		expect(runTriggerKind({ trigger: { type: "schedule" } })).toBe("schedule");
		expect(runTriggerKind({})).toBe("schedule");
		expect(runTriggerKind(undefined)).toBe("schedule");
		expect(runTriggerLabel({ trigger: { type: "file" } })).toBe("文件变化");
		expect(runTriggerLabel({ trigger: { type: "manual" } })).toBe("手动运行");
		expect(runTriggerLabel({})).toBe("定时运行");
	});

	it("describeRunFiles 最多 10 个 + 另有 N 个（含 overflow）", () => {
		const files = Array.from({ length: 13 }, (_, index) => ({
			path: `reports/f${index}.md`,
			event: index === 0 ? "create" : "modify",
		}));
		const result = describeRunFiles(
			{ trigger: { type: "file", files, overflow: 2 } },
			10,
		);
		expect(result.items).toHaveLength(10);
		expect(result.hidden).toBe(5);
		expect(result.items[0]).toEqual({
			path: "reports/f0.md",
			event: "create",
			eventLabel: "新建",
		});
		expect(result.items[1].eventLabel).toBe("修改");
	});

	it("非文件触发不编造文件列表", () => {
		expect(describeRunFiles({ trigger: { type: "manual" } })).toEqual({
			items: [],
			hidden: 0,
		});
		expect(describeRunFiles({})).toEqual({ items: [], hidden: 0 });
	});

	it("lastFileTriggerFileCount 找最近一次文件触发（含 overflow）", () => {
		const runs = [
			{ startedAt: 100, trigger: { type: "schedule" } },
			{ startedAt: 200, trigger: { type: "file", files: [{ path: "a.md" }], overflow: 1 } },
			{ startedAt: 300, trigger: { type: "manual" } },
		];
		expect(lastFileTriggerFileCount(runs)).toBe(2);
		expect(lastFileTriggerFileCount([{ startedAt: 1, trigger: { type: "schedule" } }])).toBe(
			undefined,
		);
		expect(lastFileTriggerFileCount(undefined)).toBe(undefined);
	});
});


describe("runDecisionSummary（#740 第五十八轮 F3/F5）", () => {
	it("老记录（无 trigger.decision）返回 undefined——不编造", () => {
		expect(
			runDecisionSummary({
				startedAt: 1,
				trigger: { type: "file", files: [{ path: "a.md", event: "modify" }] },
			}),
		).toBeUndefined();
		expect(runDecisionSummary({ trigger: { type: "manual" } })).toBeUndefined();
		expect(runDecisionSummary(void 0)).toBeUndefined();
	});

	it("有 decision 且合并了待跑 → 文案带「待跑放行 N 个」", () => {
		const summary = runDecisionSummary({
			trigger: {
				type: "file",
				files: [{ path: "a.md", event: "modify" }],
				decision: { action: "run", mergedPending: 3 },
			},
		});
		expect(summary).not.toBeUndefined();
		expect(summary.line).toContain("文件变化触发");
		expect(summary.line).toContain("待跑放行 3 个");
		expect(summary.mergedPending).toBe(3);
	});

	it("carryPending（运行结束后放行）同口径", () => {
		const summary = runDecisionSummary({
			trigger: {
				type: "file",
				files: [{ path: "b.md", event: "create" }],
				decision: { action: "run", carryPending: 2 },
			},
		});
		expect(summary?.line).toContain("待跑放行 2 个");
	});

	it("action 非法或无待跑信息 → undefined（不显示空决策行）", () => {
		expect(
			runDecisionSummary({
				trigger: { type: "file", files: [], decision: { action: "unknown" } },
			}),
		).toBeUndefined();
	});
});


describe("runDecisionSummary 冷却剩余（#742 第五十九轮 F2/F3）", () => {
	it("cooldownSeconds > 0 → 文案带「冷却剩余 N 秒」", () => {
		const summary = runDecisionSummary({
			trigger: {
				type: "file",
				files: [{ path: "a.md", event: "modify" }],
				decision: { action: "run", cooldownSeconds: 45 },
			},
		});
		expect(summary).not.toBeUndefined();
		expect(summary.line).toContain("冷却剩余 45 秒");
		expect(summary.cooldownSeconds).toBe(45);
	});

	it("cooldownSeconds 为 0 或缺失 → 不显示冷却段", () => {
		expect(
			runDecisionSummary({
				trigger: {
					type: "file",
					files: [{ path: "b.md", event: "create" }],
					decision: { action: "run", cooldownSeconds: 0 },
				},
			})?.line,
		).not.toContain("冷却");
		expect(
			runDecisionSummary({
				trigger: {
					type: "file",
					files: [{ path: "c.md", event: "modify" }],
					decision: { action: "run" },
				},
			})?.line,
		).not.toContain("冷却");
	});
});
