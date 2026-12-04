/**
 * pptx_replace（#560）：替换 **某一张幻灯片内唯一命中** 的一段文字，保留版式。
 *
 * 与 docx_replace / xlsx_set_cell 同一套纪律：
 *
 * - **修订模式开启**：不写盘，生成 `kind:"pptx"` 的待审建议（页码 + 原文 + 新文），
 *   不启动 Python 运行时；
 * - **修订模式关闭**：哈希守卫（ensure 前后各读一次）→ `recordBinaryVersion`
 *   → 引擎单页替换 → 审计。任一步失败都不改原文件。
 *
 * 边界：工作区内、`.pptx`、普通文件、≤20 MiB；找不到 / 多处命中 / 跨 run /
 * 缺页由引擎拒绝并给出可读原因。
 */
import { readFileSync, statSync } from "node:fs";
import { basename, extname } from "node:path";
import { Type } from "typebox";
import { clipAuditDetail, writeAuditRecord } from "./audit.js";
import {
	buildPptxProposal,
	PPTX_MAX_BYTES,
	PPTX_MAX_EDITS,
	resolveInsideWorkspace,
	saveProposal,
	sha256Bytes,
	versionFailureText,
} from "./doc-edits.js";
import { inspectPptx, patchPptx } from "./pptx-patch.js";
import { defaultPythonRuntimeOptions, defaultSpawn, ensurePythonRuntime } from "./runtimes.js";
import { recordBinaryVersion } from "./version-store.js";

/** 工具名；MUTATING 判定与 craft 白名单都靠它（改一处要同步三处）。 */
const PPTX_REPLACE_TOOL_NAME = "pptx_replace";

const PPTX_EXTENSION = ".pptx";

/** 语义拒绝（让用户改输入或在 PowerPoint 里手改）与故障（可重试）分开说。 */
const SEMANTIC_CODES = new Set([
	"bad-request",
	"bad-input",
	"not-pptx",
	"missing-slide",
	"not-found",
	"multiple-matches",
	"cross-run",
]);

function nowOf(options) {
	const value = options.now?.();
	return typeof value === "number" && Number.isFinite(value) ? value : Date.now();
}

function audit(options, category, outcome, detail) {
	const record = { category, outcome, detail: clipAuditDetail(detail) };
	if (typeof options.onAudit === "function") {
		options.onAudit(record);
		return;
	}
	writeAuditRecord(record, options.auditDir);
}

function requireNonEmptyString(value, name) {
	if (typeof value !== "string" || value === "") {
		throw new Error(`pptx_replace 缺少必填参数 ${name}（必须是非空字符串）`);
	}
	if (value.includes("\0")) throw new Error(`pptx_replace 的参数 ${name} 含 NUL 字符`);
	return value;
}

function normalizeParams(params) {
	if (typeof params !== "object" || params === null) {
		throw new Error("pptx_replace 的参数必须是对象（path + edits，或 path + slide/find/replace）");
	}
	const path = requireNonEmptyString(params.path, "path");
	const normalizeOne = (item, where) => {
		if (typeof item !== "object" || item === null || Array.isArray(item)) {
			throw new Error(`${where}必须是对象 { slide, find, replace }`);
		}
		const find = requireNonEmptyString(item.find, `${where}.find`);
		if (typeof item.replace !== "string") {
			throw new Error(`${where}缺少 replace（必须是字符串，允许为空）`);
		}
		if (item.replace.includes("\0")) throw new Error(`${where}的 replace 含 NUL 字符`);
		if (!Number.isInteger(item.slide) || item.slide < 1) {
			throw new Error(`${where}的 slide 必须是 >= 1 的整数（收到 ${String(item.slide)}；页码按演示顺序，从 1 开始）`);
		}
		return { slide: item.slide, find, replace: item.replace };
	};
	const hasEdits = params.edits !== void 0;
	const hasSingle = params.slide !== void 0 || params.find !== void 0 || params.replace !== void 0;
	if (hasEdits && hasSingle) {
		throw new Error("pptx_replace 的 edits 与单条参数（slide/find/replace）不能同时给出：多处用 edits，单条用 slide/find/replace");
	}
	if (hasEdits) {
		if (!Array.isArray(params.edits) || params.edits.length === 0) {
			throw new Error("pptx_replace 的 edits 必须是非空数组（至少一条 { slide, find, replace }）");
		}
		if (params.edits.length > PPTX_MAX_EDITS) {
			throw new Error(`pptx_replace 一次最多 ${PPTX_MAX_EDITS} 处替换（收到 ${params.edits.length} 处）`);
		}
		return { path, edits: params.edits.map((item, index) => normalizeOne(item, `edits[${index}]`)) };
	}
	return { path, edits: [normalizeOne(params, "参数")] };
}

