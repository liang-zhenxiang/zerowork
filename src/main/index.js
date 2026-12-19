import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, delimiter, basename, extname } from "node:path";
import { URL } from "node:url";
import { app, Menu, BrowserWindow, session, ipcMain, shell, utilityProcess, globalShortcut, dialog, nativeTheme, Tray, Notification, nativeImage, screen, clipboard } from "electron";
import {
  DEFAULT_GLOBAL_SHORTCUT,
  DEFAULT_QUICK_SHORTCUT,
  INVOKE,
  PUSH,
  PDF_EXTENSION,
  OFFICE_EXTENSIONS,
  docKindOf,
} from "../shared/ipc.js";
import { DESKTOP_DEFAULTS, readDesktopPreferences, writeDesktopPreferences } from "./desktop-preferences.js";
import { addRunning, isQuietHours, removeRunning, runningCount, shouldHideOnClose, shouldNotifyCompletion } from "./desktop-behavior.js";
import { QUICK_WINDOW_SIZE, computeQuickBounds, decideQuickToggle, quickShortcutStatus as evaluateQuickShortcutStatus } from "./quick-window.js";
/**
 * 应用的唯一标识。**必须与 `electron-builder.yml` 的 `appId` 完全一致** ——
 * 那个值是安装器的身份（macOS 的 CFBundleIdentifier、Windows 的 AUMID、
 * NSIS 升级用的 GUID 都由它派生），这里是运行时那一半。
 *
 * 不一致时 Windows 上会出问题：安装器把快捷方式的 AUMID 设成 `appId`，
 * 而应用自己报的是另一个值 —— 任务栏固定项与通知分组就对不上了。
 * `npm run check:app-id` 会守住这条一致性。
 */
const APP_ID = "io.github.liang-zhenxiang.zerowork";
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/**
 * 仓库地址。菜单「关于」与设置页「关于」都指向它 —— 两处各写一份字符串迟早漂移，
 * 所以由主进程持有单一常量，设置页那份经 preload 的 appVersion 同款通道暴露不好，
 * 就直接在渲染层复用同一个字面量并用 GUI 断言锁住两者一致（见 ui-about-github.mjs）。
 */
