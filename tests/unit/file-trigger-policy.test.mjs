/**
 * 「文件触发器」匹配策略（`src/main/daemon/file-trigger-policy.js`）的单测。
 *
 * 为什么值得单独测：这条链路上没有编译期检查，写错一处不会崩，只会**静默地**
 * 多触发或少触发 ——
 *   · 忽略规则写窄：编辑器保存产生的 `~$` 锁文件、`*.tmp` 被当成正文；
 *   · 路径边界写松：`../outside` 或符号链接把工作目录之外的变化引进来；
 *   · 冷却/限流写反：自触发风暴（Agent 运行中写自己的监视目录）无限连锁；
 *   · 大小写写死：`.DOCX` 在 macOS 上匹配不上。
 * 这些都是纯判定，最适合用固定时间戳 + 真实临时目录钉住。
 *
 * 不 import Electron；真实文件系统只用来构造「存在 / 不存在 / 符号链接」三种形态。
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	DEFAULT_FILE_TRIGGER,
	FILE_TRIGGER_MAX_PENDING,
	completeRun,
	emptyFileTriggerState,
	ignoredPath,
	matchFileEvent,
	previewMatchingFiles,
	validateFileTrigger,
} from "../../src/main/daemon/file-trigger-policy.js";

const ROOT = mkdtempSync(join(tmpdir(), "zw-file-trigger-"));
const WORKSPACE = join(ROOT, "workspace");
const OUTSIDE = join(ROOT, "outside");

mkdirSync(join(WORKSPACE, "reports"), { recursive: true });
mkdirSync(join(WORKSPACE, "node_modules", "pkg"), { recursive: true });
mkdirSync(join(WORKSPACE, ".git"), { recursive: true });
mkdirSync(OUTSIDE, { recursive: true });
writeFileSync(join(WORKSPACE, "reports", "2026-Q4.docx"), "正文");
writeFileSync(join(WORKSPACE, "reports", "2026-Q4.DOCX"), "正文");
writeFileSync(join(WORKSPACE, "notes.txt"), "正文");
writeFileSync(join(OUTSIDE, "secret.docx"), "正文");
// 指向工作目录之外的目录 / 文件：两条都必须被拒绝
symlinkSync(OUTSIDE, join(WORKSPACE, "escape"));
symlinkSync(join(OUTSIDE, "secret.docx"), join(WORKSPACE, "linked.docx"));

afterAll(() => {
	rmSync(ROOT, { recursive: true, force: true });
});

const NOW = 1_700_000_000_000;

/** `matchFileEvent` 的最小入参；用例只覆盖自己关心的那几个字段。 */
function matchInput(overrides = {}) {
	return {
		cwd: WORKSPACE,
		fileTrigger: {
			dir: ".",
			events: ["create", "modify"],
			extensions: [],
			debounceMs: 2000,
			cooldownMs: 60000,
			maxRunsPerHour: 6,
		},
		event: { path: "reports/2026-Q4.docx", type: "create" },
		state: emptyFileTriggerState(),
		now: NOW,
		platform: "darwin",
		...overrides,
	};
}

