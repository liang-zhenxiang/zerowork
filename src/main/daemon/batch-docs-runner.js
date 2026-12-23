/**
 * 批量文档执行器（#736）：逐份调用一次性无工具内存会话 → 审阅结果 → 逐份接受 / 拒绝
 * → 报告导出。
 *
 * ## 为什么单独一个模块
 *
 * 状态机（排队 / 生成中 / 完成 / 失败 / 已取消 / 已接受 / 已拒绝 / 已过期）与
 * **写回顺序**是这一层最容易被写错的地方，而 `session-files.js` 在模块顶层就
 * `requireParentPort()`，单测 import 不了。把它放在这里，测试能用假宿主 / 假提取 /
 * 假转换器 / 假版本存储把「先校验 → 存版本 → 原子写」与「docx 先转换成功再落盘」
 * 一路钉住，不启动 Electron、不调真实模型。
 *
 * ## 一条不能破的顺序
 *
 * 文本写回必须依次成立：**哈希守卫 → 记录旧版本 → 临时文件 + rename 原子写回**。
 * 任一步不过就**不写目标文件**：哈希不等说明运行后原文被改过（覆盖会吃掉用户的
 * 改动）；记不下旧版本说明没有回滚兜底。`.docx` 从不改原文件，只生成
 * `<名>（改写）.docx`；转换失败 / 空产物 / 运行时未就绪时清理半成品。
 *
 * ## 公开状态脱敏
 *
 * `publicJob` / `publicFile` 不暴露 `workspaceDir` 绝对路径、`absPath` 与原文
 * `originalText`；审计只记文件名与字节数，**不记文档正文**。
 *
 * ## 同一时刻只允许一个 running 作业
 *
 * 顺序执行：确定性、易取消、易测；`start` 遇到 running 返回 `{ ok:false, reason:"busy" }`。
 * 已完成的作业保留在内存（最多 10 个，淘汰最旧），供继续接受 / 拒绝 / 导出。
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { clipAuditDetail, writeAuditRecord } from "./audit.js";
import {
	buildBatchFilePrompt,
	formatBatchCounts,
	isStale,
	normalizeBatchOutput,
	normalizeBatchRequest,
	previewDiff,
	renderBatchReportMarkdown,
	resolveBatchFiles,
	uniqueReportPath,
	uniqueRewriteDocxPath,
} from "./batch-docs-core.js";
import { MAX_CHARS, convertHtmlToDocx, defaultRun, extractDocument } from "./doc-extract.js";
import { defaultPythonRuntimeOptions, defaultSpawn, ensurePythonRuntime } from "./runtimes.js";
import { SessionHost } from "./session-host.js";
import { recordVersion } from "./version-store.js";

/** 单份文档的默认运行上限。 */
const BATCH_TIMEOUT_MS = 120 * 1000;

/** 保留的已完成作业上限：超出丢最旧的（仍可接受 / 拒绝 / 导出）。 */
const BATCH_MAX_JOBS = 10;

/** 文本原文的默认字符上限（与 doc-extract 的 MAX_CHARS 同口径）。 */
const BATCH_MAX_CHARS = MAX_CHARS;

const DOCX_EXTENSION = ".docx";

function fail(reason, message) {
	return { ok: false, reason, message };
}

function errorText(error) {
	if (typeof error === "string" && error.trim() !== "") return error.trim();
	if (error instanceof Error && error.message !== "") return error.message;
	return "未知错误";
}

function resolveNowValue(value) {
	if (typeof value === "function") return resolveNowValue(value());
	if (value instanceof Date) return value.getTime();
	if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
	return Date.now();
}

function formatDuration(timeoutMs) {
	if (timeoutMs >= 60000) return `${Math.round(timeoutMs / 60000)} 分钟`;
	if (timeoutMs >= 1000) return `${Math.round(timeoutMs / 1000)} 秒`;
	return `${Math.max(1, Math.round(timeoutMs))} 毫秒`;
}

/** 相对工作区的 `/` 分隔路径（与批量核心的 relPath 口径一致）。 */
function relativeToRoot(workspaceDir, absPath) {
	return relative(resolve(workspaceDir), absPath).split(sep).join("/");
}

/** 同目录临时文件 + rename（目标已存在时保留 mode；失败清理临时文件、目标不动）。 */
function writeTextAtomically(absPath, content, flag = "w") {
	const directory = dirname(absPath);
	mkdirSync(directory, { recursive: true });
	let mode;
	try {
		mode = statSync(absPath).mode & 0o777;
	} catch {
		mode = undefined;
	}
	const tempPath = join(directory, `.${basename(absPath)}.${randomBytes(6).toString("hex")}.tmp`);
	const options = { encoding: "utf8", flag };
	if (mode !== undefined) options.mode = mode;
	try {
		writeFileSync(tempPath, content, options);
		renameSync(tempPath, absPath);
	} catch (error) {
		try {
			rmSync(tempPath, { force: true });
		} catch {
			// 临时文件删不掉不影响「目标文件没被改」这个事实；下次写入用自己的临时名。
		}
		throw error;
	}
}