const REPO_URL = "https://github.com/liang-zhenxiang/zerowork";
/** 应用内的「关于」面板与菜单项共用这个地址，避免两处各写一份。 */
const REPO_LABEL = "打开 GitHub 仓库";
const MENU_BAR_ITEMS = [
  { id: "about", label: "关于", mnemonic: "A" },
  { id: "edit", label: "编辑", mnemonic: "E" },
  { id: "window", label: "窗口", mnemonic: "W" }
];
const MENUBAR_HEIGHT = 30;
function appMenuTemplate(isMac, onAbout) {
  const labelOf = (id) => {
    const item = MENU_BAR_ITEMS.find((entry) => entry.id === id);
    if (item === void 0) throw new Error(`菜单项未登记：${id}`);
    return isMac ? item.label : `${item.label}(&${item.mnemonic})`;
  };
  const submenuOf = (id) => {
    if (id === "about") {
      return [
        { label: "关于 ZeroWork", click: onAbout },
        {
          label: REPO_LABEL,
          click: () => {
            void shell.openExternal(REPO_URL);
          }
        },
        { type: "separator" },
        isMac ? { role: "hide", label: "隐藏" } : { role: "quit", label: "退出" }
      ];
    }
    if (id === "edit") {
      return [
        { role: "undo", label: "撤销" },
        { role: "redo", label: "重做" },
        { type: "separator" },
        { role: "cut", label: "剪切" },
        { role: "copy", label: "复制" },
        { role: "paste", label: "粘贴" },
        { role: "selectAll", label: "全选" }
      ];
    }
    if (id === "window") {
      return [
        { role: "minimize", label: "最小化" },
        // zoom 只有 macOS 有意义（Windows 的最大化走窗口控件）。
        ...isMac ? [{ role: "zoom", label: "缩放" }] : [],
        { role: "close", label: "关闭" }
      ];
    }
    throw new Error(`菜单项未实现内容：${id}`);
  };
  return MENU_BAR_ITEMS.map((item) => ({
    id: item.id,
    label: labelOf(item.id),
    submenu: submenuOf(item.id)
  }));
}
function decideToggleAction(state) {
  return state.visible && state.focused ? "minimize" : "restore-focus";
}
class GlobalToggleShortcutController {
  constructor(window2, report, shortcuts) {
    this.window = window2;
    this.report = report;
    this.shortcuts = shortcuts;
  }
  window;
  report;
  shortcuts;
  #status;
  get status() {
    return this.#status;
  }
  /**
   * 注册全局热键。返回 false（热键被占用）不抛错 —— 经 report 记录 failed
   * 状态，应用照常启动（连注册异常
   * 也降级成 failed 上报而不是让启动炸掉；热键是便利功能，不配炸启动）。
   */
  register(accelerator = DEFAULT_GLOBAL_SHORTCUT) {
    let ok;
    try {
      ok = this.shortcuts.register(accelerator, () => this.toggle());
    } catch {
      ok = false;
    }
    this.#status = ok ? { kind: "registered", accelerator } : { kind: "failed", accelerator };
    this.report(this.#status);
    return ok;
  }
  /** 热键按下：可见且聚焦 → 最小化；否则唤起（还原 + 显示 + 聚焦）。 */
  toggle() {
    const state = {
      focused: this.window.isFocused(),
      visible: this.window.isVisible(),
      minimized: this.window.isMinimized()
    };
    if (decideToggleAction(state) === "minimize") {
      this.window.minimize();
      return;
    }
    if (state.minimized) this.window.restore();
    if (!state.visible) this.window.show();
    this.window.focus();
  }
  /** 进程退出时释放（will-quit）。 */
  dispose() {
    this.shortcuts.unregisterAll();
  }
}
const MAIN_HANDLED = [
  INVOKE.daemonStatus,
  INVOKE.globalShortcutStatus,
  // 速令浮窗（#706）：窗口、全局热键与剪贴板都住在主进程，不转发 daemon。
  INVOKE.quickToggle,
  INVOKE.quickShortcutStatus,
  INVOKE.quickClipboardRead,
  INVOKE.quickContinue,
  // 桌面行为偏好由 main 独占读写（desktop.json），daemon 不知道也不该知道。
  INVOKE.desktopPrefsGet,
  INVOKE.desktopPrefsSet,
  /*
   * daemon:shutdown 只由 main 自己在 before-quit 里调（`callDaemon`），
   * **不注册给渲染层**：它在 MAIN_HANDLED 里是为了从批量转发表跳过，
   * 而不是因为 main 会应答它。preload 也没有对应方法。
   */
  INVOKE.daemonShutdown,
  /* #342 F6：lastExit 由 main 本地应答（读 last-exit.json），不转发 daemon。 */
  INVOKE.lastExit,
  INVOKE.openArtifact,
  INVOKE.menuPopup,
  INVOKE.saveArtifactAs,
  INVOKE.pickWorkspaceDirectory,
  INVOKE.pickSkillDirectory,
  INVOKE.pickPackFile,
  INVOKE.pickPackSave,
  INVOKE.pickInputFiles,
  INVOKE.importProfile,
  INVOKE.workspaceReveal,
  /* #662 第四十八轮 F3：备份删除（daemon 校验路径边界，转发）。 */
  INVOKE.deleteBackup,
  /* #520 第三十三轮 B F7：工作区磁盘占用（daemon 统计，转发）。 */
  INVOKE.workspaceDiskUsage,
  /* #623 第四十三轮：交付物删除 / 重命名（daemon 校验路径边界，转发）。 */
  INVOKE.artifactDelete,
  INVOKE.artifactRename,
  // 主题档位：落盘（daemon）+ 生效（themeSource）要在同一次 invoke 里完成，
  // 不能走批量转发（那只落盘），所以拆到这里单独注册。
  INVOKE.setThemePreference,
  // 更新渠道同款拆法：daemon 落盘 + autoUpdater 重配并立即检查。
  INVOKE.setUpdateChannel,
  // 代理设置：daemon 校验与落盘，主进程还要应用到 Chromium session 并重启 daemon，
  // 两件事必须在同一次 invoke 里完成，不能走批量转发（那只落盘）。
  INVOKE.setProxy,
  // 更新器三通道是 main 直连（autoUpdater 住在主进程，daemon 不碰），
  // 不进批量转发表——转发给 daemon 只会得到「未知通道」。
  INVOKE.getUpdateState,
  INVOKE.checkForUpdates,
  INVOKE.installUpdate,
  // macOS 的应用内下载与打开安装包：下载走 Electron net，
  // 打开走 shell —— 两者都住在主进程，同样不进批量转发表。
  INVOKE.downloadUpdate,
  INVOKE.openUpdateInstaller,
  // 同步通道（preload 用 sendSync），不能走 ipcMain.handle 的批量转发
  INVOKE.appVersion
];
let window;
let daemon;
/*
 * 退出流程的两道闸（都只置位、不复位 —— 一次进程生命周期只退一次）：
 *   quitStarted  —— 收尾流程已启动；此刻再来的退出请求要继续拦，否则会绕过等待。
 *   quitFinished —— kill / 写标记 / 再 quit 这一套已经执行；计时器与 daemon 回包
 *                   谁先到都不会重复执行，`app.quit()` 那次才真正放行。
 */
let quitStarted = false;
let quitFinished = false;
let daemonStatus = { kind: "starting" };
let globalShortcutStatus;
let toggleShortcut;
/* ── 速令浮窗（#706）─────────────────────────────────────────────────
 * 懒创建：只有用户第一次唤出速令（热键 / IPC）才建 BrowserWindow；
 * 关闭/失焦只 hide 不销毁，退出时统一注销热键并 destroy。
 * 剪贴板只在「显示」那一刻读一次并推给浮窗 —— 不做后台监听、不落盘。 */
let quickWindow;
let quickShortcutState = {
  kind: "failed",
  accelerator: DEFAULT_QUICK_SHORTCUT,
  reason: "热键尚未注册"
};
const pending = /* @__PURE__ */ new Map();
function send(channel, payload) {
  if (window?.isDestroyed() === false) window.webContents.send(channel, payload);
}
/*
 * ── 托盘值守与桌面偏好（#422）──────────────────────────────────────
 * 三项用户可选的桌面行为：
 *   · closeToTray      —— 关闭窗口只隐藏到托盘，daemon 与会话继续；
 *   · notifyOnComplete —— 一轮结束且窗口不在前台时发系统通知；
 *   · launchAtLogin    —— 登录系统时自动启动。
 *
 * 两条硬性质：
 *   · **退出链路一字不改**。托盘「退出」只调 app.quit()，仍然经过
 *     before-quit 的 daemonShutdown + 2.5s 兜底 + clean 标记 —— 关窗拦截
 *     靠 shouldHideOnClose 的 quitting 参数给退出让路，不新增第二套闸。
 *   · **托盘图标内嵌 data URL**，不新增打包资源（build/ 不进安装包）。
 *     图标是 16×16 PNG：macOS 用黑色模板图（系统按菜单栏明暗自动着色），
 *     其余平台用白色字形 + 深色描边（浅色任务栏上也能看清）。
 */
const TRAY_ICON_MAC = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAIklEQVR42mNgGJbgPwFMewMIGTyqmZ6ayYrG/7RMB4MUAACpTSzUq6KjCQAAAABJRU5ErkJggg==";
const TRAY_ICON_DEFAULT = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAOElEQVR42mNgGFRAXtP8PzEYrwGEAO0NwIWJMgCXgciaiTZgmGkmKh2gayY5GonRTNAAipPygAAABOoP4P6E9qIAAAAASUVORK5CYII=";
let desktopPrefs = { ...DESKTOP_DEFAULTS };
let tray;
let notificationUnsupportedWarned = false;
let badgeCount = 0;
/** 正在运行的 run（按 runId 去重）。托盘菜单只显示数量，不显示会话内容。 */
const runningRuns = new Set();

/** 完整支持托盘与登录项的平台范围（与 README 的「平台支持」一致）。 */
function desktopPlatformSupported() {
  return process.platform === "win32" || process.platform === "darwin";
}

/**
 * 实际生效的「关窗到托盘」：平台支持**且**用户开着。
 * 手改 desktop.json 在 Linux 上打开它也不会生效 —— 与设置页的禁用口径一致，
 * 不让文件里的值制造一个平台不支持的运行态。
 */
function closeToTrayEnabled() {
  return desktopPlatformSupported() && desktopPrefs.closeToTray === true;
}

function trayIcon() {
  const image = nativeImage.createFromDataURL(process.platform === "darwin" ? TRAY_ICON_MAC : TRAY_ICON_DEFAULT);
  // 模板图只用 alpha 通道：黑色 + alpha 由系统染成菜单栏当前的前景色。
  if (process.platform === "darwin") image.setTemplateImage(true);
  return image;
}

/** 统一唤起窗口：隐藏 → show、最小化 → restore、已销毁 → 重建。 */
function showWindow() {
  if (window === void 0 || window.isDestroyed()) {
    createWindow();
    return;
  }
  if (window.isMinimized()) window.restore();
  if (!window.isVisible()) window.show();
  window.focus();
  /* #439 F4：用户回来了，Badge 清零。 */
  if (process.platform === "darwin" && badgeCount > 0) {
    badgeCount = 0;
    try {
      app.dock?.setBadge("");
    } catch {
    }
  }
}

/** 托盘菜单的「打开自动化」：唤起窗口并让渲染层切到自动化视图。 */
function openAutomationsFromTray() {
  showWindow();
  send(PUSH.appLaunch, { kind: "open-view", view: "automations" });
}

function refreshTrayMenu() {
  if (tray === void 0) return;
  const count = runningCount(runningRuns);
  const template = [
    { label: "显示 ZeroWork", click: () => showWindow() },
    ...count > 0 ? [{ label: `运行中 ${count} 个任务`, enabled: false }] : [],
    { label: "打开自动化", click: () => openAutomationsFromTray() },
    { type: "separator" },
    // 退出只触发 app.quit()：收尾仍走 before-quit 的既有链路（不新增闸门）。
    { label: "退出 ZeroWork", click: () => app.quit() }
  ];
  tray.setContextMenu(Menu.buildFromTemplate(template));
}

/**
 * 建托盘（幂等）。失败时**不吞**：记 warning 与事件日志，应用照常运行；
 * 设置页会通过 `traySupported` / 实际行为如实反映（e2e 也不依赖托盘对象）。
 */
function ensureTray() {
  if (tray !== void 0) return tray;
  try {
    tray = new Tray(trayIcon());
    tray.setToolTip("ZeroWork");
    // Windows / Linux：左键点击直接唤起窗口（右键才是菜单）。
    // macOS 的 setContextMenu 会让左键直接弹菜单，再绑 click 会显得多余。
    if (process.platform !== "darwin") tray.on("click", () => showWindow());
    refreshTrayMenu();
    return tray;
  } catch (error) {
    tray = void 0;
    console.warn("[main] 创建托盘图标失败，关闭窗口到托盘不可用:", error);
    appendMainEventLog({
      kind: "tray",
      event: "create_failed",
      message: error instanceof Error ? error.message : String(error)
    });
    return void 0;
  }
}

function destroyTray() {
  if (tray === void 0) return;
  try {
    tray.destroy();
  } catch {
    // 已经销毁 / 系统正在退出：没有需要善后的东西。
  }
  tray = void 0;
}

/**
 * 应用开机自启。平台不在支持范围（Linux）时返回 false —— 调用方与设置页
 * 都据此说明「不支持」，而不是假装设置成功。
 */
function applyLoginItem(enabled) {
  if (!desktopPlatformSupported()) return false;
  try {
    app.setLoginItemSettings({ openAtLogin: enabled });
    return true;
  } catch (error) {
    console.warn("[main] 设置开机自启失败:", error);
    appendMainEventLog({
      kind: "login_item",
      event: "apply_failed",
      enabled,
      message: error instanceof Error ? error.message : String(error)
    });
    return false;
  }
}

/** 设置页读取的能力快照：不支持的能力要能被界面如实说明。 */
function desktopPrefsSnapshot() {
  return {
    prefs: desktopPrefs,
    notificationsSupported: Notification.isSupported(),
    loginItemSupported: desktopPlatformSupported(),
    traySupported: desktopPlatformSupported()
  };
}

/** 设置变更后立即生效：托盘的存在与否跟着 closeToTray，登录项跟着 launchAtLogin。 */
function applyDesktopPreferences() {
  if (closeToTrayEnabled()) ensureTray();
  else destroyTray();
  applyLoginItem(desktopPrefs.launchAtLogin);
}

/**
 * 一轮结束时的系统通知。
 *
 * **不发会话标题 / 正文**：标题在 daemon 的会话文件里，为一条通知读会话正文
 * 不划算，也不该让主进程碰这些内容。通知只说明「完成 / 失败」，点击后用
 * sessionId 回到对应会话（窗口由主进程先显示并聚焦）。
 */
function notifyCompletion(event, sessionId) {
  const verdict = shouldNotifyCompletion({
    enabled: desktopPrefs.notifyOnComplete,
    focused: window !== void 0 && window.isDestroyed() === false && window.isFocused(),
    eventType: event.type,
    outcome: event.outcome,
    quietHours: desktopPrefs.quietHoursEnabled === true
      ? isQuietHours({ quietStart: desktopPrefs.quietStart, quietEnd: desktopPrefs.quietEnd })
      : false
  });
  if (verdict === null) return;
  if (!Notification.isSupported()) {
    if (!notificationUnsupportedWarned) {
      notificationUnsupportedWarned = true;
      console.warn("[main] 当前系统不支持系统通知，任务完成提醒不会送达（设置页会如实说明）");
    }
    return;
  }
  try {
    const notification = new Notification({
      title: "ZeroWork",
      // 正文要与「点击回到对应会话」的承诺一致：告诉用户这条通知可以点。
      // 仍不带会话标题 / 正文（旁路不读会话文件）。
      body: verdict === "completed" ? "任务已完成 · 点击查看" : "任务执行失败 · 点击查看"
    });
    notification.on("click", () => {
      showWindow();
      send(PUSH.notificationClick, { sessionId });
    });
    notification.show();
  } catch (error) {
    console.warn("[main] 发送系统通知失败:", error);
  }
}

/**
 * daemon 推送的旁路：只统计运行数与决定是否通知，**原样转发不变**。
 * 会话正文完全不经过这里 —— 事件里只有 runId / outcome。
 */
function trackSessionEventPush(channel, payload) {
  if (channel !== PUSH.sessionEvent) return;
  const event = payload?.event;
  const sessionId = payload?.sessionId;
  if (event === void 0 || typeof sessionId !== "string") return;
  if (event.type === "run_started") {
    if (addRunning(runningRuns, event.runId)) refreshTrayMenu();
    return;
  }
  if (event.type === "run_finished" || event.type === "run_error") {
    if (removeRunning(runningRuns, event.runId)) refreshTrayMenu();
    notifyCompletion(event, sessionId);
    /* #439 第二十六轮 F4：窗口在后台时完成的任务 → Dock Badge +1（macOS）。
       showWindow（用户回来）时清零。Linux/Windows 无 dock badge，静默跳过。 */
    if (process.platform === "darwin" && (window === void 0 || window.isDestroyed() === false && window.isFocused() === false)) {
      badgeCount += 1;
      try {
        app.dock?.setBadge(String(badgeCount));
      } catch {
      }
    }
  }
}
/*
 * ── 网络代理（spec: proxy-settings）─────────────────────────────────
 * 主进程只负责「读出落盘值 → 应用到 Chromium session → 注入 daemon env」，
 * 校验与写入都在 daemon（settings:set-proxy），避免两处都能写 preferences.json。
 *
 * 三处网络栈：
 *   · 渲染层 / 更新器 → session.setProxy（Chromium）
 *   · daemon 的 fetch（模型、MCP）→ env 注入，daemon 启动时建 undici dispatcher
 *   · daemon 的运行时下载 → 同上下文的全局 dispatcher（见 runtimes.js）
 */
const proxyRuntime = {
  /** 注入 daemon 的代理地址；空串表示直连。 */
  daemonProxyUrl: "",
  /** 正在重启 daemon 时为 true，避免并发重启把进程搞成两个。 */
  restarting: false
};

function readProxyPreference() {
  const override = process.env["ZEROWORK_CONFIG_DIR"];
  const configDir = override !== void 0 && override !== "" ? override : join(homedir(), ".zerowork");
  try {
    const record = JSON.parse(readFileSync(join(configDir, "preferences.json"), "utf8"));
    const proxy = record.proxy;
    if (proxy?.mode === "manual" && typeof proxy.url === "string" && proxy.url !== "") {
      return {
        mode: "manual",
        url: proxy.url,
        username: typeof proxy.username === "string" ? proxy.username : "",
        password: typeof proxy.password === "string" ? proxy.password : ""
      };
    }
    if (proxy?.mode === "system") return { mode: "system" };
  } catch {
    // 文件不存在 / 损坏都是正常态（首启）；落到直连。
  }
  return { mode: "off" };
}

/** 手动模式的地址带上认证（密码只在内存里拼进 URL，不落日志）。 */
function proxyUrlWithAuth(proxy) {
  try {
    const url = new URL(proxy.url);
    if (proxy.username !== "") {
      url.username = encodeURIComponent(proxy.username);
      url.password = encodeURIComponent(proxy.password);
    }
    return url.toString();
  } catch {
    return "";
  }
}

/**
 * 解析「实际生效的代理地址」。
 *
 * system 模式下用 Electron 的 resolveProxy —— 那是 Chromium 自己的解析结果，
 * 比自己读 scutil / 注册表可靠得多。解析不出时退回环境变量（Linux 常见）。
 */
async function resolveProxyUrl(proxy) {
  if (proxy.mode === "manual") return proxyUrlWithAuth(proxy);
  if (proxy.mode !== "system") return "";
  try {
    const verdict = await session.defaultSession.resolveProxy("https://github.com");
    const match = /PROXY\s+(\S+)/iu.exec(String(verdict));
    if (match !== null) return `http://${match[1]}`;
  } catch {
    // 解析失败不阻断启动，继续看环境变量。
  }
  const envProxy =
    process.env["HTTPS_PROXY"] ?? process.env["https_proxy"] ?? process.env["HTTP_PROXY"] ?? process.env["http_proxy"];
  return typeof envProxy === "string" ? envProxy.trim() : "";
}

/** 应用到 Chromium（渲染层与更新器）。 */
async function applyProxyToSession(proxy) {
  if (proxy.mode === "manual") {
    await session.defaultSession.setProxy({
      proxyRules: proxy.url,
      // 本地回环直连（与 daemon 侧的 NO_PROXY 同一口径）。
      proxyBypassRules: "127.0.0.1,localhost,::1"
    });
    return;
  }
  if (proxy.mode === "system") {
    await session.defaultSession.setProxy({ mode: "system" });
    return;
  }
  await session.defaultSession.setProxy({ mode: "direct" });
}

/** 启动时应用一次（whenReady 后、startDaemon 前）。失败只记日志，不阻断启动。 */
async function applyInitialProxy() {
  const proxy = readProxyPreference();
  try {
    await applyProxyToSession(proxy);
    proxyRuntime.daemonProxyUrl = await resolveProxyUrl(proxy);
  } catch (error) {
    console.error("[main] 应用代理设置失败，退回直连:", error);
    proxyRuntime.daemonProxyUrl = "";
  }
}

function daemonEnv() {
  const env = { ...process.env, ZEROWORK_APP_DIR: app.getAppPath(), ZEROWORK_APP_VERSION: app.getVersion() };
  // ── 代理（spec: proxy-settings）──────────────────────────────────
  // daemon 里的 pi 内核通过 undici 的 EnvHttpProxyAgent 读这两个变量
  // （见 daemon/network.js）。直连时显式删掉：父进程环境里残留的代理变量
  // 不该在用户选了「直连」之后仍然生效。
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
    delete env[key];
  }
  if (proxyRuntime.daemonProxyUrl !== "") {
    env["HTTP_PROXY"] = proxyRuntime.daemonProxyUrl;
    env["HTTPS_PROXY"] = proxyRuntime.daemonProxyUrl;
    env["ALL_PROXY"] = proxyRuntime.daemonProxyUrl;
  }
  // 本地回环永远直连：预览服务、测试 mock、daemon 自己的端口都不该被代理出去。
  env["NO_PROXY"] = "127.0.0.1,localhost,::1";
  env["no_proxy"] = "127.0.0.1,localhost,::1";
  if (!app.isPackaged) return env;
  const resourcesDir = join(process.resourcesPath, "resources");
  env.ZEROWORK_RESOURCES_DIR = resourcesDir;
  const uvBinDir = join(resourcesDir, "bin");
  if (existsSync(uvBinDir)) {
    const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "Path";
    env[pathKey] = `${uvBinDir}${delimiter}${env[pathKey] ?? ""}`;
  }
  return env;
}
function startDaemon() {
  const entry = join(import.meta.dirname, "daemon.mjs");
  const child = utilityProcess.fork(entry, [], {
    // pi 会读 stdout/stderr 之外的诊断，转给父进程便于排障。
    stdio: "pipe",
    serviceName: "zerowork-daemon",
    /*
     * daemon 的 cwd 继承本进程的启动目录、不可靠（换种启动方式就变，打包后更甚）。
     * 而应用根是权限边界的入口（workspace 守卫拒「把应用目录设为工作空间」），
     * 值漂了会误伤无关目录或让边界失效 —— 所以用 Electron 的权威值显式传给 daemon
     * （dev = 项目根，打包 = app.asar）。见 core/config-paths.ts 的 getAppDir。
     * 打包态的 resources 定位与随包 uv 见 daemonEnv。
     */
    env: daemonEnv()
  });
  daemon = child;
  child.stdout?.on("data", (chunk) => process.stdout.write(`[daemon] ${chunk}`));
  child.stderr?.on("data", (chunk) => process.stderr.write(`[daemon] ${chunk}`));
  child.on("message", (frame) => {
    switch (frame.kind) {
      case "ready":
        daemonStatus = { kind: "ready" };
        send(PUSH.daemonReady, void 0);
        return;
      case "push":
        // #422：旁路统计运行数 / 决定是否发通知；事件仍原样转发给渲染层。
        trackSessionEventPush(frame.channel, frame.payload);
        // 速令事件属于浮窗（#707）：浮窗是独立 BrowserWindow，不能只发给主窗口。
        if (frame.channel === PUSH.quickEvent) {
          if (quickWindow !== void 0 && !quickWindow.isDestroyed()) {
            quickWindow.webContents.send(frame.channel, frame.payload);
          } else {
            send(frame.channel, frame.payload);
          }
          return;
        }
        send(frame.channel, frame.payload);
        return;
      case "response": {
        const slot = pending.get(frame.id);
        if (slot === void 0) return;
        pending.delete(frame.id);
        if (frame.ok) slot.resolve(frame.value);
        else slot.reject(new Error(frame.error));
        return;
      }
    }
  });
  child.on("exit", (code) => {
    daemon = void 0;
    const reason = `daemon 退出（code ${code}）`;
    daemonStatus = { kind: "down", reason };
    for (const [, slot] of pending) slot.reject(new Error(reason));
    pending.clear();
    // daemon 退出后那些 run 不会再有终态事件：清空运行计数，否则托盘会一直
    // 显示一个早已不存在的「运行中 N 个任务」。
    if (runningRuns.size > 0) {
      runningRuns.clear();
      refreshTrayMenu();
    }
    send(PUSH.daemonDown, { reason });
  });
}
/**
 * 重启 daemon。代理变更后需要重启：pi 内核的 undici dispatcher 在进程启动时
 * 构造，没有热切换 API（见 network-proxy-settings 的 design.md §2）。
 *
 * 必须**等旧进程真的退出**再 fork：两个 daemon 同时活着会写同一份偏好与
 * 会话文件，后果比短暂中断严重得多。
 */