describe("validateFileTrigger", () => {
	it("空对象补全缺省值", () => {
		const result = validateFileTrigger({ cwd: WORKSPACE, fileTrigger: {}, platform: "darwin" });
		expect(result.ok).toBe(true);
		expect(result.value).toEqual({
			dir: ".",
			events: ["create", "modify"],
			extensions: [],
			debounceMs: DEFAULT_FILE_TRIGGER.debounceMs,
			cooldownMs: DEFAULT_FILE_TRIGGER.cooldownMs,
			maxRunsPerHour: DEFAULT_FILE_TRIGGER.maxRunsPerHour,
		});
	});

	it("非 win32/darwin 平台明确拒绝", () => {
		const result = validateFileTrigger({ cwd: WORKSPACE, fileTrigger: {}, platform: "linux" });
		expect(result.ok).toBe(false);
		expect(result.reason).toBe("platform-unsupported");
		expect(result.message).toContain("Linux");
	});

	it("fileTrigger 缺失时报错（trigger 为 file 时必填）", () => {
		const result = validateFileTrigger({ cwd: WORKSPACE, platform: "darwin" });
		expect(result.ok).toBe(false);
		expect(result.reason).toBe("missing");
	});

	it("cwd 缺失时报错", () => {
		const result = validateFileTrigger({ cwd: "", fileTrigger: {}, platform: "darwin" });
		expect(result.ok).toBe(false);
		expect(result.reason).toBe("cwd-invalid");
	});

	it("绝对路径目录被拒绝", () => {
		const result = validateFileTrigger({
			cwd: WORKSPACE,
			fileTrigger: { dir: OUTSIDE },
			platform: "darwin",
		});
		expect(result.ok).toBe(false);
		expect(result.reason).toBe("dir-invalid");
	});

	it("../ 越界的目录被拒绝", () => {
		const result = validateFileTrigger({
			cwd: WORKSPACE,
			fileTrigger: { dir: "../outside" },
			platform: "darwin",
		});
		expect(result.ok).toBe(false);
		expect(result.reason).toBe("dir-outside");
	});

	it("指向工作目录之外的符号链接目录被拒绝", () => {
		const result = validateFileTrigger({
			cwd: WORKSPACE,
			fileTrigger: { dir: "escape" },
			platform: "darwin",
		});
		expect(result.ok).toBe(false);
		expect(result.reason).toBe("dir-outside");
		expect(result.message).toContain("符号链接");
	});

	it("尚未创建的目录允许保存（先建任务、后建目录）", () => {
		const result = validateFileTrigger({
			cwd: WORKSPACE,
			fileTrigger: { dir: "later/reports" },
			platform: "darwin",
		});
		expect(result.ok).toBe(true);
		expect(result.value.dir).toBe("later/reports");
	});

	it("./ 与重复斜杠被归一化", () => {
		const result = validateFileTrigger({
			cwd: WORKSPACE,
			fileTrigger: { dir: "./reports//" },
			platform: "darwin",
		});
		expect(result.ok).toBe(true);
		expect(result.value.dir).toBe("reports");
	});

	it("events 为空或含未知类型时拒绝", () => {
		for (const events of [[], ["rename"], [3], "create"]) {
			const result = validateFileTrigger({
				cwd: WORKSPACE,
				fileTrigger: { events },
				platform: "darwin",
			});
			expect(result.ok, `events=${JSON.stringify(events)}`).toBe(false);
			expect(result.reason).toBe("events-invalid");
		}
	});

	it("events 去重但保序", () => {
		const result = validateFileTrigger({
			cwd: WORKSPACE,
			fileTrigger: { events: ["modify", "create", "modify"] },
			platform: "darwin",
		});
		expect(result.ok).toBe(true);
		expect(result.value.events).toEqual(["modify", "create"]);
	});

	it("扩展名必须带点且只有字母数字，大小写归一", () => {
		const bad = [["docx"], ["."], [".doc x"], [".docx", 3], [".docx", ".."]];
		for (const extensions of bad) {
			const result = validateFileTrigger({
				cwd: WORKSPACE,
				fileTrigger: { extensions },
				platform: "darwin",
			});
			expect(result.ok, `extensions=${JSON.stringify(extensions)}`).toBe(false);
			expect(result.reason).toBe("extensions-invalid");
		}
		const ok = validateFileTrigger({
			cwd: WORKSPACE,
			fileTrigger: { extensions: [".DOCX", ".pdf", ".docx"] },
			platform: "darwin",
		});
		expect(ok.ok).toBe(true);
		expect(ok.value.extensions).toEqual([".docx", ".pdf"]);
	});

	it("扩展名最多 16 项", () => {
		const extensions = Array.from({ length: 17 }, (_value, index) => `.e${index}`);
		const result = validateFileTrigger({
			cwd: WORKSPACE,
			fileTrigger: { extensions },
			platform: "darwin",
		});
		expect(result.ok).toBe(false);
		expect(result.reason).toBe("extensions-invalid");
	});

	it("数值必须在范围内且是整数", () => {
		const cases = [
			{ debounceMs: 499 },
			{ debounceMs: 60001 },
			{ debounceMs: 1000.5 },
			{ cooldownMs: -1 },
			{ cooldownMs: 86400001 },
			{ maxRunsPerHour: 0 },
			{ maxRunsPerHour: 61 },
		];
		for (const overrides of cases) {
			const result = validateFileTrigger({
				cwd: WORKSPACE,
				fileTrigger: overrides,
				platform: "darwin",
			});
			expect(result.ok, JSON.stringify(overrides)).toBe(false);
			expect(result.reason).toBe("number-invalid");
		}
	});

	it("边界值本身合法", () => {
		const result = validateFileTrigger({
			cwd: WORKSPACE,
			fileTrigger: { debounceMs: 500, cooldownMs: 0, maxRunsPerHour: 60 },
			platform: "darwin",
		});
		expect(result.ok).toBe(true);
		expect(result.value).toMatchObject({ debounceMs: 500, cooldownMs: 0, maxRunsPerHour: 60 });
	});
});

