/**
 * 速令（#707）：当前模型做一次性回答 + 存入速记。
 *
 * ## 分两半
 *
 * **① 纯逻辑与保存**：动作校验、提示词构造、速记文件名派生、Markdown 正文渲染、
 * 写盘与审计。它不 import 任何宿主 / Electron 模块，可被 vitest 直接 import。
 *
 * **② 编排**（`createQuickRunner`）：每轮一个**无工具**临时 `SessionHost`
 * （`toolsOverride: []`、`extensions: []`、`inMemorySession: true`），
 * 流式增量经调用方的 `pushEvent` 走专用 `PUSH.quickEvent` 通道，
 * 不写会话文件、不进侧栏、不计入统计与台账；结束后 `dispose`。
 * 骨架与 `compare.js` 的 `createCompareRunner` 同款（临时宿主 + 暂存
 * `assistant_done` + 超时先于 aborted 判 + finally dispose），但只有一路答案。
 *
 * ## 一条绝不能破的边界：事件不走 `emitSessionEvent`
 *
 * 速令调用与用户会话无关，一旦接进 `PUSH.sessionEvent`，就会污染用量单槽、
 * 触发 `evictIdleHosts` 等全局副作用（完整理由见 `src/shared/ipc.js` 的
 * `PUSH.compareEvent` 上方）。所以这里只经 `deps.pushEvent` 发专用事件：
 * `{ runId, type: "delta"|"done"|"error"|"cancelled", text?, message? }`。
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { clipAuditDetail, writeAuditRecord } from "./audit.js";
import { SessionHost } from "./session-host.js";

/**
 * 速令动作的闭集（界面与 daemon 共用这一份判据）。
 *
 * `playbook` 是内部动作：界面不把它列进可见的四个动作 chips，只在速令浮窗
 * 选中工作区剧本时使用（`instruction` 传剧本组装后的提示词）。
 */
const QUICK_ACTIONS = Object.freeze(["summarize", "translate", "rewrite", "custom", "playbook"]);

/** 输入原文上限（字符）。 */
const QUICK_INPUT_MAX_CHARS = 20000;
/** 输出展示上限（字符）。超过时截断并附一句说明，不静默丢内容。 */
const QUICK_OUTPUT_MAX_CHARS = 20000;

/** 单次速令的默认运行上限。 */
const QUICK_TIMEOUT_MS = 60 * 1000;

/** 同时进行的速令上限（每个 run 各有一个独立宿主）。 */
const QUICK_MAX_ACTIVE_RUNS = 8;

/** 速记目录名与文件名里首行标题的最大字数。 */
const QUICK_NOTE_DIR = "速记";
const QUICK_NOTE_TITLE_MAX = 24;

/** 可预期的失败原因（闭集，跨 IPC 用返回值表达）。 */
const QUICK_REASONS = Object.freeze({
  INVALID_ACTION: "invalid-action",
  EMPTY_TEXT: "empty-text",
  TOO_LONG: "too-long",
  MISSING_INSTRUCTION: "missing-instruction",
  EMPTY_RESULT: "empty-result",
  INVALID_CWD: "invalid-cwd",
  NO_MODEL: "no-model",
  MODEL_UNAVAILABLE: "model-unavailable",
  CATALOG_ERROR: "catalog-error",
  TOO_MANY: "too-many",
  WRITE_FAILED: "write-failed"
});

const QUICK_ACTION_LABELS = Object.freeze({
  summarize: "总结",
  translate: "翻译",
  rewrite: "改写",
  custom: "自定义",
  playbook: "剧本"
});

/** 动作的中文标签（未知动作原样返回，避免把诊断信息吞掉）。 */
function quickActionLabel(action) {
  if (typeof action === "string" && QUICK_ACTION_LABELS[action] !== undefined) {
    return QUICK_ACTION_LABELS[action];
  }
  return typeof action === "string" && action.trim() !== "" ? action.trim() : "速记";
}