async function restartDaemon() {
  if (proxyRuntime.restarting) return;
  const child = daemon;
  if (child === undefined) {
    startDaemon();
    return;
  }
  proxyRuntime.restarting = true;
  try {
    const exited = new Promise((resolve) => {
      child.once("exit", resolve);
    });
    try {
      child.kill();
    } catch {
      // 已经退出：下面的 exit 等待会立刻返回。
    }
    await exited;
    startDaemon();
  } finally {
    proxyRuntime.restarting = false;
  }
}
function callDaemon(channel, args) {
  const child = daemon;
  if (child === void 0) return Promise.reject(new Error("daemon 未运行"));
  const id = randomUUID();
  const request = { kind: "request", id, channel, args };
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    child.postMessage(request);
  });
}
function installCsp(isDev) {
  const widgetScriptSrc = " 'unsafe-inline' blob: https://cdnjs.cloudflare.com https://esm.sh https://cdn.jsdelivr.net https://unpkg.com";
  const policy = isDev ? "default-src 'self'; script-src 'self'" + widgetScriptSrc + "; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https: http://127.0.0.1:*; connect-src 'self' ws://localhost:* http://localhost:* http://127.0.0.1:*; frame-src http://127.0.0.1:*" : "default-src 'self'; script-src 'self'" + widgetScriptSrc + "; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https: http://127.0.0.1:*; connect-src 'self' http://127.0.0.1:*; frame-src http://127.0.0.1:*";
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: { ...details.responseHeaders, "Content-Security-Policy": [policy] }
    });
  });
}
function isAppUrl(url, devServer) {
  try {
    const target = new URL(url);
    if (devServer !== void 0) return target.origin === new URL(devServer).origin;
    return target.protocol === "file:" && target.pathname.endsWith("/renderer/index.html");
  } catch {
    return false;
  }
}
function createWindow() {
  const devServer = process.env["ELECTRON_RENDERER_URL"];
  window = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: "ZeroWork",
    /*
     * 窗口外壳（§4.32）：不用系统标题栏，改由 titleBarOverlay 提供窗口控件，
     * 菜单条与它共用同一条 30px 带子（见 app-menu.ts）。
     * 关键是 color 全透明（#00000000）—— 那条带子自己不画底色，所以视觉上
     * 没有「顶上那根线」，内容区看起来是嵌在窗口里的一张卡。
     * macOS 走 hiddenInset：原生红绿灯保留，不用自绘。
     */
    ...process.platform === "darwin" ? { titleBarStyle: "hiddenInset" } : {
      /*
       * **必须是 `titleBarStyle: "hidden"`，不能用 `frame: false`。**
       * `titleBarOverlay` 只在设了自定义 titleBarStyle 时才生效
       * （Electron 文档原文：only works whenever a custom titlebarStyle
       * is applied）—— 只写 frame:false 的话窗口控件根本不会被画出来，
       * 用户看到的是一个既没有标题栏也没有按钮的窗口（2026-09-19 实测，
       * 探针截图见 §4.32 修正）。
       */
      titleBarStyle: "hidden",
      titleBarOverlay: {
        height: MENUBAR_HEIGHT,
        color: "#00000000",
        // 窗口控件图标色：随主题取浅色版 --text(-secondary 档 #333333) 或
        // 深色版（与暗色块 --text-secondary 的白 55% 相近的可读灰）。
        // applyInitialTheme 先于 createWindow 执行，此处求值已包含偏好覆写。
        // 运行中切换由 nativeTheme.on("updated") 联动（见 whenReady 块）。
        symbolColor: nativeTheme.shouldUseDarkColors ? "#f2f2f2" : "#333333"
      }
    },
    // 透明 overlay 下露出来的就是它；首帧用主题底色防闪白——
    // 渲染层挂载前正是它露脸，深色用户若给白色会闪一帧。
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#1c1c1e" : "#ffffff",
    webPreferences: {
      preload: join(import.meta.dirname, "../preload/index.mjs"),
      // renderer 跑的是不可信内容（模型产出的 HTML 会在预览面板里渲染），
      // 三道开关都不能松：能力只能经 preload 的白名单桥暴露。
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
      // preload 需要 require 走 IPC；不开 nodeIntegration 已足够
    }
  });
  /*
   * #422：关闭窗口到托盘。
   * 只拦「用户关闭」——`quitStarted` 为真时不拦，否则托盘「退出」与系统退出
   * 会被自己挡住（shouldHideOnClose 的 quitting 参数就是为这条准备的）。
   * 关闭设置后这里恒放行，行为回到平台默认（Windows / Linux 退出，
   * macOS 关窗留进程 —— 原有语义不动）。
   */
  window.on("close", (event) => {
    if (!shouldHideOnClose({ closeToTray: closeToTrayEnabled(), quitting: quitStarted })) return;
    event.preventDefault();
    window?.hide();
    ensureTray();
  });
  window.once("ready-to-show", () => window?.show());
  /*
   * 非 macOS 上主窗口真的关闭（没被 closeToTray 拦下）时，顺带收掉隐藏的
   * 速令浮窗 —— 否则 `window-all-closed` 永远不会触发，应用会留在后台。
   */
  window.on("closed", () => {
    if (process.platform !== "darwin" && !quitStarted) disposeQuickWindow();
  });
  const openExternally = (url) => {
    void shell.openExternal(url);
  };
  window.webContents.setWindowOpenHandler(({ url }) => {
    openExternally(url);
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (details) => {
    if (isAppUrl(details.url, devServer)) return;
    details.preventDefault();
    openExternally(details.url);
  });
  if (devServer !== void 0) void window.loadURL(devServer);
  else void window.loadFile(join(__dirname, "../renderer/index.html"));
}
import { initUpdates, switchUpdateChannel, disposeUpdates } from "./updates.js";
/* #342 第十七轮 F6：崩溃恢复标记。正常退出（before-quit）写 clean:true；
   异常退出（崩溃/强杀/断电）文件保持上一次的内容或缺失。查询即读并翻转
   unclean → 已消费，同一次开机内不重复弹横幅。 */