/** 公开的单份文件视图：不含 absPath / originalText。 */
function publicFile(file) {
	const out = {
		index: file.index,
		relPath: file.relPath,
		name: file.name,
		ext: file.ext,
		size: file.size,
		status: file.status,
	};
	if (file.truncated === true) out.truncated = true;
	if (typeof file.truncatedReason === "string" && file.truncatedReason !== "") {
		out.truncatedReason = file.truncatedReason;
	}
	if (typeof file.error === "string" && file.error !== "") out.error = file.error;
	if (typeof file.staleReason === "string" && file.staleReason !== "") out.staleReason = file.staleReason;
	if (typeof file.resultText === "string") out.resultText = file.resultText;
	if (file.diff !== undefined && file.diff !== null) out.diff = file.diff;
	if (typeof file.acceptedPath === "string" && file.acceptedPath !== "") out.acceptedPath = file.acceptedPath;
	if (typeof file.acceptedAt === "number") out.acceptedAt = file.acceptedAt;
	if (typeof file.rejectedAt === "number") out.rejectedAt = file.rejectedAt;
	return out;
}

/** 公开的作业视图：不含 workspaceDir 绝对路径。 */
function publicJob(job) {
	return {
		id: job.id,
		mode: job.mode,
		instruction: job.instruction,
		createdAt: job.createdAt,
		status: job.status,
		counts: formatBatchCounts(job.files),
		files: job.files.map(publicFile),
	};
}

function jobSummary(job) {
	return {
		id: job.id,
		status: job.status,
		createdAt: job.createdAt,
		mode: job.mode,
		total: job.files.length,
	};
}

/**
 * 批量文档执行器。
 *
 * `deps` 的所有副作用入口都可注入（宿主 / 提取 / 转换 / 运行时 / 版本存储 /
 * 审计 / 事件），测试因此不需要启动 Electron、也不调真实模型。
 *
 * @param {object} deps
 * @param {() => (string | undefined)} deps.getModelKey 当前模型 key
 * @param {() => Promise<{ isUsable: (key: string) => boolean }>} deps.getCatalog 现读模型目录
 * @param {() => (string | undefined)} [deps.getThinkingLevel] 全局默认推理档
 * @param {object} [deps.resources] `SessionHost.create` 要的场景 / 模式描述
 * @param {(cwd: string) => boolean} [deps.isTempCwd] 任务区判定
 * @param {Function} [deps.createHost] 宿主工厂；缺省 `SessionHost.create`
 * @param {Function} [deps.extractDocument] docx 提取；缺省 `doc-extract.extractDocument`
 * @param {Function} [deps.ensureRuntime] 运行时探测；缺省 `runtimes.ensurePythonRuntime`
 * @param {Function} [deps.convertDocx] HTML→docx；缺省 `doc-extract.convertHtmlToDocx`
 * @param {Function} [deps.defaultRuntimeOptions] 运行时选项工厂
 * @param {string} [deps.engineDir] docx 引擎目录
 * @param {string} [deps.homeDir] 内置运行时目录
 * @param {NodeJS.Platform} [deps.platform]
 * @param {Function} [deps.recordVersion] 版本存储；缺省 `version-store.recordVersion`
 * @param {Function} [deps.run] 转换器子进程执行；缺省 `doc-extract.defaultRun`
 * @param {Function} [deps.audit] 审计出口；缺省 `writeAuditRecord`
 * @param {(event: object) => void} [deps.pushEvent] 事件出口（PUSH.batchDocsEvent）
 * @param {(message: string) => void} [deps.reportError] 观测上报
 * @param {number | (() => number)} [deps.timeoutMs] 单文件超时（缺省 120s）
 * @param {number | Date | (() => number | Date)} [deps.now] 可注入时钟
 * @param {number} [deps.maxChars] 文本原文上限（缺省 `MAX_CHARS`）
 */