describe("ignoredPath", () => {
	it.each([
		["node_modules/pkg/index.js", "ignored-directory"],
		[".git/HEAD", "ignored-directory"],
		[".zerowork/spills/a.txt", "ignored-directory"],
		["out/main.js", "ignored-directory"],
		["release/app.zip", "ignored-directory"],
		["artifacts/build.exe", "ignored-directory"],
		["OUT/main.js", "ignored-directory"],
		["reports/~$2026-Q4.docx", "ignored-lock-file"],
		["reports/draft.tmp", "ignored-temp-file"],
		["reports/draft.TMP", "ignored-temp-file"],
		["reports/draft.swp", "ignored-temp-file"],
		["reports/.draft.swp", "ignored-temp-file"],
		["reports/.hidden.docx", "ignored-hidden-file"],
	])("%s 被忽略（%s）", (path, reason) => {
		expect(ignoredPath(path)?.reason).toBe(reason);
	});

	it("普通文件不忽略，且不按前缀误伤", () => {
		expect(ignoredPath("reports/2026-Q4.docx")).toBeUndefined();
		expect(ignoredPath("node_modules-old/index.js")).toBeUndefined();
		expect(ignoredPath("releases/2026.docx")).toBeUndefined();
	});
});

describe("matchFileEvent · 基本放行", () => {
	it("命中的创建事件放行，并记账", () => {
		const result = matchFileEvent(matchInput());
		expect(result.action).toBe("run");
		expect(result.files).toEqual([{ path: "reports/2026-Q4.docx", event: "create" }]);
		expect(result.nextState).toMatchObject({
			lastRunAt: NOW,
			runStartedAt: NOW,
			windowStart: NOW,
			windowCount: 1,
			pendingFiles: [],
		});
	});

	it("空扩展名列表 = 所有非忽略文件", () => {
		const result = matchFileEvent(matchInput({ event: { path: "notes.txt", type: "modify" } }));
		expect(result.action).toBe("run");
	});

	it("扩展名大小写不敏感", () => {
		const result = matchFileEvent(
			matchInput({
				fileTrigger: { extensions: [".docx"] },
				event: { path: "reports/2026-Q4.DOCX", type: "create" },
			}),
		);
		expect(result.action).toBe("run");
	});

	it("dir 相对工作目录解析：路径按工作目录回报", () => {
		const result = matchFileEvent(
			matchInput({
				fileTrigger: { dir: "reports" },
				event: { path: "2026-Q4.docx", type: "create" },
			}),
		);
		expect(result.action).toBe("run");
		expect(result.files).toEqual([{ path: "reports/2026-Q4.docx", event: "create" }]);
	});

	it("删除事件的文件已经不存在时按父目录检查（仍放行）", () => {
		const result = matchFileEvent(
			matchInput({
				fileTrigger: { events: ["delete"] },
				event: { path: "reports/gone.docx", type: "delete" },
			}),
		);
		expect(result.action).toBe("run");
		expect(result.files).toEqual([{ path: "reports/gone.docx", event: "delete" }]);
	});
});