function resolveTarget(cwd, rawPath) {
	const absPath = resolveInsideWorkspace(cwd, rawPath);
	if (absPath === undefined) {
		throw new Error(
			"pptx_replace 只能修改工作区内的文件：目标路径不在工作区内，或经符号链接指向了工作区外（空路径与含 NUL 的路径同样拒绝）。文件未修改。请改用工作区内的路径。",
		);
	}
	return absPath;
}

function statTarget(absPath) {
	if (extname(absPath).toLowerCase() !== PPTX_EXTENSION) {
		throw new Error(
			`pptx_replace 只接受 .pptx 文件（收到 ${extname(absPath) || "无扩展名"}）。.ppt 请先另存为 .pptx；文件未修改。`,
		);
	}
	let stats;
	try {
		stats = statSync(absPath);
	} catch (error) {
		const code = error !== null && typeof error === "object" ? error.code : undefined;
		if (code === "ENOENT") {
			throw new Error(`目标文件不存在：${absPath}。请确认路径来自工作区内的真实文件（不要凭记忆拼写）；文件未修改。`);
		}
		throw new Error(`读取目标文件信息失败（${error instanceof Error ? error.message : String(error)}）；文件未修改。`);
	}
	if (!stats.isFile()) throw new Error(`目标路径不是普通文件（可能是目录）：${absPath}；文件未修改。`);
	if (stats.size > PPTX_MAX_BYTES) {
		throw new Error(
			`目标文件超过 pptx_replace 的 ${Math.round(PPTX_MAX_BYTES / (1024 * 1024))} MiB 上限（${stats.size} 字节）；文件未修改。`,
		);
	}
	return stats;
}

function readTargetBytes(absPath) {
	try {
		return readFileSync(absPath);
	} catch (error) {
		throw new Error(`读取目标文件失败（${error instanceof Error ? error.message : String(error)}）；文件未修改。`);
	}
}

async function ensureRuntime(options) {
	const ensure = options.ensure ?? ensurePythonRuntime;
	const runtimeOptions = defaultPythonRuntimeOptions({
		engineDir: options.engineDir,
		homeDir: options.homeDir,
		platform: options.platform ?? process.platform,
	});
	const env = await ensure(runtimeOptions, defaultSpawn);
	if (env?.status !== "ready") {
		audit(options, "runtime", "failed", `pptx 替换运行时未就绪（${env?.phase ?? "unknown"}）：${env?.error ?? "未知原因"}`);
		throw new Error(
			`pptx 替换环境未就绪（${env?.phase ?? "unknown"}）：${env?.error ?? "未知原因"}\n请到「设置 → 内置运行时」安装后再试；修复前可以在 PowerPoint / WPS 里手动修改。文件未修改。`,
		);
	}
	return env;
}

function describeWriteFailure(error, name, where) {
	const message = error instanceof Error ? error.message : String(error);
	const code = typeof error?.code === "string" ? error.code : "unknown";
	if (SEMANTIC_CODES.has(code)) {
		return `${message}\n整次没有写入（${where}）。请先在 PowerPoint 里处理它（改输入 / 手动修改 / 确认页码），再重试。文件未修改。`;
	}
	return `${message}\n文件未修改（${where}）。可重试一次；反复失败请检查文件是否被 PowerPoint / WPS 占用、运行时是否正常。`;
}

function toolResult(payload) {
	return {
		content: [{ type: "text", text: JSON.stringify(payload) }],
		details: payload,
	};
}