function createBatchRunner(deps = {}) {
	/** jobId → 作业记录（按创建顺序）；最多保留 BATCH_MAX_JOBS 个已完成作业。 */
	const jobs = new Map();
	/** 正在转换中的 docx 输出路径：避免两个并发 accept 抢同一个新文件名。 */
	const reservedOutputs = new Set();
	let sequence = 0;

	function nowMs() {
		return resolveNowValue(deps.now);
	}

	function resolveTimeoutMs() {
		const raw = typeof deps.timeoutMs === "function" ? deps.timeoutMs() : deps.timeoutMs;
		const value = typeof raw === "function" ? raw() : raw;
		return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : BATCH_TIMEOUT_MS;
	}

	function resolveMaxChars() {
		return Number.isInteger(deps.maxChars) && deps.maxChars > 0 ? deps.maxChars : BATCH_MAX_CHARS;
	}

	function emit(event) {
		try {
			deps.pushEvent?.(event);
		} catch (error) {
			deps.reportError?.(`批量文档事件推送失败（${event.type}）：${errorText(error)}`);
		}
	}

	function emitFile(job, file) {
		emit({ type: "file", jobId: job.id, index: file.index, file: publicFile(file) });
	}

	function emitJob(job) {
		emit({ type: "job", jobId: job.id, status: job.status, counts: formatBatchCounts(job.files) });
	}

	function audit(outcome, detail) {
		const record = { category: "file", outcome, detail: clipAuditDetail(detail) };
		try {
			if (typeof deps.audit === "function") deps.audit(record);
			else writeAuditRecord(record);
		} catch (error) {
			deps.reportError?.(`批量文档审计写入失败：${errorText(error)}`);
		}
	}

	function activeJob() {
		for (const job of jobs.values()) {
			if (job.status === "running") return job;
		}
		return undefined;
	}

	function evictOldJobs() {
		if (jobs.size <= BATCH_MAX_JOBS) return;
		for (const [id, job] of jobs) {
			if (jobs.size <= BATCH_MAX_JOBS) break;
			if (job.status === "running") continue;
			jobs.delete(id);
		}
	}

	/** 把 removedIndex 之后仍未开始的文档标成已取消（含当前已取消的那一份）。 */
	function cancelRemaining(job, fromIndex = 0) {
		for (let index = fromIndex; index < job.files.length; index += 1) {
			const file = job.files[index];
			if (file.status !== "queued" && file.status !== "running") continue;
			file.status = "cancelled";
			emitFile(job, file);
		}
	}

	async function loadSource(file) {
		try {
			if (file.ext === DOCX_EXTENSION) {
				const extract = deps.extractDocument ?? extractDocument;
				const extracted = await extract(file.absPath);
				const text = typeof extracted?.text === "string" ? extracted.text : "";
				if (text.trim() === "") {
					return { ok: false, error: `「${file.relPath}」没有可提取的文本内容，无法处理。` };
				}
				const truncated = extracted?.truncated === true;
				const totalPages =
					typeof extracted?.totalPages === "number" &&
					Number.isFinite(extracted.totalPages) &&
					extracted.totalPages > 0
						? Math.trunc(extracted.totalPages)
						: undefined;
				return {
					ok: true,
					text,
					truncated,
					truncatedReason: truncated ? "text-limit" : undefined,
					totalPages,
				};
			}
			const raw = readFileSync(file.absPath, "utf8").replace(/^\uFEFF/, "");
			const maxChars = resolveMaxChars();
			const truncated = raw.length > maxChars;
			const text = truncated ? raw.slice(0, maxChars) : raw;
			if (text.trim() === "") {
				return { ok: false, error: `「${file.relPath}」没有可处理的文本内容。` };
			}
			return {
				ok: true,
				text,
				truncated,
				truncatedReason: truncated ? "text-limit" : undefined,
			};
		} catch (error) {
			return { ok: false, error: `读取文档失败：${file.relPath}（${errorText(error)}）` };
		}
	}

	/**
	 * 在一次性无工具内存宿主里处理一份文档。
	 *
	 * 终态判断顺序与速令 / 对照同款：① 用户取消 ② 超时（必须在 aborted 之前判，
	 * 因为超时也是我们主动 abort）③ 宿主报 cancelled ④ 上游错误 ⑤ 没有产出 ⑥ 规范化输出。
	 */
	async function executeFile(job, file, catalog, modelKey) {
		let host;
		let hostError;
		let lastDone;
		let aborted = false;
		let timedOut = false;
		let streamedText = "";

		const abortHost = () => {
			const target = host;
			if (target === undefined) return;
			void Promise.resolve()
				.then(() => target.abort())
				.catch((error) => {
					deps.reportError?.(`批量文档取消失败：${errorText(error)}`);
				});
		};
		job.abort = abortHost;

		try {
			if (job.cancelled) return { status: "cancelled" };
			const prompt = buildBatchFilePrompt({
				mode: job.mode,
				ext: file.ext,
				relPath: file.relPath,
				text: file.originalText,
				instruction: job.instruction,
				truncated: file.truncated === true,
				totalPages: file.totalPages,
			});
			const emitHost = (event) => {
				if (event.type === "run_error" && hostError === undefined) hostError = event.message;
				if (event.type === "run_finished" && event.outcome === "cancelled") aborted = true;
				if (event.type === "assistant_done") {
					// 暂存而不是立刻转发：错误助手消息同样走 message_end，失败在下一拍的
					// run_error 才揭晓（理由同 quick-command / compare）。
					lastDone = event.message;
					return;
				}
				if (event.type === "assistant_text_delta") {
					if (typeof event.delta === "string") streamedText += event.delta;
				}
			};
			const createHost = deps.createHost ?? SessionHost.create;
			host = await createHost({
				catalog,
				modelKey,
				cwd: job.workspaceDir,
				isTempTask: deps.isTempCwd?.(job.workspaceDir) === true,
				// 两轴只是占位：本装配不装扩展，模型拿到的是 pi 的缺省系统提示词。
				sceneId: "work",
				interactionId: "craft",
				emit: emitHost,
				resources: deps.resources,
				thinkingLevel: deps.getThinkingLevel?.(),
				// 不跑工具：装配层一个工具都不给。
				toolsOverride: [],
				extensions: [],
				// 一次性调用不写会话文件（不进侧栏 / 历史 / 统计）。
				inMemorySession: true,
			});
			// 仍打标记：即使将来某条路径落盘了，也确保它被列表与统计过滤。
			host.markCompareRun?.(modelKey);

			// 建宿主窗口里就被取消了：连 prompt 都不要再发。
			if (job.cancelled) return { status: "cancelled" };

			const timeoutMs = resolveTimeoutMs();
			const timeout = setTimeout(() => {
				timedOut = true;
				abortHost();
			}, timeoutMs);
			timeout.unref?.();
			try {
				await host.prompt(prompt);
			} finally {
				clearTimeout(timeout);
			}

			if (job.cancelled) return { status: "cancelled" };
			if (timedOut) {
				return {
					status: "failed",
					error: `单份文档处理超时（${formatDuration(timeoutMs)}上限），已中断。可以缩短文档内容或稍后重试。`,
				};
			}
			if (aborted) return { status: "cancelled" };
			if (hostError !== undefined) return { status: "failed", error: errorText(hostError) };
			if (lastDone === undefined) {
				return { status: "failed", error: "模型没有返回任何内容（没有助手消息），无法生成结果。" };
			}
			const rawText =
				typeof lastDone.text === "string" && lastDone.text !== "" ? lastDone.text : streamedText;
			const normalized = normalizeBatchOutput(rawText, { mode: job.mode, ext: file.ext });
			if (!normalized.ok) return { status: "failed", error: normalized.message };
			return { status: "done", resultText: normalized.text };
		} catch (error) {
			return { status: "failed", error: errorText(error) };
		} finally {
			job.abort = undefined;
			if (host !== undefined) {
				try {
					host.dispose();
				} catch (error) {
					deps.reportError?.(`批量文档宿主释放失败：${errorText(error)}`);
				}
			}
		}
	}

	/** 后台顺序跑完一个作业（失败不拖垮其它文件；取消后不再发起新请求）。 */
	async function runJob(job, catalog, modelKey) {
		try {
			for (let index = 0; index < job.files.length; index += 1) {
				if (job.cancelled) {
					cancelRemaining(job, index);
					break;
				}
				const file = job.files[index];
				file.status = "running";
				emitFile(job, file);
				emitJob(job);

				const source = await loadSource(file);
				if (!source.ok) {
					file.status = "failed";
					file.error = source.error;
					emitFile(job, file);
					emitJob(job);
					continue;
				}
				file.originalText = source.text;
				if (source.truncated === true) {
					file.truncated = true;
					if (typeof source.truncatedReason === "string") file.truncatedReason = source.truncatedReason;
				}
				if (source.totalPages !== undefined) file.totalPages = source.totalPages;

				if (job.cancelled) {
					file.status = "cancelled";
					emitFile(job, file);
					emitJob(job);
					continue;
				}

				const outcome = await executeFile(job, file, catalog, modelKey);
				if (outcome.status === "done") {
					file.resultText = outcome.resultText;
					file.diff = previewDiff({
						mode: job.mode,
						ext: file.ext,
						originalText: file.originalText,
						outputText: outcome.resultText,
						leftName: file.relPath,
						rightName: job.mode === "report" ? "审阅结果" : "改写结果",
					});
					file.status = "done";
					file.error = undefined;
				} else if (outcome.status === "failed") {
					file.status = "failed";
					file.error = outcome.error;
				} else {
					file.status = "cancelled";
				}
				emitFile(job, file);
				emitJob(job);
			}
		} catch (error) {
			const message = errorText(error);
			deps.reportError?.(`批量任务 ${job.id} 意外中止：${message}`);
			for (const file of job.files) {
				if (file.status !== "queued" && file.status !== "running") continue;
				file.status = job.cancelled ? "cancelled" : "failed";
				if (!job.cancelled) file.error = `批量处理意外中止：${message}`;
				emitFile(job, file);
			}
		} finally {
			if (job.cancelled) cancelRemaining(job, 0);
			job.status = job.cancelled ? "cancelled" : "done";
			job.abort = undefined;
			emitJob(job);
		}
	}

	/**
	 * 受理一次批量任务（async：模型可用性经 `getCatalog()` 现读）。
	 *
	 * 校验顺序：请求规范化 → 是否有 running 作业 → 文件解析（工作区边界 / 符号链接 /
	 * 大小 / 非空 / SHA-256）→ 模型门 → 建作业并后台执行。
	 */
	async function start(input = {}) {
		const normalized = normalizeBatchRequest(input);
		if (!normalized.ok) return normalized;
		const request = normalized.request;
		if (activeJob() !== undefined) {
			return fail("busy", "已有一个批量任务正在运行，请等待完成或先取消后再开始新的任务。");
		}
		const resolved = resolveBatchFiles({ workspaceDir: request.workspaceDir, paths: request.paths });
		if (!resolved.ok) return resolved;

		let modelKey;
		try {
			modelKey = deps.getModelKey?.();
		} catch (error) {
			modelKey = undefined;
			deps.reportError?.(`读取当前模型失败：${errorText(error)}`);
		}
		if (typeof modelKey !== "string" || modelKey.trim() === "") {
			return fail("no-model", "还没有选择模型，无法开始批量处理。请先到设置里选择一个可用模型后再试。");
		}
		let catalog;
		try {
			catalog = await deps.getCatalog();
		} catch (error) {
			return fail(
				"catalog-error",
				`读取模型目录失败：${errorText(error)}。请到设置里检查模型配置后重试。`,
			);
		}
		if (typeof catalog?.isUsable !== "function" || !catalog.isUsable(modelKey)) {
			return fail(
				"model-unavailable",
				`模型「${modelKey}」当前不可用（不存在，或服务商还没配 API Key）。请到设置里检查后重选模型。`,
			);
		}
		// 等待 getCatalog 期间可能有另一个 start 抢先建了作业：再确认一次。
		if (activeJob() !== undefined) {
			return fail("busy", "已有一个批量任务正在运行，请等待完成或先取消后再开始新的任务。");
		}

		const id = `batch-${++sequence}`;
		const job = {
			id,
			workspaceDir: request.workspaceDir,
			mode: request.mode,
			instruction: request.instruction,
			createdAt: nowMs(),
			status: "running",
			cancelled: false,
			abort: undefined,
			files: resolved.files.map((file, index) => ({
				index,
				relPath: file.relPath,
				absPath: file.absPath,
				name: file.name,
				ext: file.ext,
				size: file.size,
				mtimeMs: file.mtimeMs,
				sha256: file.sha256,
				status: "queued",
			})),
		};
		jobs.set(id, job);
		evictOldJobs();
		emitJob(job);
		void Promise.resolve()
			.then(() => runJob(job, catalog, modelKey))
			.catch((error) => {
				deps.reportError?.(`批量任务 ${id} 调度失败：${errorText(error)}`);
			});
		return { ok: true, jobId: id, job: publicJob(job) };
	}

	/**
	 * 取消一次批量任务：置取消标记并 abort 当前宿主；已完成的文件仍可审阅 / 接受 / 拒绝。
	 */
	function cancel(jobId) {
		if (typeof jobId !== "string" || jobId.trim() === "") {
			return fail("not-found", "缺少要取消的批量任务编号。");
		}
		const job = jobs.get(jobId);
		if (job === undefined) {
			return fail("not-found", `找不到批量任务：${jobId}（可能已被清理或从未开始）。`);
		}
		if (job.status !== "running") return { ok: true };
		if (job.cancelled) return { ok: true };
		job.cancelled = true;
		job.abort?.();
		return { ok: true };
	}

	/**
	 * 公开状态：`{ ok:true, job, jobs, activeJobId? }`。
	 * 指定 jobId 且不存在时 `job: null`（不抛）；缺省取 running 作业，其次最新的作业。
	 */
	function getState(jobId, options = {}) {
		const active = activeJob();
		const scoped = typeof options === "object" && options !== null && typeof options.workspaceDir === "string" && options.workspaceDir !== ""
			? resolve(options.workspaceDir)
			: undefined;
		const inScope = (job) => scoped === undefined || resolve(job.workspaceDir) === scoped;
		let target;
		if (typeof jobId === "string" && jobId !== "") {
			target = jobs.get(jobId);
		} else if (active !== undefined && inScope(active)) {
			target = active;
		} else {
			const all = [...jobs.values()].filter(inScope);
			target = all.length > 0 ? all[all.length - 1] : undefined;
		}
		const summaries = [...jobs.values()].filter(inScope).reverse().map(jobSummary);
		const result = {
			ok: true,
			job: target === undefined ? null : publicJob(target),
			jobs: summaries,
		};
		if (active !== undefined && inScope(active)) result.activeJobId = active.id;
		return result;
	}

	function markStale(job, file, reason) {
		file.status = "stale";
		file.staleReason = reason;
		emitFile(job, file);
		emitJob(job);
	}

	/** `.md/.markdown/.txt` 接受写回：`recordVersion` 先行 → 原子写 → 审计（不记正文）。 */
	async function acceptText(job, file, index, current) {
		let currentText;
		try {
			currentText = readFileSync(current.absPath, "utf8");
		} catch (error) {
			return {
				ok: false,
				index,
				reason: "read-failed",
				message: `读取「${file.relPath}」失败：${errorText(error)}；未写回任何内容。`,
			};
		}

		const record = deps.recordVersion ?? recordVersion;
		let recorded;
		try {
			recorded = await record({
				path: current.absPath,
				content: currentText,
				at: nowMs(),
			});
		} catch (error) {
			return {
				ok: false,
				index,
				reason: "version-failed",
				message: `无法保存「${file.relPath}」的旧版本：${errorText(error)}。为避免无法回滚，已拒绝写回，原文件未改动。`,
			};
		}
		if (recorded?.recorded !== true) {
			const detail =
				typeof recorded?.reason === "string" && recorded.reason !== ""
					? recorded.reason
					: "未知原因";
			return {
				ok: false,
				index,
				reason: "version-failed",
				message: `无法保存「${file.relPath}」的旧版本（${detail}）。为避免无法回滚，已拒绝写回，原文件未改动。`,
			};
		}

		try {
			writeTextAtomically(current.absPath, file.resultText, "wx");
		} catch (error) {
			return {
				ok: false,
				index,
				reason: "write-failed",
				message: `写入「${file.relPath}」失败：${errorText(error)}。原文件未改动，没有留下半成品。`,
			};
		}

		const bytes = Buffer.byteLength(file.resultText, "utf8");
		audit("allowed", `批量改写：${file.relPath}，${bytes} 字节`);
		file.status = "accepted";
		file.acceptedAt = nowMs();
		file.acceptedPath = file.relPath;
		file.staleReason = undefined;
		emitFile(job, file);
		emitJob(job);
		return { ok: true, index, acceptedPath: file.relPath };
	}

	/**
	 * `.docx` 接受：**不改原文件**，经 `docx-convert` 生成 `<名>（改写）.docx`。
	 * 运行时未就绪 / 转换失败 / 产物缺失或为空 → 清理临时与半成品，原文件不动。
	 */
	async function acceptDocx(job, file, index, current) {
		const absPath = current.absPath;
		const optionsFactory = deps.defaultRuntimeOptions ?? defaultPythonRuntimeOptions;
		let runtimeOptions;
		try {
			runtimeOptions = optionsFactory({
				...(typeof deps.engineDir === "string" && deps.engineDir !== ""
					? { engineDir: deps.engineDir }
					: {}),
				...(typeof deps.homeDir === "string" && deps.homeDir !== "" ? { homeDir: deps.homeDir } : {}),
				...(deps.platform !== undefined ? { platform: deps.platform } : {}),
			});
		} catch (error) {
			return {
				ok: false,
				index,
				reason: "runtime-not-ready",
				message: `准备 docx 运行时选项失败：${errorText(error)}。原文件未改动，没有生成任何文件。`,
			};
		}
		const engineDir = runtimeOptions?.engineDir;
		if (typeof engineDir !== "string" || engineDir.trim() === "") {
			return {
				ok: false,
				index,
				reason: "runtime-not-ready",
				message:
					"缺少 docx 引擎目录，无法生成新的 Word 文档。请到「设置 → 内置运行时」检查后再试；原文件未改动，没有生成任何文件。",
			};
		}

		const ensure = deps.ensureRuntime ?? ensurePythonRuntime;
		const spawn = deps.spawn ?? defaultSpawn;
		let env;
		try {
			env = await ensure(runtimeOptions, spawn);
		} catch (error) {
			return {
				ok: false,
				index,
				reason: "runtime-not-ready",
				message: `docx 运行时检测失败：${errorText(error)}。请到「设置 → 内置运行时」检查后再试；原文件未改动，没有生成任何文件。`,
			};
		}
		if (env?.status !== "ready" || typeof env?.python !== "string" || env.python === "") {
			const phase = env?.phase ?? "unknown";
			const detail = env?.error ?? "未知原因";
			return {
				ok: false,
				index,
				reason: "runtime-not-ready",
				message: `docx 运行时未就绪（${phase}）：${detail}\n请到「设置 → 内置运行时」安装后再试；原文件未改动，没有生成任何文件。`,
			};
		}

		const outputPath = uniqueRewriteDocxPath(absPath, {
			exists: (candidate) => existsSync(candidate) || reservedOutputs.has(candidate),
		});
		reservedOutputs.add(outputPath);
		const htmlPath = join(job.workspaceDir, `.batch-${randomBytes(6).toString("hex")}.html`);
		let accepted = false;
		try {
			try {
				writeFileSync(htmlPath, file.resultText, "utf8");
			} catch (error) {
				return {
					ok: false,
					index,
					reason: "write-failed",
					message: `写入临时 HTML 失败：${errorText(error)}；原文件未改动，没有生成任何文件。`,
				};
			}
			const convert = deps.convertDocx ?? convertHtmlToDocx;
			const run = deps.run ?? defaultRun;
			try {
				await convert(
					{
						python: env.python,
						engineDir,
						inputPath: htmlPath,
						outputPath,
						options: { pageSize: "A4" },
					},
					run,
				);
			} catch (error) {
				return {
					ok: false,
					index,
					reason: "convert-failed",
					message: `生成新的 Word 文档失败：${errorText(error)}；原文件未改动，没有留下半成品。`,
				};
			}
			if (!existsSync(outputPath)) {
				return {
					ok: false,
					index,
					reason: "convert-failed",
					message: "docx 引擎报告成功但没有产出目标文件；原文件未改动，没有留下半成品。",
				};
			}
			const bytes = statSync(outputPath).size;
			if (bytes === 0) {
				return {
					ok: false,
					index,
					reason: "convert-failed",
					message: "docx 引擎产出的文件为空；原文件未改动，没有留下半成品。",
				};
			}
			audit("allowed", `批量改写：${file.relPath} → ${basename(outputPath)}，${bytes} 字节`);
			file.status = "accepted";
			file.acceptedAt = nowMs();
			file.acceptedPath = relativeToRoot(job.workspaceDir, outputPath);
			file.staleReason = undefined;
			accepted = true;
			emitFile(job, file);
			emitJob(job);
			return { ok: true, index, acceptedPath: file.acceptedPath };
		} finally {
			reservedOutputs.delete(outputPath);
			try {
				rmSync(htmlPath, { force: true });
			} catch {
				// 临时 HTML 删不掉不影响「原文件未改动」；下次用新的随机名。
			}
			if (!accepted) {
				try {
					rmSync(outputPath, { force: true });
				} catch {
					// 同上：半成品删不掉不改变「没有产出」这一事实之外的结果。
				}
			}
		}
	}

	/** 接受单份：先复核路径边界与哈希，再按模式 / 扩展名分支写回。 */
	async function acceptFile(job, index) {
		const file = job.files[index];
		if (file.status === "accepted") {
			const result = { ok: true, index };
			if (typeof file.acceptedPath === "string" && file.acceptedPath !== "") {
				result.acceptedPath = file.acceptedPath;
			}
			return result;
		}
		if (file.status === "rejected") {
			return failWithIndex(index, "already-rejected", `「${file.relPath}」已拒绝，不能再接受。`);
		}
		if (file.status === "stale") {
			return failWithIndex(
				index,
				"stale",
				file.staleReason ?? `「${file.relPath}」的原文已变化，请重新生成后再接受。`,
			);
		}
		if (file.status !== "done") {
			return failWithIndex(
				index,
				"not-ready",
				`「${file.relPath}」尚未完成（当前状态：${file.status}），无法接受。`,
			);
		}

		// report 模式的结果只读：接受只改状态，不写任何文件。
		if (job.mode === "report") {
			file.status = "accepted";
			file.acceptedAt = nowMs();
			emitFile(job, file);
			emitJob(job);
			return { ok: true, index };
		}

		// 写盘前复核路径边界、无符号链接、普通文件，并重算 SHA-256。
		const recheck = resolveBatchFiles({ workspaceDir: job.workspaceDir, paths: [file.relPath] });
		if (!recheck.ok) {
			if (recheck.reason === "missing") {
				const reason = `「${file.relPath}」已不在工作区中，无法写回。`;
				markStale(job, file, reason);
				return failWithIndex(index, "stale", reason);
			}
			return failWithIndex(index, recheck.reason, recheck.message);
		}
		const current = recheck.files[0];
		if (isStale({ snapshotSha256: file.sha256, currentSha256: current.sha256 })) {
			const reason = `「${file.relPath}」的原文在批量运行后已被修改，请重新生成后再接受。`;
			markStale(job, file, reason);
			return failWithIndex(index, "stale", reason);
		}
		if (file.ext === DOCX_EXTENSION) return acceptDocx(job, file, index, current);
		return acceptText(job, file, index, current);
	}

	function failWithIndex(index, reason, message) {
		return { ok: false, index, reason, message };
	}

	/**
	 * 接受一份或多份已完成的结果。
	 *
	 * 单份成功 `{ ok:true, index, acceptedPath? }`；单份失败 `{ ok:false, index, reason, message }`。
	 * `all:true` 逐份执行，返回 `{ ok:true, results:[...] }`；单份失败不影响其它份，
	 * 已接受的文档视为幂等成功。
	 */
	async function accept(input = {}) {
		const source = typeof input === "object" && input !== null ? input : {};
		const job = jobs.get(source.jobId);
		if (job === undefined) {
			return fail("not-found", `找不到批量任务：${String(source.jobId)}（可能已被清理）。`);
		}
		if (source.all === true) {
			const results = [];
			for (let index = 0; index < job.files.length; index += 1) {
				const status = job.files[index].status;
				if (status === "done" || status === "accepted") {
					try {
						results.push(await acceptFile(job, index));
					} catch (error) {
						// 单份意外失败不影响其它份，也不整体回滚已接受的。
						results.push({
							ok: false,
							index,
							reason: "internal-error",
							message: `接受「${job.files[index].relPath}」失败：${errorText(error)}`,
						});
					}
				}
			}
			return { ok: true, results };
		}
		const index = normalizeIndex(source.index);
		if (index === undefined || index < 0 || index >= job.files.length) {
			return fail("not-found", `找不到要接受的文档序号：${String(source.index)}。`);
		}
		return acceptFile(job, index);
	}

	/** 拒绝单份：只改状态，不碰磁盘；已接受的文档不可撤回（旧版在文件历史里）。 */
	function rejectFile(job, index) {
		const file = job.files[index];
		if (file.status === "rejected") return { ok: true, index };
		if (file.status === "accepted") {
			return failWithIndex(
				index,
				"already-accepted",
				`「${file.relPath}」已接受写回，不可撤回；旧版本可在文件历史里找回。`,
			);
		}
		if (file.status !== "done" && file.status !== "stale") {
			return failWithIndex(
				index,
				"not-ready",
				`「${file.relPath}」尚未完成（当前状态：${file.status}），无法拒绝。`,
			);
		}
		file.status = "rejected";
		file.rejectedAt = nowMs();
		emitFile(job, file);
		emitJob(job);
		return { ok: true, index };
	}

	function reject(input = {}) {
		const source = typeof input === "object" && input !== null ? input : {};
		const job = jobs.get(source.jobId);
		if (job === undefined) {
			return fail("not-found", `找不到批量任务：${String(source.jobId)}（可能已被清理）。`);
		}
		if (source.all === true) {
			const results = [];
			for (let index = 0; index < job.files.length; index += 1) {
				const status = job.files[index].status;
				if (status === "done" || status === "stale" || status === "rejected") {
					results.push(rejectFile(job, index));
				}
			}
			return { ok: true, results };
		}
		const index = normalizeIndex(source.index);
		if (index === undefined || index < 0 || index >= job.files.length) {
			return fail("not-found", `找不到要拒绝的文档序号：${String(source.index)}。`);
		}
		return rejectFile(job, index);
	}

	function normalizeIndex(value) {
		if (Number.isInteger(value) && value >= 0) return value;
		if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value.trim());
		return undefined;
	}

	function reportFileOf(file) {
		return {
			index: file.index,
			relPath: file.relPath,
			name: file.name,
			status: file.status,
			resultText: file.resultText,
			error: file.error,
			truncated: file.truncated,
			truncatedReason: file.truncatedReason,
		};
	}

	/**
	 * 导出 `report` 模式的汇总 Markdown（`批量审阅-YYYYMMDD-HHmm.md`，重名追加编号）。
	 * 只写工作区里的报告文件，不写回原文档；审计只记文件名与字节数。
	 */
	function exportReport(input = {}) {
		const source = typeof input === "object" && input !== null ? input : {};
		const job = jobs.get(source.jobId);
		if (job === undefined) {
			return fail("not-found", `找不到批量任务：${String(source.jobId)}（可能已被清理）。`);
		}
		if (job.mode !== "report") {
			return fail(
				"invalid-mode",
				"只有审阅报告模式可以导出汇总报告；改写模式请逐份接受或拒绝。",
			);
		}
		const hasResult = job.files.some(
			(file) => typeof file.resultText === "string" && file.resultText.trim() !== "",
		);
		if (!hasResult) {
			return fail("empty-report", "这次批量任务还没有可导出的审阅结果。");
		}
		const at = nowMs();
		let markdown;
		try {
			markdown = renderBatchReportMarkdown({
				cwd: job.workspaceDir,
				mode: job.mode,
				instruction: job.instruction,
				files: job.files.map(reportFileOf),
				now: at,
			});
		} catch (error) {
			return fail("render-failed", `渲染汇总报告失败：${errorText(error)}。`);
		}
		let outputPath;
		try {
			outputPath = uniqueReportPath(job.workspaceDir, at);
		} catch (error) {
			return fail("write-failed", `确定汇总报告文件名失败：${errorText(error)}。`);
		}
		const bytes = Buffer.byteLength(markdown, "utf8");
		try {
			writeTextAtomically(outputPath, markdown, "wx");
		} catch (error) {
			return fail(
				"write-failed",
				`导出汇总报告失败：${errorText(error)}。没有留下半成品，原文档未改动。`,
			);
		}
		const fileName = basename(outputPath);
		audit("allowed", `导出批量审阅报告：${fileName}，${bytes} 字节`);
		return {
			ok: true,
			path: relativeToRoot(job.workspaceDir, outputPath),
			fileName,
			bytes,
		};
	}

	return { start, cancel, getState, accept, reject, exportReport };
}

export { BATCH_MAX_CHARS, BATCH_MAX_JOBS, BATCH_TIMEOUT_MS, createBatchRunner };