describe("matchFileEvent · 规则过滤（drop 必须带可读原因）", () => {
	it("未监听的事件类型", () => {
		const result = matchFileEvent(
			matchInput({ fileTrigger: { events: ["create"] }, event: { path: "notes.txt", type: "modify" } }),
		);
		expect(result.action).toBe("drop");
		expect(result.reason).toBe("event-type");
		expect(result.message).toContain("modify");
	});

	it("扩展名不匹配", () => {
		const result = matchFileEvent(
			matchInput({ fileTrigger: { extensions: [".pdf"] }, event: { path: "notes.txt", type: "create" } }),
		);
		expect(result.action).toBe("drop");
		expect(result.reason).toBe("extension");
		expect(result.message).toContain(".pdf");
	});

	it("依赖目录 / 锁文件 / 临时文件 / 隐藏文件", () => {
		const cases = [
			["node_modules/pkg/index.js", "ignored-directory"],
			["reports/~$2026-Q4.docx", "ignored-lock-file"],
			["reports/draft.tmp", "ignored-temp-file"],
			["reports/.hidden.docx", "ignored-hidden-file"],
		];
		for (const [path, reason] of cases) {
			const result = matchFileEvent(matchInput({ event: { path, type: "create" } }));
			expect(result.action, path).toBe("drop");
			expect(result.reason, path).toBe(reason);
		}
	});
});

describe("matchFileEvent · 路径安全", () => {
	it("绝对路径被拒绝", () => {
		const result = matchFileEvent(
			matchInput({ event: { path: join(OUTSIDE, "secret.docx"), type: "create" } }),
		);
		expect(result.action).toBe("drop");
		expect(result.reason).toBe("path-absolute");
	});

	it(".. 越界被拒绝", () => {
		const result = matchFileEvent(
			matchInput({ event: { path: "../outside/secret.docx", type: "create" } }),
		);
		expect(result.action).toBe("drop");
		expect(result.reason).toBe("path-outside");
	});

	it("符号链接事件被拒绝（不跟随）", () => {
		const result = matchFileEvent(matchInput({ event: { path: "linked.docx", type: "modify" } }));
		expect(result.action).toBe("drop");
		expect(result.reason).toBe("path-symlink");
	});

	it("非法的 now / state / event 形状不会崩，只 drop", () => {
		expect(matchFileEvent(matchInput({ now: Number.NaN })).reason).toBe("invalid-state");
		expect(matchFileEvent(matchInput({ state: "nope" })).reason).toBe("invalid-state");
		expect(matchFileEvent(matchInput({ event: {} })).reason).toBe("invalid-event");
		expect(matchFileEvent(matchInput({ event: { path: "notes.txt", type: "rename" } })).reason).toBe(
			"invalid-event",
		);
	});

	it("平台不支持时 drop 并说明原因", () => {
		const result = matchFileEvent(matchInput({ platform: "linux" }));
		expect(result.action).toBe("drop");
		expect(result.reason).toBe("platform-unsupported");
	});
});

describe("matchFileEvent · 运行中合并（自触发）", () => {
	it("运行中 defer，同一文件只留一条", () => {
		const running = {
			lastRunAt: NOW - 1000,
			runStartedAt: NOW - 1000,
			pendingFiles: [],
			pendingOverflow: 0,
			windowStart: NOW - 1000,
			windowCount: 1,
		};
		const first = matchFileEvent(matchInput({ state: running }));
		expect(first.action).toBe("defer");
		expect(first.reason).toBe("running");
		expect(first.files).toEqual([{ path: "reports/2026-Q4.docx", event: "create" }]);

		const second = matchFileEvent(
			matchInput({ state: first.nextState, event: { path: "reports/2026-Q4.docx", type: "modify" } }),
		);
		expect(second.action).toBe("defer");
		expect(second.files).toHaveLength(1);
		expect(second.files[0]).toEqual({ path: "reports/2026-Q4.docx", event: "modify" });
	});

	it("待跑列表上限 50，超出只计数不静默丢", () => {
		const pendingFiles = Array.from({ length: FILE_TRIGGER_MAX_PENDING }, (_value, index) => ({
			path: `reports/${index}.docx`,
			event: "create",
		}));
		const result = matchFileEvent(
			matchInput({
				state: {
					lastRunAt: NOW - 1000,
					runStartedAt: NOW - 1000,
					pendingFiles,
					pendingOverflow: 0,
					windowStart: NOW - 1000,
					windowCount: 1,
				},
				event: { path: "reports/overflow.docx", type: "create" },
			}),
		);
		expect(result.action).toBe("defer");
		expect(result.nextState.pendingFiles).toHaveLength(FILE_TRIGGER_MAX_PENDING);
		expect(result.nextState.pendingOverflow).toBe(1);
		expect(result.message).toContain("另有 1 个未列出");
	});
});