/**
 * 注册 pptx_replace 工具。
 *
 * @param {object} options 与 createXlsxSetCellTool 同形：cwd / engineDir / homeDir /
 * getDocEditMode / getSessionId / docsDir / versionsDir / auditDir /
 * ensure / patch / run / onAudit / now。
 */
function createPptxReplaceTool(options) {
	const { cwd } = options;
	return (pi) => {
		pi.registerTool({
			name: PPTX_REPLACE_TOOL_NAME,
			label: "替换幻灯片文字",
			description:
				"替换已有 .pptx 中的文字，保留字体、颜色、字号与其余版式。一次可提交多处（edits，最多 20 条），也可只改一处（slide/find/replace）。slide 是演示顺序的页码（从 1 开始）；每处原文必须在该页内唯一命中：同格式的相邻文字块会自动合并定位，格式不同、被换行隔开、找不到或多处命中都会被拒绝并说明原因（请先在 PowerPoint 里手动修改）。修订模式开启时不会写盘，而是保存为一条待审建议，由用户在审阅台逐条勾选后接受或拒绝。",
			promptSnippet:
				"pptx_replace: 替换幻灯片里唯一命中的文字（path + edits 数组，或单条 slide/find/replace），保留版式；同格式跨 run 自动合并",
			promptGuidelines: [
				"只在用户明确要求修改**已有**幻灯片时使用；要重新生成整份演示稿请用相应的生成能力（那会丢原版式）。",
				"slide 是演示顺序（用户在 PowerPoint 里看到的页码），不是文件名；先用 read_document 确认文字确实在哪一页。",
				"原文要带足够上下文、确保这一页里只出现一次；被拒绝时按原因处理，不要换一个更短的原文硬试。",
				"修订模式开启时这一步不会写盘：告诉用户改动已存为待审建议，需要到审阅台接受后才生效。",
			],
			parameters: Type.Object({
				path: Type.String({ description: "要修改的 .pptx 文件路径（必须位于工作区内）。" }),
				edits: Type.Optional(
					Type.Array(
						Type.Object({
							slide: Type.Integer({ minimum: 1, description: "页码（演示顺序，从 1 开始）。" }),
							find: Type.String({ description: "要替换的原文（这一页内必须唯一）。" }),
							replace: Type.String({ description: "替换后的文字（可以为空）。" }),
						}),
						{ description: "一次替换多处（最多 20 条）；与 slide/find/replace 二选一。" },
					),
				),
				slide: Type.Optional(Type.Integer({ minimum: 1, description: "单条替换的页码；与 edits 二选一。" })),
				find: Type.Optional(Type.String({ description: "单条替换的原文；与 edits 二选一。" })),
				replace: Type.Optional(Type.String({ description: "单条替换后的文字；与 edits 二选一。" })),
			}),
			async execute(_toolCallId, params) {
				const input = normalizeParams(params);
				const absPath = resolveTarget(cwd, input.path);
				statTarget(absPath);
				const bytes = readTargetBytes(absPath);
				const baseSha256 = sha256Bytes(bytes);
				const sessionId = options.getSessionId?.() ?? "";
				const name = basename(absPath);

				/* ── 修订模式：只生成建议，不碰写回、不碰原文件 ─────────────── */
				if (options.getDocEditMode?.() === true) {
					/* 上下文只在前 5 条尝试；运行时未就绪或读取失败都如实留空。 */
					const edits = input.edits.map((edit) => ({ ...edit }));
					if (typeof options.getPythonStatus === "function") {
						let status;
						try {
							status = options.getPythonStatus();
						} catch {
							status = undefined;
						}
						if (status?.ready === true && typeof status.python === "string" && status.python !== "") {
							const inspect = options.inspect ?? inspectPptx;
							for (let index = 0; index < Math.min(5, edits.length); index += 1) {
								try {
									const context = await inspect(
										{
											python: status.python,
											engineDir: options.engineDir,
											inputPath: absPath,
											slide: edits[index].slide,
											find: edits[index].find,
										},
										options.run,
									);
									edits[index] = {
										...edits[index],
										context: {
											title: context.title,
											paragraph: context.paragraph,
											text: context.text,
											offset: context.offset,
											length: context.length,
										},
									};
								} catch {
									/* 上下文不可用：建议照常生成，不编造位置。 */
								}
							}
						}
					}
					let proposal;
					let saved;
					try {
						proposal = buildPptxProposal({
							absPath,
							baseSha256,
							edits,
							sessionId,
							toolName: PPTX_REPLACE_TOOL_NAME,
							at: nowOf(options),
						});
						saved = saveProposal(proposal, { dir: options.docsDir });
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						throw new Error(`生成待审建议失败（${message}）；文件未修改。如需直接改动，请让用户先关闭修订模式。`);
					}
					const count = proposal.edits.length;
					return toolResult({
						type: "pptx_replace_suggestion",
						id: saved.id,
						path: absPath,
						edits: proposal.edits,
						message:
							count === 1
								? `修订模式已开启：第 ${proposal.slide} 页的这一处替换已保存为待审建议，**文件尚未修改**。请告知用户到审阅台接受或拒绝，不要原样重试。`
								: `修订模式已开启：这 ${count} 处替换已保存为一条待审建议，**文件尚未修改**。请告知用户到审阅台逐条勾选后接受或拒绝，不要原样重试。`,
					});
				}

				/* ── 直接写回：哈希守卫 → 版本 → 引擎 → 审计 ─────────────────── */
				const env = await ensureRuntime(options);

				const currentBytes = readTargetBytes(absPath);
				if (sha256Bytes(currentBytes) !== baseSha256) {
					audit(options, "file", "failed", `pptx_replace 中止：原文在准备运行时期间发生变化（${name}），未写入`);
					throw new Error(
						"原文已变化：在准备演示稿运行时的过程中，这份文件被改动过。为避免覆盖这些改动，本次没有修改文件。请重新读取文件、确认页码与文字后再次调用。",
					);
				}

				const recordVersionFn = options.recordBinaryVersion ?? recordBinaryVersion;
				const recorded = recordVersionFn(
					{
						path: absPath,
						bytes: currentBytes,
						at: nowOf(options),
						sessionId,
						tool: PPTX_REPLACE_TOOL_NAME,
					},
					{ dir: options.versionsDir },
				);
				if (recorded?.recorded !== true) {
					const reason = versionFailureText(recorded, true);
					audit(options, "file", "failed", `pptx_replace 中止：写回前无法保存旧版本（${name}）：${reason}`);
					throw new Error(
						`无法在写回前保存旧版本（${reason}），为避免改坏之后退不回去，本次没有修改文件。可以改用修订模式（不写盘，先存为建议），或在 PowerPoint 里手动修改。`,
					);
				}

				const patch = options.patch ?? patchPptx;
				let result;
				try {
					result = await patch(
						{
							python: env.python,
							engineDir: options.engineDir,
							inputPath: absPath,
							outputPath: absPath,
							edits: input.edits.map(({ slide, find, replace }) => ({ slide, find, replace })),
						},
						options.run,
					);
				} catch (error) {
					const detail = error instanceof Error ? error.message : String(error);
					const code = typeof error?.code === "string" && error.code !== "" ? error.code : "unknown";
					audit(options, "file", "failed", `pptx_replace 失败（${name}，${code}）：${detail}`);
					const where = input.edits.length === 1 ? `第 ${input.edits[0].slide} 页` : `${input.edits.length} 处`;
					throw new Error(describeWriteFailure(error, name, where));
				}

				const slidesLabel = result.slides.map((value) => `第 ${value} 页`).join("、");
				audit(
					options,
					"file",
					"allowed",
					`pptx_replace：替换 ${name} 的 ${result.edits} 处文字（${slidesLabel}）`,
				);
				return toolResult({
					type: "pptx_replace_result",
					path: absPath,
					edits: result.edits,
					slides: result.slides,
					entries: result.entries,
					message: `已替换 ${result.edits} 处文字（${slidesLabel}），其余幻灯片与版式保持不变。改动前的旧版本已保存在文件历史里，可以回退。`,
				});
			},
		});
	};
}

export {
	PPTX_EXTENSION,
	PPTX_REPLACE_TOOL_NAME,
	createPptxReplaceTool,
	normalizeParams,
};
