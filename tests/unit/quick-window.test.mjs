/**
 * 速令浮窗纯决策的单元测试（#706）。
 *
 * 守三件事：
 *   1. 窗口定位 —— 光标偏移、四边夹取、多屏工作区偏移、无光标居中；
 *   2. 切换决策 —— 可见且聚焦才隐藏，其余都显示；
 *   3. 热键状态 —— 成功 / 被占用 / 抛错 / 平台不支持四态可辨，
 *      且默认热键不与主窗口的 Shift+Alt+W 冲突。
 *
 * 直接 import 纯模块，不碰 Electron（同 desktop-behavior.test.mjs 的模式）。
 */
import { describe, expect, it, vi } from "vitest";
import {
	QUICK_WINDOW_CURSOR_OFFSET,
	QUICK_WINDOW_SIZE,
	computeQuickBounds,
	decideQuickToggle,
	quickShortcutStatus,
} from "../../src/main/quick-window.js";
import { DEFAULT_GLOBAL_SHORTCUT, DEFAULT_QUICK_SHORTCUT } from "../../src/shared/ipc.js";

const DISPLAY = { workArea: { x: 0, y: 0, width: 1920, height: 1080 } };

describe("computeQuickBounds —— 浮窗定位", () => {
	it("尺寸常量固定为 560×420", () => {
		expect(QUICK_WINDOW_SIZE).toEqual({ width: 560, height: 420 });
	});

	it("有光标时落在光标右下偏移 12px 处", () => {
		expect(computeQuickBounds({ cursor: { x: 100, y: 200 }, display: DISPLAY })).toEqual({
			x: 100 + QUICK_WINDOW_CURSOR_OFFSET,
			y: 200 + QUICK_WINDOW_CURSOR_OFFSET,
			width: 560,
			height: 420,
		});
	});

	it("光标贴近右边缘时夹回工作区内（右边不越界）", () => {
		const bounds = computeQuickBounds({ cursor: { x: 1900, y: 100 }, display: DISPLAY });
		expect(bounds.x).toBe(1920 - 560);
		expect(bounds.x + bounds.width).toBe(1920);
	});

	it("光标贴近下边缘时夹回工作区内（下边不越界）", () => {
		const bounds = computeQuickBounds({ cursor: { x: 100, y: 1070 }, display: DISPLAY });
		expect(bounds.y).toBe(1080 - 420);
		expect(bounds.y + bounds.height).toBe(1080);
	});

	it("光标在左/上边界之外时夹回工作区左上角", () => {
		const bounds = computeQuickBounds({ cursor: { x: -50, y: -80 }, display: DISPLAY });
		expect(bounds.x).toBe(0);
		expect(bounds.y).toBe(0);
	});

	it("多屏：工作区带偏移时夹取以该屏的 workArea 为准", () => {
		const second = { workArea: { x: 1920, y: 40, width: 1280, height: 720 } };
		const bounds = computeQuickBounds({ cursor: { x: 3190, y: 750 }, display: second });
		expect(bounds).toEqual({
			x: 1920 + 1280 - 560,
			y: 40 + 720 - 420,
			width: 560,
			height: 420,
		});
	});

	it("无光标时在工作区内居中（带偏移的多屏也对）", () => {
		const second = { workArea: { x: 1920, y: 40, width: 1280, height: 720 } };
		const bounds = computeQuickBounds({ cursor: null, display: second });
		expect(bounds).toEqual({
			x: 1920 + (1280 - 560) / 2,
			y: 40 + (720 - 420) / 2,
			width: 560,
			height: 420,
		});
	});

	it("光标坐标非有限数时退化为居中", () => {
		const bounds = computeQuickBounds({ cursor: { x: Number.NaN, y: 10 }, display: DISPLAY });
		expect(bounds.x).toBe((1920 - 560) / 2);
		expect(bounds.y).toBe((1080 - 420) / 2);
	});

	it("工作区比浮窗还小时贴住工作区左上角（不产生负坐标）", () => {
		const tiny = { workArea: { x: 10, y: 20, width: 400, height: 300 } };
		expect(computeQuickBounds({ cursor: { x: 500, y: 500 }, display: tiny })).toEqual({
			x: 10,
			y: 20,
			width: 560,
			height: 420,
		});
	});
});