const QUICK_PROMPT_TEMPLATES = {
  summarize: (text) =>
    `请用简洁的中文总结下面的内容，保留关键事实、数字与结论，不要编造原文没有的信息。只输出总结结果。\n\n原文：\n${text}`,
  translate: (text) =>
    `请翻译下面的内容：中文译成英文，其他语言译成中文。保持原文的语气与格式，只输出译文。\n\n原文：\n${text}`,
  rewrite: (text) =>
    `请把下面的内容改写得更清晰、更简洁，保持原意与关键信息不变。只输出改写后的文本。\n\n原文：\n${text}`,
  custom: (text, instruction) =>
    `请按照下面的指令处理原文，只输出处理结果。\n\n指令：\n${instruction}\n\n原文：\n${text}`,
  playbook: (text, instruction) => `${instruction}\n\n待处理文本：\n${text}`
};

/**
 * 构造速令提示词（纯函数）。
 *
 * 可预期的失败（空文本 / 超长 / custom 缺指令 / 未知动作）一律用返回值表达
 * `{ ok:false, reason, message }`，message 带原因与下一步，不 throw。
 *
 * @param {{ action?: unknown, text?: unknown, instruction?: unknown }} input
 * @returns {{ ok: true, prompt: string } | { ok: false, reason: string, message: string }}
 */
function buildQuickPrompt(input = {}) {
  const action = input?.action;
  const text = typeof input?.text === "string" ? input.text : "";
  const instruction = typeof input?.instruction === "string" ? input.instruction : "";

  if (!QUICK_ACTIONS.includes(action)) {
    return {
      ok: false,
      reason: QUICK_REASONS.INVALID_ACTION,
      message: `不认识的速令动作「${String(action)}」。可选动作：总结、翻译、改写或自定义。`
    };
  }
  const trimmed = text.trim();
  if (trimmed === "") {
    return {
      ok: false,
      reason: QUICK_REASONS.EMPTY_TEXT,
      message: "请先输入要处理的内容，再发送速令。"
    };
  }
  if (trimmed.length > QUICK_INPUT_MAX_CHARS) {
    return {
      ok: false,
      reason: QUICK_REASONS.TOO_LONG,
      message: `内容过长（当前 ${trimmed.length} 字，上限 ${QUICK_INPUT_MAX_CHARS} 字）。请删减后重试。`
    };
  }
  let instructionText = "";
  if (action === "custom" || action === "playbook") {
    instructionText = instruction.trim();
    if (instructionText === "") {
      return {
        ok: false,
        reason: QUICK_REASONS.MISSING_INSTRUCTION,
        message:
          action === "playbook"
            ? "剧本速令缺少剧本提示词。请选择剧本后重试。"
            : "自定义速令需要填写指令。请写下要模型做什么，再发送。"
      };
    }
  }
  return { ok: true, prompt: QUICK_PROMPT_TEMPLATES[action](trimmed, instructionText) };
}

function pad2(value) {
  return value < 10 ? `0${value}` : `${value}`;
}

/** 把 `now` / `at` 规整成合法 Date（缺省或非法时取当前时刻）。 */
function normalizeNow(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  if (typeof value === "number" && Number.isFinite(value)) {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date;
  }
  return new Date();
}

/** 文件名用的时间戳：`YYYY-MM-DD HHmm`（本地时间）。 */
function formatQuickStamp(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}${pad2(date.getMinutes())}`;
}

/** Markdown 正文用的时间：`YYYY-MM-DD HH:mm`（本地时间）。 */
function formatQuickTime(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/**
 * 从原文取一个安全的标题段：首个非空行 → 非法文件名字符替换 → 空白折叠 →
 * 截到 24 字 → 去掉末尾的空白与点（Windows 文件名不允许以点/空格结尾）。
 * 清洗后为空时回落到「未命名」。
 */
function quickTitleFromText(text) {
  const raw = typeof text === "string" ? text : "";
  let first = "";
  for (const line of raw.split(/\r?\n/)) {
    if (line.trim() !== "") {
      first = line;
      break;
    }
  }
  const cleaned = first
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "");
  const clipped = Array.from(cleaned)
    .slice(0, QUICK_NOTE_TITLE_MAX)
    .join("")
    .trim()
    .replace(/[. ]+$/g, "");
  return clipped === "" ? "未命名" : clipped;
}

/**
 * 派生速记文件名（不含扩展名）：`YYYY-MM-DD HHmm <动作标签>-<首行清洗>`。
 *
 * @param {{ action?: unknown, text?: unknown, now?: Date | number }} input
 * @returns {string}
 */
function deriveQuickNoteName(input = {}) {
  const date = normalizeNow(input?.now);
  const label = quickActionLabel(input?.action);
  const title = quickTitleFromText(input?.text);
  return `${formatQuickStamp(date)} ${label}-${title}`;
}

/**
 * 渲染速记 Markdown 正文：动作、时间、模型（有则写）、原文、结果。
 *
 * @param {{ action?: unknown, text?: unknown, result?: unknown, at?: Date | number, modelKey?: unknown }} input
 * @returns {string}
 */
function renderQuickNote(input = {}) {
  const label = quickActionLabel(input?.action);
  const date = normalizeNow(input?.at);
  const text = typeof input?.text === "string" ? input.text : "";
  const result = typeof input?.result === "string" ? input.result : "";
  const modelKey = typeof input?.modelKey === "string" ? input.modelKey.trim() : "";
  const modelLine = modelKey === "" ? "" : `\n- 模型：${modelKey}`;
  return [
    `# 速记 · ${label}`,
    "",
    `- 动作：${label}`,
    `- 时间：${formatQuickTime(date)}${modelLine}`,
    "",
    "## 原文",
    "",
    text,
    "",
    "## 结果",
    "",
    result,
    ""
  ].join("\n");
}