describe("matchFileEvent · 冷却与每小时上限", () => {
	it("冷却期内 drop，reason 带剩余秒数", () => {
		const result = matchFileEvent(
			matchInput({
				state: {
					...emptyFileTriggerState(),
					lastRunAt: NOW - 30000,
					windowStart: NOW - 30000,
					windowCount: 1,
				},
			}),
		);
		expect(result.action).toBe("drop");
		expect(result.reason).toBe("cooldown");
		// 冷却 60 秒、已过 30 秒 → 还剩 30 秒
		expect(result.message).toContain("30 秒");
	});

	it("冷却为 0 时不拦", () => {
		const result = matchFileEvent(
			matchInput({
				fileTrigger: { cooldownMs: 0 },
				state: { ...emptyFileTriggerState(), lastRunAt: NOW - 1 },
			}),
		);
		expect(result.action).toBe("run");
	});

	it("每小时上限达到时 drop", () => {
		const result = matchFileEvent(
			matchInput({
				fileTrigger: { cooldownMs: 0, maxRunsPerHour: 6 },
				state: { ...emptyFileTriggerState(), windowStart: NOW - 1000, windowCount: 6 },
			}),
		);
		expect(result.action).toBe("drop");
		expect(result.reason).toBe("hourly-limit");
		expect(result.message).toContain("6 次");
	});

	it("窗口过期后重置计数", () => {
		const result = matchFileEvent(
			matchInput({
				fileTrigger: { cooldownMs: 0, maxRunsPerHour: 6 },
				state: { ...emptyFileTriggerState(), windowStart: NOW - 3600000, windowCount: 6 },
			}),
		);
		expect(result.action).toBe("run");
		expect(result.nextState.windowStart).toBe(NOW);
		expect(result.nextState.windowCount).toBe(1);
	});
});

