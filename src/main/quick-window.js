/*
 * quick-window.js —— 速令浮窗的**纯决策**（#706）
 *
 * 全部是不碰 Electron 的纯函数，单测在 `tests/unit/quick-window.test.mjs`
 * 直接 import 本文件。与 `desktop-behavior.js` 同一条理由：窗口定位、切换
 * 决策与热键状态判定是主进程接线里最容易悄悄错掉的部分，分出来才写得了单测。
 */
import { DEFAULT_QUICK_SHORTCUT } from "../shared/ipc.js";

/** 浮窗尺寸（约 560×420，见 PRD）。 */
export const QUICK_WINDOW_SIZE = Object.freeze({ width: 560, height: 420 });

/** 光标到浮窗左上角的偏移（向右下各 12px）。 */
export const QUICK_WINDOW_CURSOR_OFFSET = 12;

/** 平台支持范围：与主窗口唤起热键 / 桌面能力同口径，仅 Windows 与 macOS。 */
const QUICK_SUPPORTED_PLATFORMS = new Set(["win32", "darwin"]);

function clamp(value, min, max) {
	// 工作区比浮窗还小时 max < min：贴住工作区左上角（而不是反过来跑出屏幕）。
	if (max < min) return min;
	return Math.min(Math.max(value, min), max);
}

/**
 * 计算浮窗在屏幕上的位置与尺寸。
 *
 * - 有光标：左上角落在光标右下 `QUICK_WINDOW_CURSOR_OFFSET` 处；
 * - 无光标（或缺坐标）：在 `display.workArea` 内居中；
 * - 最后统一夹进 `workArea` —— 光标贴着屏幕右下角时窗口不能跑出可见区域。
 *
 * `display` 的形状与 Electron `screen.getDisplayNearestPoint()` 的返回一致
 * （只读 `workArea`），单测直接传普通对象。
 */
export function computeQuickBounds({ cursor, display, size = QUICK_WINDOW_SIZE } = {}) {
	const width = size?.width ?? QUICK_WINDOW_SIZE.width;
	const height = size?.height ?? QUICK_WINDOW_SIZE.height;
	const area = display?.workArea ?? { x: 0, y: 0, width, height };
	const hasCursor =
		cursor !== null &&
		cursor !== undefined &&
		Number.isFinite(cursor.x) &&
		Number.isFinite(cursor.y);
	let x;
	let y;
	if (hasCursor) {
		x = cursor.x + QUICK_WINDOW_CURSOR_OFFSET;
		y = cursor.y + QUICK_WINDOW_CURSOR_OFFSET;
	} else {
		x = area.x + Math.round((area.width - width) / 2);
		y = area.y + Math.round((area.height - height) / 2);
	}
	return {
		x: clamp(x, area.x, area.x + area.width - width),
		y: clamp(y, area.y, area.y + area.height - height),
		width,
		height,
	};
}

/**
 * 热键/切换触发时该隐藏还是显示：
 * 可见且聚焦 → 隐藏；其余（隐藏 / 可见但失焦）→ 显示并聚焦。
 */
export function decideQuickToggle({ visible, focused } = {}) {
	return visible === true && focused === true ? "hide" : "show";
}

/**
 * 判定热键注册结果（不抛到调用方）：
 *
 * - 非 win32/darwin → `unsupported`（并说明原因，不调用 register）；
 * - register 返回 falsy 或抛错 → `failed`（带原因）；
 * - 否则 → `registered`。
 *
 * 热键是便利功能，注册失败不能炸启动 —— 调用方把返回值原样上报即可。
 */
export function quickShortcutStatus({
	platform,
	accelerator = DEFAULT_QUICK_SHORTCUT,
	register,
} = {}) {
	if (!QUICK_SUPPORTED_PLATFORMS.has(platform)) {
		return {
			kind: "unsupported",
			accelerator,
			reason: "速令浮窗仅支持 Windows 与 macOS",
		};
	}
	if (typeof register !== "function") {
		return {
			kind: "failed",
			accelerator,
			reason: "未提供热键注册函数",
		};
	}
	try {
		const ok = register(accelerator);
		if (ok) return { kind: "registered", accelerator };
		return {
			kind: "failed",
			accelerator,
			reason: "热键可能已被其他程序占用",
		};
	} catch (error) {
		const message =
			error instanceof Error && error.message !== "" ? error.message : "热键注册失败";
		return { kind: "failed", accelerator, reason: message };
	}
}