function auditQuick(options, outcome, detail) {
  const record = { category: "file", outcome, detail: clipAuditDetail(detail) };
  if (typeof options?.onAudit === "function") {
    options.onAudit(record);
    return;
  }
  writeAuditRecord(record, options?.auditDir);
}

/**
 * 把一次速令的结果存入 `<cwd>/速记/`。
 *
 * - 文件名 `deriveQuickNoteName` + `.md`，重名追加 `（2）`、`（3）`…，不覆盖旧件；
 * - 先写同目录临时文件再 rename，失败时删掉临时文件、不留下半成品；
 * - 审计只记文件名 / 动作 / 字数，**不记正文**；
 * - 可预期的失败（缺 cwd / 空文本 / 空结果 / 写盘失败）用 `{ ok:false, reason, message }`
 *   表达，不 throw。
 *
 * @param {{ cwd?: unknown, action?: unknown, text?: unknown, result?: unknown, modelKey?: unknown }} input
 * @param {{ now?: Date | number, onAudit?: Function, auditDir?: string, renameSync?: Function }} [options]
 * @returns {{ ok: true, path: string, bytes: number } | { ok: false, reason: string, message: string }}
 */
function saveQuickNote(input = {}, options = {}) {
  const cwd = input?.cwd;
  const action = input?.action;
  const text = input?.text;
  const result = input?.result;
  const modelKey = input?.modelKey;

  if (typeof cwd !== "string" || cwd.trim() === "") {
    return {
      ok: false,
      reason: QUICK_REASONS.INVALID_CWD,
      message: "缺少工作目录，无法保存速记。请先选择一个工作空间后再试。"
    };
  }
  if (!QUICK_ACTIONS.includes(action)) {
    return {
      ok: false,
      reason: QUICK_REASONS.INVALID_ACTION,
      message: `不认识的速令动作「${String(action)}」，无法保存速记。请重新生成后再试。`
    };
  }
  if (typeof text !== "string" || text.trim() === "") {
    return {
      ok: false,
      reason: QUICK_REASONS.EMPTY_TEXT,
      message: "原文为空，没有可保存的内容。请先输入原文后再试。"
    };
  }
  if (typeof result !== "string" || result.trim() === "") {
    return {
      ok: false,
      reason: QUICK_REASONS.EMPTY_RESULT,
      message: "结果为空，没有可保存的内容。请先生成结果后再试。"
    };
  }

  const at = normalizeNow(options.now);
  const label = quickActionLabel(action);
  const dir = join(resolve(cwd), QUICK_NOTE_DIR);
  const base = deriveQuickNoteName({ action, text, now: at });
  let fileName = `${base}.md`;
  let target = join(dir, fileName);
  let index = 2;
  try {
    mkdirSync(dir, { recursive: true });
    while (existsSync(target)) {
      fileName = `${base}（${index}）.md`;
      target = join(dir, fileName);
      index += 1;
    }
    const content = renderQuickNote({ action, text, result, at, modelKey });
    const tempPath = join(dir, `.${base}.${randomBytes(6).toString("hex")}.tmp`);
    const rename = typeof options.renameSync === "function" ? options.renameSync : renameSync;
    try {
      writeFileSync(tempPath, content, "utf8");
      rename(tempPath, target);
    } catch (error) {
      rmSync(tempPath, { force: true });
      throw error;
    }
    const bytes = Buffer.byteLength(content, "utf8");
    auditQuick(
      options,
      "allowed",
      `生成速记（${label}）：${fileName}，原文 ${text.length} 字 / 结果 ${result.length} 字`
    );
    return { ok: true, path: target, bytes };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    auditQuick(options, "failed", `生成速记失败（${label}）：${fileName}，${detail}`);
    return {
      ok: false,
      reason: QUICK_REASONS.WRITE_FAILED,
      message: `保存速记失败：${detail}。没有留下半成品文件；请检查工作目录是否可写后重试。`
    };
  }
}