describe("completeRun", () => {
	it("没有待跑文件时只清运行中标记", () => {
		const result = completeRun(
			{ ...emptyFileTriggerState(), runStartedAt: NOW - 1000 },
			{ at: NOW },
		);
		expect(result.action).toBe("drop");
		expect(result.reason).toBe("no-pending");
		expect(result.nextState.runStartedAt).toBe(0);
	});

	it("有待跑文件但冷却未过 → defer，文件保留", () => {
		const result = completeRun(
			{
				...emptyFileTriggerState(),
				lastRunAt: NOW - 1000,
				runStartedAt: NOW - 1000,
				pendingFiles: [{ path: "reports/2026-Q4.docx", event: "create" }],
			},
			{ at: NOW, cooldownMs: 60000 },
		);
		expect(result.action).toBe("defer");
		expect(result.reason).toBe("cooldown");
		expect(result.files).toHaveLength(1);
		expect(result.nextState.pendingFiles).toHaveLength(1);
		expect(result.message).toContain("59 秒");
	});

	it("冷却过后把待跑文件合成一次运行", () => {
		const result = completeRun(
			{
				...emptyFileTriggerState(),
				lastRunAt: NOW - 60000,
				runStartedAt: NOW - 60000,
				pendingFiles: [
					{ path: "reports/2026-Q4.docx", event: "create" },
					{ path: "reports/2026-Q3.docx", event: "modify" },
				],
				windowStart: NOW - 60000,
				windowCount: 1,
			},
			{ at: NOW, cooldownMs: 60000 },
		);
		expect(result.action).toBe("run");
		expect(result.files).toHaveLength(2);
		expect(result.nextState).toMatchObject({
			lastRunAt: NOW,
			runStartedAt: NOW,
			pendingFiles: [],
			windowCount: 2,
		});
	});

	it("每小时上限是硬约束：等待中的文件被丢弃并说明", () => {
		const result = completeRun(
			{
				...emptyFileTriggerState(),
				lastRunAt: NOW - 60000,
				runStartedAt: NOW - 60000,
				pendingFiles: [{ path: "reports/2026-Q4.docx", event: "create" }],
				windowStart: NOW - 60000,
				windowCount: 6,
			},
			{ at: NOW, cooldownMs: 0, maxRunsPerHour: 6 },
		);
		expect(result.action).toBe("drop");
		expect(result.reason).toBe("hourly-limit");
		expect(result.message).toContain("被丢弃");
		expect(result.nextState.pendingFiles).toHaveLength(0);
	});

	it("非法状态或时间不会崩", () => {
		expect(completeRun("nope", { at: NOW }).reason).toBe("invalid-state");
		expect(completeRun(emptyFileTriggerState(), { at: Number.NaN }).reason).toBe("invalid-state");
	});
});