function lastExitPath() {
  const override = process.env["ZEROWORK_CONFIG_DIR"];
  const configDir = override !== void 0 && override !== "" ? override : join(homedir(), ".zerowork");
  return join(configDir, "last-exit.json");
}
function readUncleanExit() {
  try {
    const parsed = JSON.parse(readFileSync(lastExitPath(), "utf8"));
    return parsed?.clean === false;
  } catch {
    return false;
  }
}
function writeCleanExitMarker() {
  try {
    writeFileSync(lastExitPath(), JSON.stringify({ clean: true, at: Date.now() }), "utf8");
  } catch {
    /* 写不进也不阻塞退出 */
  }
}
function appendMainEventLog(record) {
  const override = process.env["ZEROWORK_CONFIG_DIR"];
  const configDir = override !== void 0 && override !== "" ? override : join(homedir(), ".zerowork");
  const logDir = join(configDir, "logs");
  const day = (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
  try {
    mkdirSync(logDir, { recursive: true });
    appendFileSync(join(logDir, `events-${day}.jsonl`), `${JSON.stringify({ ts: Date.now(), ...record })}
`, "utf8");
  } catch (error) {
    console.error("[main] 事件日志落盘失败:", error);
  }
}
/*
 * ── 主题（外观三档）─────────────────────────────────────────────────
 * 偏好的唯一写入方是 daemon（settings:set-theme handler）；主进程这里只读不写，
 * 避免「两处都能写 preferences.json」的双写竞争。
 * 之所以在主进程再读一次（渲染层 getThemePreference 也能拿到）：渲染层的
 * data-theme 属性要在首帧前定下来才不闪变，而 IPC 是异步的——所以由主进程在
 * createWindow 之前设 nativeTheme.themeSource，渲染层首帧的
 * matchMedia("(prefers-color-scheme: dark)") 求值即已正确（themeSource 会
 * 覆写整个应用的媒体查询取值）。
 */
const THEME_PREFERENCES = ["system", "light", "dark"];
function applyInitialTheme() {
  const override = process.env["ZEROWORK_CONFIG_DIR"];
  const configDir = override !== void 0 && override !== "" ? override : join(homedir(), ".zerowork");
  try {
    const record = JSON.parse(readFileSync(join(configDir, "preferences.json"), "utf8"));
    if (THEME_PREFERENCES.includes(record.theme)) {
      nativeTheme.themeSource = record.theme;
    }
    // theme 缺失或非法：不设 themeSource，保持 Electron 默认（跟随系统）。
    // 渲染层的 localStorage 镜像兜底（缺省 light），两边缺省口径见 daemon handler。
  } catch {
    // 偏好文件不存在 / 损坏都是正常态（首启、手删），daemon 侧同样容错。
  }
}
function setupGlobalShortcut() {
  toggleShortcut = new GlobalToggleShortcutController(
    {
      minimize: () => window?.minimize(),
      restore: () => window?.restore(),
      show: () => window?.show(),
      focus: () => window?.focus(),
      isFocused: () => window?.isFocused() ?? false,
      isVisible: () => window?.isVisible() ?? false,
      isMinimized: () => window?.isMinimized() ?? false
    },
    (status) => {
      globalShortcutStatus = status;
      if (status.kind === "failed") {
        console.warn(`[main] 全局唤起热键 "${status.accelerator}" 注册失败，可能被其他程序占用`);
        appendMainEventLog({ kind: "global_shortcut", event: "register_failed", accelerator: status.accelerator });
      }
    },
    {
      register: (accelerator, callback) => globalShortcut.register(accelerator, callback),
      unregisterAll: () => globalShortcut.unregisterAll()
    }
  );
  toggleShortcut.register();
}
/*
 * ── 速令浮窗（#706）─────────────────────────────────────────────────
 * 窗口壳与全局热键；界面本身由 #708 按 `?mode=quick` 挂载。
 * 与主窗口共用同一渲染入口、preload 与 session（CSP 在 defaultSession 上
 * 统一生效），不加载远程内容。
 */
function ensureQuickWindow() {
  if (quickWindow !== void 0 && !quickWindow.isDestroyed()) return quickWindow;
  const devServer = process.env["ELECTRON_RENDERER_URL"];
  const win = new BrowserWindow({
    width: QUICK_WINDOW_SIZE.width,
    height: QUICK_WINDOW_SIZE.height,
    show: false,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    title: "ZeroWork 速令",
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#070b14" : "#f2f6fb",
    webPreferences: {
      preload: join(import.meta.dirname, "../preload/index.mjs"),
      // 与主窗口同一条安全基线：能力只能经 preload 白名单桥暴露。
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  quickWindow = win;
  win.on("blur", () => {
    if (!win.isDestroyed()) win.hide();
  });
  win.on("closed", () => {
    if (quickWindow === win) quickWindow = void 0;
  });
  const openExternally = (url) => {
    void shell.openExternal(url);
  };
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternally(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (details) => {
    if (isAppUrl(details.url, devServer)) return;
    details.preventDefault();
    openExternally(details.url);
  });
  if (devServer !== void 0) {
    const url = new URL(devServer);
    url.searchParams.set("mode", "quick");
    void win.loadURL(url.toString());
  } else {
    void win.loadFile(join(__dirname, "../renderer/index.html"), { query: { mode: "quick" } });
  }
  return win;
}
function pushQuickClipboard(win, text) {
  const deliver = () => {
    if (win.isDestroyed()) return;
    win.webContents.send(PUSH.quickClipboard, { text });
  };
  // 首次唤起时页面可能还没加载完：等 did-finish-load 再推，避免推送丢失。
  if (win.webContents.isLoading()) win.webContents.once("did-finish-load", deliver);
  else deliver();
}
/** 热键 / IPC 共用的切换入口：可见且聚焦 → 隐藏；否则定位到光标附近并显示。 */
async function toggleQuickWindow() {
  const win = ensureQuickWindow();
  if (decideQuickToggle({ visible: win.isVisible(), focused: win.isFocused() }) === "hide") {
    win.hide();
    return { visible: false };
  }
  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor);
  win.setBounds(computeQuickBounds({ cursor, display, size: QUICK_WINDOW_SIZE }));
  win.show();
  win.focus();
  // 只在唤起这一刻读一次剪贴板；不写日志（内容可能含敏感信息）。
  // Electron 45 的 clipboard.readText() 是 Promise；直接塞进 IPC 会因不可克隆而失败。
  let text;
  try {
    const value = await clipboard.readText();
    text = typeof value === "string" ? value : "";
  } catch {
    text = "";
  }
  pushQuickClipboard(win, text);
  return { visible: true };
}
function setupQuickShortcut() {
  quickShortcutState = evaluateQuickShortcutStatus({
    platform: process.platform,
    accelerator: DEFAULT_QUICK_SHORTCUT,
    register: (accelerator) => globalShortcut.register(accelerator, () => {
      void toggleQuickWindow();
    })
  });
  if (quickShortcutState.kind === "failed") {
    console.warn(`[main] 速令热键 "${quickShortcutState.accelerator}" 注册失败，可能被其他程序占用`);
    appendMainEventLog({
      kind: "global_shortcut",
      event: "quick_register_failed",
      accelerator: quickShortcutState.accelerator
    });
  } else if (quickShortcutState.kind === "unsupported") {
    console.warn(`[main] 速令热键不可用：${quickShortcutState.reason}`);
    appendMainEventLog({
      kind: "global_shortcut",
      event: "quick_register_unsupported",
      accelerator: quickShortcutState.accelerator,
      reason: quickShortcutState.reason
    });
  }
}
function disposeQuickWindow() {
  if (quickShortcutState.kind === "registered") {
    try {
      globalShortcut.unregister(DEFAULT_QUICK_SHORTCUT);
    } catch {
      // 退出路径不因热键注销失败而中断。
    }
  }
  if (quickWindow !== void 0 && !quickWindow.isDestroyed()) {
    quickWindow.destroy();
  }
  quickWindow = void 0;
}
function registerIpc() {
  // 应用版本号：**同步**通道（ipcMain.on + returnValue）——渲染层 preload 用
  // sendSync 在首帧前取值（理由见 preload 里该字段的注释）。它不走 callDaemon
  // 的批量转发（daemon 不知道 Electron 的 app 对象）。
  ipcMain.on(INVOKE.appVersion, (event) => {
    event.returnValue = app.getVersion();
  });
  for (const channel of Object.values(INVOKE)) {
    if (MAIN_HANDLED.includes(channel)) continue;
    ipcMain.handle(channel, (_event, ...args) => callDaemon(channel, args));
  }
  ipcMain.handle(INVOKE.daemonStatus, () => daemonStatus);
  ipcMain.handle(INVOKE.globalShortcutStatus, () => globalShortcutStatus);
  // 速令浮窗（#706）：切换、热键状态与主动读剪贴板都在 main 本地应答。
  ipcMain.handle(INVOKE.quickToggle, () => toggleQuickWindow());
  ipcMain.handle(INVOKE.quickShortcutStatus, () => quickShortcutState);
  ipcMain.handle(INVOKE.quickClipboardRead, async () => {
    // 只读当前剪贴板文本：不写日志、不落盘。Electron 45 起 readText() 是 Promise。
    try {
      const value = await clipboard.readText();
      return { text: typeof value === "string" ? value : "" };
    } catch {
      return { text: "" };
    }
  });
  /* 速令「在对话里继续」（#708）：显示主窗口、经既有 appLaunch 通道预填新任务，
     再把浮窗藏起来。主窗口若刚被重建，等页面加载完再推，避免推送丢失。 */
  ipcMain.handle(INVOKE.quickContinue, (_event, input) => {
    const text = input?.text;
    if (typeof text !== "string" || text.trim() === "") {
      return {
        ok: false,
        reason: "empty-text",
        message: "没有可带入对话的内容。请先生成结果后再试。"
      };
    }
    showWindow();
    const deliver = () => send(PUSH.appLaunch, { kind: "new-task", text });
    if (window !== void 0 && !window.isDestroyed() && window.webContents.isLoading()) {
      window.webContents.once("did-finish-load", deliver);
    } else {
      deliver();
    }
    if (quickWindow !== void 0 && !quickWindow.isDestroyed()) quickWindow.hide();
    return { ok: true };
  });
  /*
   * #422 桌面行为偏好：读写全部在 main（desktop.json 是 main 独占的）。
   * 写入后立即生效（托盘 / 登录项），再把完整状态与能力标志回给渲染层 ——
   * 设置页不自己猜「这项能不能用」。
   */
  ipcMain.handle(INVOKE.desktopPrefsGet, () => desktopPrefsSnapshot());
  ipcMain.handle(INVOKE.desktopPrefsSet, (_event, patch) => {
    desktopPrefs = writeDesktopPreferences(patch ?? {});
    applyDesktopPreferences();
    return desktopPrefsSnapshot();
  });
  /* #342 第十七轮 F6：上次退出是否干净。查询即消费（翻转 clean 标记），
     横幅在本次会话内只弹一次。 */
  ipcMain.handle(INVOKE.lastExit, () => {
    const unclean = readUncleanExit();
    if (unclean) writeCleanExitMarker();
    return { unclean };
  });
  // 主题档位：先落盘（daemon 校验非法值并抛错，themeSource 不会被污染），
  // 成功后才生效。themeSource 是整个应用 prefers-color-scheme 的权威：
  // light/dark 为覆写、system 为跟随 OS；渲染层 system 档靠它求值（design.md §2.3）。
  ipcMain.handle(INVOKE.setThemePreference, async (_event, theme) => {
    await callDaemon(INVOKE.setThemePreference, [theme]);
    nativeTheme.themeSource = theme;
    return null;
  });
  ipcMain.handle(INVOKE.setUpdateChannel, async (_event, channel) => {
    await callDaemon(INVOKE.setUpdateChannel, [channel]);
    // 落盘成功才切：非法值在 daemon 侧抛错，updater 不会被污染
    // （与 themeSource 的「先落盘后生效」同一个纪律）。
    switchUpdateChannel(channel);
    return null;
  });
  // 代理：先落盘（daemon 校验失败直接返回），再应用 Chromium、注入 env、重启 daemon。
  // 顺序是「无效配置不进入运行态」—— 与 setThemePreference / setUpdateChannel 同一纪律。
  ipcMain.handle(INVOKE.setProxy, async (_event, input) => {
    await callDaemon(INVOKE.setProxy, [input]);
    const proxy = readProxyPreference();
    await applyProxyToSession(proxy);
    proxyRuntime.daemonProxyUrl = await resolveProxyUrl(proxy);
    await restartDaemon();
    return { ok: true };
  });
  ipcMain.handle(INVOKE.openArtifact, async (_event, path) => {
    const error = await shell.openPath(path);
    if (error !== "") throw new Error(error);
  });
  ipcMain.handle(INVOKE.menuPopup, (event, id, x, y) => {
    const item = Menu.getApplicationMenu()?.items.find((entry) => entry.id === id);
    if (item?.submenu === void 0 || item.submenu === null) {
      throw new Error(`找不到菜单项：${id}`);
    }
    const sender = BrowserWindow.fromWebContents(event.sender);
    item.submenu.popup({ ...sender === null ? {} : { window: sender }, x, y });
  });
  ipcMain.handle(INVOKE.workspaceReveal, async (_event, cwd) => {
    await callDaemon(INVOKE.workspaceReveal, [cwd]);
    const error = await shell.openPath(cwd);
    if (error !== "") throw new Error(error);
  });
  /* #520 第三十三轮 B F7：工作区磁盘占用（daemon 统计，转发）。 */
  ipcMain.handle(INVOKE.workspaceDiskUsage, async (_event, cwd) => {
    return callDaemon(INVOKE.workspaceDiskUsage, [cwd]);
  });
  /* #662 第四十八轮 F3：备份删除（daemon 校验路径边界，转发）。 */
  ipcMain.handle(INVOKE.deleteBackup, async (_event, name) => {
    return callDaemon(INVOKE.deleteBackup, [name]);
  });
  /* #623 第四十三轮：交付物删除 / 重命名（daemon 校验路径边界，转发）。 */
  ipcMain.handle(INVOKE.artifactDelete, async (_event, path2) => {
    return callDaemon(INVOKE.artifactDelete, [path2]);
  });
  ipcMain.handle(INVOKE.artifactRename, async (_event, path2, newName) => {
    return callDaemon(INVOKE.artifactRename, [path2, newName]);
  });
  ipcMain.handle(INVOKE.saveArtifactAs, async (_event, request) => {
    if (window === void 0) return void 0;
    const { canceled, filePath } = await dialog.showSaveDialog(window, {
      defaultPath: request.suggestedName
    });
    return canceled ? void 0 : filePath;
  });
  ipcMain.handle(INVOKE.pickWorkspaceDirectory, async () => {
    if (window === void 0) return void 0;
    const { canceled, filePaths } = await dialog.showOpenDialog(window, {
      title: "选择工作空间目录",
      properties: ["openDirectory", "createDirectory"]
    });
    return canceled ? void 0 : filePaths[0];
  });
  ipcMain.handle(INVOKE.pickSkillDirectory, async () => {
    if (window === void 0) return void 0;
    const { canceled, filePaths } = await dialog.showOpenDialog(window, {
      title: "选择技能文件夹（需包含 SKILL.md）",
      properties: ["openDirectory"]
    });
    return canceled || filePaths.length === 0 ? void 0 : filePaths[0];
  });
  /*
   * 能力包导入：只让选 `.zwpack` 文件；但系统文件框的过滤是**建议**，用户仍可
   * 切到「所有文件」。真正的安全校验不在这里 —— 目录来源同样合法（开发与分享时
   * 直接给文件夹更常见），路径与内容全部由 daemon 的 packs.js 校验。
   */
  ipcMain.handle(INVOKE.pickPackFile, async () => {
    if (window === void 0) return void 0;
    const { canceled, filePaths } = await dialog.showOpenDialog(window, {
      title: "选择能力包文件（.zwpack）",
      properties: ["openFile"],
      filters: [
        { name: "能力包", extensions: ["zwpack"] },
        { name: "所有文件", extensions: ["*"] }
      ]
    });
    return canceled || filePaths.length === 0 ? void 0 : filePaths[0];
  });
  /*
   * 导出目标：默认名由渲染层给出（`<id>-<version>.zwpack`）。这里只取 basename，
   * 不信任传进来的路径形状 —— 它可能被拼进 defaultPath 造成奇怪的默认目录。
   */
  ipcMain.handle(INVOKE.pickPackSave, async (_event, suggestedName) => {
    if (window === void 0) return void 0;
    const raw = typeof suggestedName === "string" ? basename(suggestedName) : "";
    const name = raw.endsWith(".zwpack") ? raw : `${raw === "" ? "expert" : raw}.zwpack`;
    const { canceled, filePath } = await dialog.showSaveDialog(window, {
      title: "导出能力包",
      defaultPath: name,
      filters: [{ name: "能力包", extensions: ["zwpack"] }]
    });
    return canceled ? void 0 : filePath;
  });
  ipcMain.handle(INVOKE.importProfile, async () => {
    if (window === void 0) return void 0;
    const { canceled, filePaths } = await dialog.showOpenDialog(window, {
      title: "选择画像文件（Markdown）",
      properties: ["openFile"],
      filters: [{ name: "Markdown", extensions: ["md"] }]
    });
    if (canceled || filePaths.length === 0) return void 0;
    const path = filePaths[0];
    if (path === void 0) return void 0;
    const content = await readFile(path, "utf8");
    return { content };
  });
  ipcMain.handle(INVOKE.pickInputFiles, async () => {
    if (window === void 0) return void 0;
    const imageExts = ["png", "jpg", "jpeg", "gif", "webp"];
    const docExts = [PDF_EXTENSION, ...OFFICE_EXTENSIONS].map((ext) => ext.slice(1));
    const { canceled, filePaths } = await dialog.showOpenDialog(window, {
      title: "选择图片或文档",
      properties: ["openFile", "multiSelections"],
      filters: [
        { name: "所有支持的文件", extensions: [...imageExts, ...docExts] },
        { name: "图片", extensions: imageExts },
        { name: "文档", extensions: docExts }
      ]
    });
    if (canceled || filePaths.length === 0) return void 0;
    const images = [];
    const documents = [];
    for (const path of filePaths) {
      const kind = docKindOf(path);
      if (kind === "pdf" || kind === "office") {
        documents.push({ path, name: basename(path) });
      } else {
        images.push(await readImageFile(path));
      }
    }
    return { images, documents };
  });
}
function imageMimeTypeOf(path) {
  switch (extname(path).toLowerCase()) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    default:
      throw new Error(`不支持的图片格式：${path}`);
  }
}
async function readImageFile(path) {
  const { size } = await stat(path);
  if (size > MAX_IMAGE_BYTES) {
    throw new Error(`「${basename(path)}」超过 5MB 上限`);
  }
  const data = await readFile(path);
  return { type: "image", data: data.toString("base64"), mimeType: imageMimeTypeOf(path) };
}
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    if (window === void 0) return;
    // #422：窗口可能正藏在托盘里，showWindow 同时覆盖「最小化 / 隐藏 / 已销毁」。
    showWindow();
    /* round15 F5：`--new "提问"` 直开新任务。解析第二个实例的 argv，把提问转发渲染层。 */
    const marker = argv.indexOf("--new");
    if (marker !== -1 && typeof argv[marker + 1] === "string" && argv[marker + 1] !== "") {
      send(INVOKE.appLaunch, { kind: "new-task", text: argv[marker + 1] });
    }
  });
  void app.whenReady().then(async () => {
    // 与安装器对齐 Windows 的 Application User Model ID（见上方 APP_ID 的注释）。
    // 非 Windows 平台上这是 no-op —— Electron 的文档里标了 `@platform win32`。
    app.setAppUserModelId(APP_ID);
    installCsp(process.env["ELECTRON_RENDERER_URL"] !== void 0);
    // 建窗口前定主题：渲染层首帧的媒体查询取值由此决定（见 applyInitialTheme 注释）。
    applyInitialTheme();
    // #422：桌面行为偏好也必须在建窗口前读好 —— close 处理器一挂上就要用
    // closeToTray；读失败按默认值，不阻塞启动。
    desktopPrefs = readDesktopPreferences();
    // 代理先于 daemon 启动应用：daemonEnv() 会把解析结果注入内核，
    // 晚了就只能等下一次重启才生效。
    await applyInitialProxy();
    registerIpc();
    startDaemon();
    app.setAboutPanelOptions({
      applicationName: "ZeroWork",
      applicationVersion: app.getVersion()
    });
    // 关于面板的 website 字段：macOS 的系统面板会把它渲染成可点链接；
    // Windows 走自定义对话框时由菜单项顶替（见 appMenuTemplate）。
    app.setAboutPanelOptions({
      applicationName: "ZeroWork",
      applicationVersion: app.getVersion(),
      website: REPO_URL,
      copyright: "本地优先的办公 AI Agent"
    });
    Menu.setApplicationMenu(
      Menu.buildFromTemplate(appMenuTemplate(process.platform === "darwin", () => app.showAboutPanel()))
    );
    createWindow();
    /*
     * #422：窗口建好后应用托盘与登录项。
     * 托盘先建还是窗口先建都可以，但「显示 ZeroWork」在窗口存在时才有意义，
     * 所以放在 createWindow 之后；开机自启每次启动都按落盘值对齐一次。
     */
    if (closeToTrayEnabled()) ensureTray();
    applyLoginItem(desktopPrefs.launchAtLogin);
    // 更新器：窗口就绪后初始化（事件转发需要 webContents；dev 环境内部自守卫）。
    initUpdates(window);
    // 窗口控件符号色随主题（overlay 底全透明不变，见 createWindow 注释）。
    // macOS hiddenInset 的红绿灯是系统控件、自动适配深浅，不在此列。
    // shouldUseDarkColors 已综合 themeSource 覆写与 OS 偏好，是唯一判据。
    nativeTheme.on("updated", () => {
      if (process.platform === "darwin" || window === void 0 || window.isDestroyed()) return;
      try {
        window.setTitleBarOverlay({
          height: MENUBAR_HEIGHT,
          color: "#00000000",
          symbolColor: nativeTheme.shouldUseDarkColors ? "#f2f2f2" : "#333333"
        });
      } catch {
        // 窗口正在销毁等瞬态，下一次 updated 会再对齐，不值得报错。
      }
    });
    setupGlobalShortcut();
    setupQuickShortcut();
    app.on("activate", () => {
      // 隐藏的速令浮窗也算在 getAllWindows() 里，不能再用「窗口数为 0」判断。
      if (window === void 0 || window.isDestroyed()) createWindow();
    });
  });
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
  /*
   * 退出先请 daemon 收尾（每个会话的 SessionEnd hooks，daemon 内部 2s 预算），
   * 最多再等 2.5s 兜底，然后无条件 kill 并真正退出。
   *
   * 为什么必须 `preventDefault` 再自己 `app.quit()`：`before-quit` 是同步事件，
   * 原来直接 `daemon.kill()` 意味着 daemon **一毫秒收尾机会都没有** ——
   * 用户配的收尾脚本永远不跑。改成「先拦一下、等收尾、再放行」，
   * 而 `quitStarted` 保证收尾只启动一次。
   *
   * 三条硬性质：
   *   · daemon 没起来 / 已经退出 → callDaemon 立刻 reject → 立即继续，不阻塞；
   *   · daemon 卡住不回应 → 2.5s 计时器到点照样 kill 并退出；
   *   · 收尾请求失败一律吞掉 —— 退出路径不能因为 daemon 出错而失败。
   *
   * 第二次进入要**继续拦**（而不是放行）：那一瞬间收尾还没跑完，
   * 放行等于绕过等待、且 `writeCleanExitMarker` 来不及执行 ——
   * 下次启动会误报「上次未正常关闭」。重复按退出最多再等 2.5s 的兜底。
   */
  app.on("before-quit", (event) => {
    if (quitFinished) return;
    if (quitStarted) {
      event.preventDefault();
      return;
    }
    quitStarted = true;
    event.preventDefault();
    disposeUpdates();
    const finish = () => {
      if (quitFinished) return;
      quitFinished = true;
      daemon?.kill();
      /* #342 第十七轮 F6：正常退出路径写 clean 标记。崩溃/强杀不会走到这里，
         下次启动读到 clean!==true 即判定「上次未正常关闭」。 */
      writeCleanExitMarker();
      app.quit();
    };
    // 兜底优先于「等 daemon 回包」：daemon 卡死也必须退出。
    const timer = setTimeout(finish, 2500);
    callDaemon(INVOKE.daemonShutdown, [])
      .catch(() => {})
      .finally(() => {
        clearTimeout(timer);
        finish();
      });
  });
  app.on("will-quit", () => {
    disposeQuickWindow();
    toggleShortcut?.dispose();
    // 托盘是常驻资源：进程退出前显式销毁，避免 Windows 上留下「幽灵图标」。
    destroyTray();
  });
}