function errorText(error) {
  if (typeof error === "string" && error.trim() !== "") return error.trim();
  if (error instanceof Error && error.message !== "") return error.message;
  return "未知错误";
}

/** 超时文案的时长格式（默认 60 秒；测试会用毫秒级上限）。 */
function formatQuickTimeout(timeoutMs) {
  if (timeoutMs >= 60000) return `${Math.round(timeoutMs / 60000)} 分钟`;
  if (timeoutMs >= 1000) return `${Math.round(timeoutMs / 1000)} 秒`;
  return `${Math.max(1, Math.round(timeoutMs))} 毫秒`;
}

/** 输出展示上限：超长时截断并附一句说明（总长不超过上限）。 */
function clipQuickOutput(text) {
  const raw = typeof text === "string" ? text : "";
  if (raw.length <= QUICK_OUTPUT_MAX_CHARS) return raw;
  const notice = `\n\n…（输出超过 ${QUICK_OUTPUT_MAX_CHARS} 字，已截断）`;
  const keep = Math.max(0, QUICK_OUTPUT_MAX_CHARS - notice.length);
  return `${raw.slice(0, keep)}${notice}`;
}

/**
 * 速令编排。
 *
 * ```js
 * const runner = createQuickRunner(deps);
 * const started = await runner.start({ text, action, instruction });
 * runner.cancel(started.runId);
 * ```
 *
 * `start` 是 async 的：模型可用性要经 `getCatalog()` 现读（与 compare 同口径），
 * 可预期的失败全部用返回值表达。受理成功后返回 `{ ok:true, runId, done }`，
 * 流式与终态经 `deps.pushEvent` 逐条推出；IPC handler 只把 `runId` 回给渲染层。
 *
 * @param {object} deps
 * @param {() => (string | undefined)} deps.getModelKey 当前模型 key
 * @param {() => Promise<{ isUsable: (key: string) => boolean }>} deps.getCatalog 现读模型目录
 * @param {() => string} deps.getCwd 宿主的 cwd（由调用方给）
 * @param {() => (string | undefined)} [deps.getThinkingLevel] 全局默认推理档
 * @param {Function} [deps.createHost] 宿主工厂；缺省 `SessionHost.create`
 * @param {object} deps.resources `SessionHost.create` 要的场景 / 模式描述
 * @param {(cwd: string) => boolean} deps.isTempCwd 任务区判定
 * @param {(event: object) => void} deps.pushEvent 事件出口（`{ runId, type, ... }`）
 * @param {(message: string) => void} [deps.reportError] 观测上报
 * @param {number | (() => number)} [deps.timeoutMs] 单次超时（缺省 60s）
 * @param {() => number} [deps.getTimeoutMs] 同 compare 的函数式超时注入
 */