describe("previewMatchingFiles", () => {
	// 专用工作目录：与上面 matchFileEvent 的夹具分开，避免互相污染
	const PREVIEW_WS = join(ROOT, "preview-ws");
	const PREVIEW_OUTSIDE = join(ROOT, "preview-outside");
	mkdirSync(join(PREVIEW_WS, "reports"), { recursive: true });
	mkdirSync(join(PREVIEW_WS, "node_modules", "pkg"), { recursive: true });
	mkdirSync(join(PREVIEW_WS, ".git"), { recursive: true });
	mkdirSync(join(PREVIEW_WS, "many"), { recursive: true });
	mkdirSync(join(PREVIEW_WS, "depth", "1", "2", "3", "4", "5", "6"), { recursive: true });
	mkdirSync(join(PREVIEW_WS, "depth", "1", "2", "3", "4", "5", "6", "7"), { recursive: true });
	mkdirSync(PREVIEW_OUTSIDE, { recursive: true });
	writeFileSync(join(PREVIEW_WS, "reports", "a.md"), "正文");
	writeFileSync(join(PREVIEW_WS, "reports", "b.DOCX"), "正文");
	writeFileSync(join(PREVIEW_WS, "reports", "~$lock.docx"), "锁文件");
	writeFileSync(join(PREVIEW_WS, "reports", "temp.tmp"), "临时");
	writeFileSync(join(PREVIEW_WS, "reports", ".hidden.md"), "隐藏");
	writeFileSync(join(PREVIEW_WS, "notes.txt"), "正文");
	writeFileSync(join(PREVIEW_WS, "node_modules", "pkg", "c.md"), "依赖目录");
	writeFileSync(join(PREVIEW_WS, ".git", "d.md"), "依赖目录");
	writeFileSync(join(PREVIEW_WS, "depth", "1", "2", "3", "4", "5", "6", "ok.md"), "深度 8");
	writeFileSync(
		join(PREVIEW_WS, "depth", "1", "2", "3", "4", "5", "6", "7", "too-deep.md"),
		"深度 9",
	);
	for (let index = 0; index < 25; index += 1) {
		writeFileSync(join(PREVIEW_WS, "many", `f${String(index).padStart(2, "0")}.md`), "正文");
	}
	writeFileSync(join(PREVIEW_OUTSIDE, "secret.md"), "正文");
	symlinkSync(PREVIEW_OUTSIDE, join(PREVIEW_WS, "escape"));
	symlinkSync(join(PREVIEW_OUTSIDE, "secret.md"), join(PREVIEW_WS, "linked.md"));

	const baseTrigger = {
		dir: ".",
		events: ["create", "modify"],
		extensions: [],
		debounceMs: 2000,
		cooldownMs: 60000,
		maxRunsPerHour: 6,
	};

	const preview = (overrides = {}) =>
		previewMatchingFiles({
			cwd: PREVIEW_WS,
			fileTrigger: baseTrigger,
			platform: "darwin",
			...overrides,
		});

	it("返回相对工作目录的匹配文件，跳过忽略目录、锁文件、临时文件、隐藏文件与符号链接", () => {
		const result = preview({ fileTrigger: { ...baseTrigger, dir: "reports" } });
		expect(result.ok).toBe(true);
		expect(result.files).toEqual(["reports/a.md", "reports/b.DOCX"]);
		expect(result.scanned).toBe(2);
		expect(result.truncated).toBe(false);
	});

	it("扩展名过滤大小写不敏感；空数组 = 所有非忽略文件", () => {
		const onlyDocx = preview({
			fileTrigger: { ...baseTrigger, extensions: [".docx"] },
		});
		expect(onlyDocx.files).toContain("reports/b.DOCX");
		expect(onlyDocx.files).not.toContain("reports/a.md");
		expect(onlyDocx.files).not.toContain("notes.txt");

		const all = preview({ limit: 100 });
		expect(all.files).toContain("notes.txt");
		expect(all.files).toContain("reports/a.md");
		// 符号链接、忽略目录里的文件都不出现
		expect(all.files).not.toContain("linked.md");
		expect(all.files).not.toContain("node_modules/pkg/c.md");
		expect(all.files).not.toContain(".git/d.md");
		expect(all.files.some((file) => file.startsWith("escape/"))).toBe(false);
	});

	it("深度上限 8 层：第 8 层文件包含、第 9 层排除", () => {
		const result = preview();
		expect(result.files).toContain("depth/1/2/3/4/5/6/ok.md");
		expect(result.files).not.toContain("depth/1/2/3/4/5/6/7/too-deep.md");
	});

	it("超过 limit 截断：默认 20，truncated 为真且 scanned 是命中总数", () => {
		const result = preview({
			fileTrigger: { ...baseTrigger, dir: "many", extensions: [".md"] },
		});
		expect(result.ok).toBe(true);
		expect(result.files).toHaveLength(20);
		expect(result.scanned).toBe(25);
		expect(result.truncated).toBe(true);
	});

	it("自定义 limit 生效", () => {
		const result = preview({
			fileTrigger: { ...baseTrigger, dir: "many", extensions: [".md"] },
			limit: 3,
		});
		expect(result.files).toHaveLength(3);
		expect(result.scanned).toBe(25);
		expect(result.truncated).toBe(true);
	});

	it("目录不存在 / 不是目录 / 配置非法都返回可诊断的失败", () => {
		const missing = preview({
			fileTrigger: { ...baseTrigger, dir: "deleted" },
		});
		expect(missing.ok).toBe(false);
		expect(missing.reason).toBe("dir-missing");
		expect(missing.message).toContain("deleted");

		const fileAsDir = preview({
			fileTrigger: { ...baseTrigger, dir: "notes.txt" },
		});
		expect(fileAsDir.ok).toBe(false);
		expect(fileAsDir.reason).toBe("dir-invalid");

		const outside = preview({
			fileTrigger: { ...baseTrigger, dir: "../preview-outside" },
		});
		expect(outside.ok).toBe(false);
		expect(outside.reason).toBe("dir-outside");

		const linux = preview({ platform: "linux" });
		expect(linux.ok).toBe(false);
		expect(linux.reason).toBe("platform-unsupported");

		const badNumber = preview({
			fileTrigger: { ...baseTrigger, debounceMs: 1 },
		});
		expect(badNumber.ok).toBe(false);
		expect(badNumber.reason).toBe("number-invalid");
	});

	it("不调用 matchFileEvent：与冷却/限流/运行状态无关", () => {
		// 同一份配置在任意时刻预览结果一致；preview 入参根本没有 state/now
		const first = preview();
		const second = preview();
		expect(second).toEqual(first);
	});
});