describe("decideQuickToggle —— 切换决策", () => {
	it("可见且聚焦 → 隐藏", () => {
		expect(decideQuickToggle({ visible: true, focused: true })).toBe("hide");
	});

	it("可见但失焦 → 显示（重新定位并聚焦）", () => {
		expect(decideQuickToggle({ visible: true, focused: false })).toBe("show");
	});

	it("隐藏（无论聚焦标记如何）→ 显示", () => {
		expect(decideQuickToggle({ visible: false, focused: false })).toBe("show");
		expect(decideQuickToggle({ visible: false, focused: true })).toBe("show");
	});

	it("缺省/非法状态一律按显示处理", () => {
		expect(decideQuickToggle({})).toBe("show");
		expect(decideQuickToggle()).toBe("show");
	});
});

describe("quickShortcutStatus —— 热键状态判定", () => {
	it("Windows / macOS 注册成功 → registered", () => {
		for (const platform of ["win32", "darwin"]) {
			const register = vi.fn(() => true);
			expect(quickShortcutStatus({ platform, accelerator: "Shift+Alt+Q", register })).toEqual({
				kind: "registered",
				accelerator: "Shift+Alt+Q",
			});
			expect(register).toHaveBeenCalledWith("Shift+Alt+Q");
		}
	});

	it("热键被占用（register 返回 false）→ failed 且带原因", () => {
		const status = quickShortcutStatus({
			platform: "win32",
			accelerator: "Shift+Alt+Q",
			register: () => false,
		});
		expect(status.kind).toBe("failed");
		expect(status.accelerator).toBe("Shift+Alt+Q");
		expect(typeof status.reason).toBe("string");
		expect(status.reason.length).toBeGreaterThan(0);
	});

	it("register 抛错 → 降级为 failed，不向调用方抛异常", () => {
		const status = quickShortcutStatus({
			platform: "darwin",
			accelerator: "Shift+Alt+Q",
			register: () => {
				throw new Error("accelerator 非法");
			},
		});
		expect(status).toEqual({
			kind: "failed",
			accelerator: "Shift+Alt+Q",
			reason: "accelerator 非法",
		});
	});

	it("抛出的不是 Error 时也有可读原因", () => {
		const status = quickShortcutStatus({
			platform: "win32",
			accelerator: "Shift+Alt+Q",
			register: () => {
				throw "boom";
			},
		});
		expect(status.kind).toBe("failed");
		expect(status.reason).toBe("热键注册失败");
	});

	it("非 Windows/macOS → unsupported 并说明原因，且不调用 register", () => {
		const register = vi.fn(() => true);
		const status = quickShortcutStatus({
			platform: "linux",
			accelerator: "Shift+Alt+Q",
			register,
		});
		expect(status.kind).toBe("unsupported");
		expect(status.accelerator).toBe("Shift+Alt+Q");
		expect(status.reason).toContain("Windows");
		expect(register).not.toHaveBeenCalled();
	});

	it("缺省 accelerator 使用默认速令热键", () => {
		const status = quickShortcutStatus({ platform: "win32", register: () => true });
		expect(status.accelerator).toBe(DEFAULT_QUICK_SHORTCUT);
	});
});

describe("默认热键", () => {
	it("为 Shift+Alt+Q，且与主窗口唤起键 Shift+Alt+W 不冲突", () => {
		expect(DEFAULT_QUICK_SHORTCUT).toBe("Shift+Alt+Q");
		expect(DEFAULT_GLOBAL_SHORTCUT).toBe("Shift+Alt+W");
		expect(DEFAULT_QUICK_SHORTCUT).not.toBe(DEFAULT_GLOBAL_SHORTCUT);
	});
});