function createQuickRunner(deps) {
  const createHost = deps.createHost ?? SessionHost.create;
  /** runId → 活动记录。允许多个 run 同时进行（各自独立）。 */
  const runs = new Map();
  let sequence = 0;

  function push(record, event) {
    try {
      deps.pushEvent?.({ runId: record.runId, ...event });
    } catch (error) {
      deps.reportError?.(`速令事件推送失败（${event.type}）：${errorText(error)}`);
    }
  }

  /** 发终态。**每个 run 恰好一条**：重复调用是 no-op。 */
  function settle(record, event) {
    if (record.settled) return;
    record.settled = true;
    push(record, event);
  }

  function resolveTimeoutMs() {
    const fromGetter = typeof deps.getTimeoutMs === "function" ? deps.getTimeoutMs() : undefined;
    const raw = fromGetter ?? deps.timeoutMs ?? QUICK_TIMEOUT_MS;
    const value = typeof raw === "function" ? raw() : raw;
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : QUICK_TIMEOUT_MS;
  }

  async function execute(record, catalog) {
    let host;
    let hostError;
    let lastDone;
    let aborted = false;
    let timedOut = false;
    let streamedText = "";
    let emittedChars = 0;

    /**
     * 取消接线：定义在最外层是为了 finally 里一定摘得掉（宿主 dispose 后再
     * abort 会抛，`void` 出去的 rejection 会走 daemon 的 unhandledRejection）。
     */
    const abortHost = () => {
      const target = host;
      if (target === undefined) return;
      void target.abort().catch((error) => {
        deps.reportError?.(`速令取消失败：${errorText(error)}`);
      });
    };
    record.abort = abortHost;

    try {
      if (record.cancelled) {
        settle(record, { type: "cancelled" });
        return { runId: record.runId, outcome: "cancelled" };
      }
      const cwd = deps.getCwd();
      if (typeof cwd !== "string" || cwd.trim() === "") {
        settle(record, {
          type: "error",
          message: "还没有可用的工作目录，无法开始速令。请先选择一个工作空间后重试。"
        });
        return { runId: record.runId, outcome: "error" };
      }
      mkdirSync(cwd, { recursive: true });

      const emitHost = (event) => {
        if (event.type === "run_error" && hostError === undefined) hostError = event.message;
        if (event.type === "run_finished" && event.outcome === "cancelled") aborted = true;
        if (event.type === "assistant_done") {
          // 暂存而不是立刻转发：错误助手消息同样走 message_end，失败在下一拍
          // 的 run_error 才揭晓；立刻转发会让失败被记成 done（理由同 compare.js）。
          lastDone = event.message;
          return;
        }
        if (event.type === "assistant_text_delta") {
          const delta = typeof event.delta === "string" ? event.delta : "";
          if (delta === "") return;
          streamedText += delta;
          if (emittedChars >= QUICK_OUTPUT_MAX_CHARS) return;
          const remaining = QUICK_OUTPUT_MAX_CHARS - emittedChars;
          const part = delta.slice(0, remaining);
          if (part === "") return;
          emittedChars += part.length;
          push(record, { type: "delta", text: part });
        }
      };

      host = await createHost({
        catalog,
        modelKey: record.modelKey,
        cwd,
        isTempTask: deps.isTempCwd(cwd),
        // 两轴只是占位：本装配不装扩展，模型拿到的是 pi 的缺省系统提示词。
        sceneId: "work",
        interactionId: "craft",
        emit: emitHost,
        resources: deps.resources,
        thinkingLevel: deps.getThinkingLevel?.(),
        // 不跑工具：装配层一个工具都不给。
        toolsOverride: [],
        extensions: [],
        // 一次性调用不写会话文件（PRD 验收：不写会话文件 / 不进侧栏 / 不计入统计）。
        inMemorySession: true
      });
      // 仍打标记：即使将来某条路径落盘了，也确保它被列表与统计过滤。
      host.markCompareRun(record.modelKey);

      // 建宿主窗口里就被取消了：连 prompt 都不要再发。
      if (record.cancelled) {
        settle(record, { type: "cancelled" });
        return { runId: record.runId, outcome: "cancelled" };
      }

      const timeoutMs = resolveTimeoutMs();
      const timeout = setTimeout(() => {
        timedOut = true;
        abortHost();
      }, timeoutMs);
      timeout.unref?.();
      try {
        await host.prompt(record.prompt);
      } finally {
        clearTimeout(timeout);
      }

      /*
       * 终态判断顺序（同 compare.js，别按「读起来顺」排）：
       *   ① 用户取消压过一切；② 超时必须在 aborted 之前判（超时也是我们主动
       *   abort，宿主那侧同样报 cancelled）；③ 宿主报 cancelled；④ 上游错误；
       *   ⑤ 没有产出；⑥ done。
       */
      if (record.cancelled) {
        settle(record, { type: "cancelled" });
        return { runId: record.runId, outcome: "cancelled" };
      }
      if (timedOut) {
        settle(record, {
          type: "error",
          message: `速令运行超时（${formatQuickTimeout(timeoutMs)}上限），已中断。可以缩短内容或稍后重试。`
        });
        return { runId: record.runId, outcome: "error" };
      }
      if (aborted) {
        settle(record, { type: "cancelled" });
        return { runId: record.runId, outcome: "cancelled" };
      }
      if (hostError !== undefined) {
        const message = errorText(hostError);
        settle(record, { type: "error", message });
        return { runId: record.runId, outcome: "error", error: message };
      }
      if (lastDone === undefined) {
        settle(record, {
          type: "error",
          message: "速令没有产出任何回答（模型没有返回助手消息）。可以重试一次。"
        });
        return { runId: record.runId, outcome: "error" };
      }
      const rawText =
        typeof lastDone.text === "string" && lastDone.text !== "" ? lastDone.text : streamedText;
      const text = clipQuickOutput(rawText);
      settle(record, { type: "done", text });
      return { runId: record.runId, outcome: "done", text };
    } catch (error) {
      const message = errorText(error);
      settle(record, { type: "error", message });
      return { runId: record.runId, outcome: "error", error: message };
    } finally {
      record.abort = undefined;
      if (host !== undefined) host.dispose();
    }
  }

  /**
   * 受理一次速令（async：模型可用性经 `getCatalog()` 现读）。
   *
   * @param {{ text?: unknown, action?: unknown, instruction?: unknown }} input
   * @returns {Promise<{ ok: true, runId: string, done: Promise<object> } | { ok: false, reason: string, message: string }>}
   */
  async function start(input = {}) {
    const built = buildQuickPrompt(input);
    if (!built.ok) return built;
    if (runs.size >= QUICK_MAX_ACTIVE_RUNS) {
      return {
        ok: false,
        reason: QUICK_REASONS.TOO_MANY,
        message: `同时进行的速令太多（上限 ${QUICK_MAX_ACTIVE_RUNS} 个）。请等前面的完成或取消后再试。`
      };
    }
    let modelKey;
    try {
      modelKey = deps.getModelKey?.();
    } catch (error) {
      modelKey = undefined;
      deps.reportError?.(`读取当前模型失败：${errorText(error)}`);
    }
    if (typeof modelKey !== "string" || modelKey.trim() === "") {
      return {
        ok: false,
        reason: QUICK_REASONS.NO_MODEL,
        message: "还没有选择模型，无法发送速令。请先到设置里选择一个可用模型后再试。"
      };
    }
    let catalog;
    try {
      catalog = await deps.getCatalog();
    } catch (error) {
      return {
        ok: false,
        reason: QUICK_REASONS.CATALOG_ERROR,
        message: `读取模型目录失败：${errorText(error)}。请到设置里检查模型配置后重试。`
      };
    }
    if (typeof catalog?.isUsable !== "function" || !catalog.isUsable(modelKey)) {
      return {
        ok: false,
        reason: QUICK_REASONS.MODEL_UNAVAILABLE,
        message: `模型「${modelKey}」当前不可用（不存在，或服务商还没配 API Key）。请到设置里检查后重选模型。`
      };
    }
    const runId = `quick-${++sequence}`;
    const record = {
      runId,
      modelKey,
      prompt: built.prompt,
      cancelled: false,
      settled: false,
      abort: undefined
    };
    runs.set(runId, record);
    const done = execute(record, catalog)
      .catch((error) => {
        const message = errorText(error);
        deps.reportError?.(`速令 run 意外中止：${message}`);
        return { runId, outcome: "error", error: message };
      })
      .finally(() => {
        runs.delete(runId);
      });
    return { ok: true, runId, done };
  }

  /**
   * 取消一次速令：调用宿主 abort；不存在或已结束则 no-op（返回 `{ ok:true }`）。
   */
  function cancel(runId) {
    if (typeof runId !== "string" || runId === "") return { ok: true };
    const record = runs.get(runId);
    if (record === undefined || record.settled || record.cancelled) return { ok: true };
    record.cancelled = true;
    record.abort?.();
    return { ok: true };
  }

  return { start, cancel };
}

export {
  QUICK_ACTIONS,
  QUICK_INPUT_MAX_CHARS,
  QUICK_MAX_ACTIVE_RUNS,
  QUICK_NOTE_DIR,
  QUICK_OUTPUT_MAX_CHARS,
  QUICK_REASONS,
  QUICK_TIMEOUT_MS,
  buildQuickPrompt,
  createQuickRunner,
  deriveQuickNoteName,
  renderQuickNote,
  saveQuickNote
};
