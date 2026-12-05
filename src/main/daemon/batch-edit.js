/**
 * batch_edit（#588）：对**多个文件**执行同一类修改。
 *
 * 与单文件工具同一套纪律：
 * - 修订模式：不写盘，生成一条 `kind:"office-batch"` 建议（文件清单 + operation），
 *   由用户在审阅台整体接受或拒绝；
 * - 直接写回：哈希守卫（全部文件）→ 批量服务（暂存副本、逐文件版本、统一提交）。
 *
 * 服务保证：任一文件失败时整批不写，原文件一个字节不动。见 office-batch.js。
 */
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { Type } from "typebox";
import { buildOfficeBatchProposal, saveProposal, sha256Bytes } from "./doc-edits.js";
import { applyOfficeBatch, resolveTargets } from "./office-batch.js";
import { normalizeOperation } from "./office-batch-spec.js";
import { defaultPythonRuntimeOptions, defaultSpawn, ensurePythonRuntime } from "./runtimes.js";
import { recordBinaryVersion } from "./version-store.js";

const BATCH_EDIT_TOOL_NAME = "batch_edit";

function nowOf(options) {
	const value = options.now?.();
	return typeof value === "number" && Number.isFinite(value) ? value : Date.now();
}

function normalizeParams(params) {
	if (typeof params !== "object" || params === null) {
		throw new Error("batch_edit 的参数必须是对象（paths 与 operation）");
	}
	const paths = params.paths;
	if (!Array.isArray(paths) || paths.length < 2 || paths.length > 50) {
		throw new Error(`batch_edit 的 paths 必须是 2–50 个文件路径（收到 ${Array.isArray(paths) ? paths.length : "非数组"}）`);
	}
	for (const [index, path] of paths.entries()) {
		if (typeof path !== "string" || path === "") {
			throw new Error(`batch_edit 的 paths[${index}] 必须是非空字符串`);
		}
	}
	return { paths, operation: normalizeOperation(params.operation) };
}

async function ensureRuntime(options) {
	const ensure = options.ensure ?? ensurePythonRuntime;
	const runtimeOptions = defaultPythonRuntimeOptions({
		engineDir: options.engineDirs.docx,
		homeDir: options.homeDir,
		platform: options.platform ?? process.platform,
	});
	const env = await ensure(runtimeOptions, defaultSpawn);
	if (env?.status !== "ready") {
		throw new Error(
			`批量修改环境未就绪（${env?.phase ?? "unknown"}）：${env?.error ?? "未知原因"}\n请到「设置 → 内置运行时」安装后再试。所有文件未修改。`,
		);
	}
	return env;
}

function toolResult(payload) {
	return { content: [{ type: "text", text: JSON.stringify(payload) }], details: payload };
}

function summarizeOperation(operation) {
	if (operation.type === "xlsx-set-cell") return `xlsx 改 ${operation.cells.length} 个单元格`;
	if (operation.type === "pptx-replace") return `pptx 替换 ${operation.edits.length} 处`;
	return `docx 替换 ${operation.edits.length} 处`;
}

/**
 * 注册 batch_edit 工具。
 *
 * @param {object} options cwd / engineDirs / homeDir / getDocEditMode / getSessionId /
 * docsDir / versionsDir / auditDir / ensure / run / now。
 */
function createBatchEditTool(options) {
	const { cwd } = options;
	return (pi) => {
		pi.registerTool({
			name: BATCH_EDIT_TOOL_NAME,
			label: "批量修改Office文件",
			description:
				"对工作区内**多个同类 Office 文件**执行同一类修改（2–50 个）：docx 文本替换、xlsx 单元格改值、或 pptx 文本替换。全部文件先校验、在临时副本上全部执行成功后才统一写回；任一文件失败则整批不写，所有文件保持原样。修订模式开启时不会写盘，而是保存为一条待审的批量建议，由用户在审阅台整体接受或拒绝。",
			promptSnippet:
				"batch_edit: 对 2–50 个同类文件批量执行同一操作（docx 替换 / xlsx 改值 / pptx 替换）；全部成功才写，任一失败整批不动",
			promptGuidelines: [
				"只在用户明确要求**多个文件做同一件事**时使用；单文件请用对应工具。",
				"一次调用只能有一种操作类型；docx 文件配 docx-replace、xlsx 配 xlsx-set-cell、pptx 配 pptx-replace，不能混合。",
				"路径必须都在工作区内；先确认每个文件都存在且类型一致，不要凭记忆拼路径。",
				"修订模式开启时这一步不会写盘：告诉用户改动已存为一条批量建议，需要到审阅台整体接受后才生效。",
			],
			parameters: Type.Object({
				paths: Type.Array(Type.String({ description: "工作区内的文件路径（2–50 个，同一类型）。" }), {
					minItems: 2,
					maxItems: 50,
					description: "要批量修改的文件。",
				}),
				operation: Type.Union([
					Type.Object({
						type: Type.Literal("docx-replace"),
						edits: Type.Array(
							Type.Object({
								find: Type.String({ description: "要替换的原文。" }),
								replace: Type.String({ description: "替换后的文字。" }),
							}),
							{ description: "1–50 处替换，对每个文件执行同一组。" },
						),
					}),
					Type.Object({
						type: Type.Literal("xlsx-set-cell"),
						cells: Type.Array(
							Type.Object({
								sheet: Type.String({ description: "工作表名称。" }),
								cell: Type.String({ description: "单元格地址，如 B2。" }),
								value: Type.Union([Type.String(), Type.Number()], { description: "要写入的值。" }),
								type: Type.Optional(Type.Union([Type.Literal("string"), Type.Literal("number")])),
							}),
							{ description: "1–100 个单元格，对每个文件执行同一组。" },
						),
					}),
					Type.Object({
						type: Type.Literal("pptx-replace"),
						edits: Type.Array(
							Type.Object({
								slide: Type.Integer({ minimum: 1, description: "页码（演示顺序）。" }),
								find: Type.String({ description: "要替换的原文。" }),
								replace: Type.String({ description: "替换后的文字。" }),
							}),
							{ description: "1–20 处替换，对每个文件执行同一组。" },
						),
					}),
				]),
			}),
			async execute(_toolCallId, params) {
				const input = normalizeParams(params);
				const targets = resolveTargets(cwd, input.paths, input.operation.type);
				const files = targets.map((target) => ({
					path: target.path,
					baseSha256: sha256Bytes(readFileSync(target.path)),
				}));
				const sessionId = options.getSessionId?.() ?? "";

				/* ── 修订模式：只生成建议，不碰运行时、不碰原文件 ───────────── */
				if (options.getDocEditMode?.() === true) {
					let proposal;
					let saved;
					try {
						proposal = buildOfficeBatchProposal({
							files,
							operation: input.operation,
							sessionId,
							toolName: BATCH_EDIT_TOOL_NAME,
							at: nowOf(options),
						});
						saved = (options.saveProposal ?? saveProposal)(proposal, { dir: options.docsDir });
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						throw new Error(`生成批量建议失败（${message}）；所有文件未修改。`);
					}
					return toolResult({
						type: "office_batch_suggestion",
						id: saved.id,
						files: proposal.files.map((file) => ({ path: file.path, name: basename(file.path) })),
						operation: proposal.operation,
						message: `修订模式已开启：对 ${proposal.files.length} 个文件的批量修改已保存为一条待审建议，**所有文件尚未修改**。请告知用户到审阅台整体接受或拒绝，不要原样重试。`,
					});
				}

				/* ── 直接写回：哈希守卫 + 批量服务 ───────────────────────────── */
				const env = await ensureRuntime(options);
				const expectedSha256 = Object.fromEntries(files.map((file) => [file.path, file.baseSha256]));
				const applyBatch = options.applyBatch ?? applyOfficeBatch;
				let result;
				try {
					result = await applyBatch(
						{
							cwd,
							paths: input.paths,
							operation: input.operation,
							python: env.python,
							engineDirs: options.engineDirs,
							versionsDir: options.versionsDir,
							auditDir: options.auditDir,
							sessionId,
							expectedSha256,
							recordBinaryVersion: options.recordBinaryVersion ?? recordBinaryVersion,
							run: options.run,
							now: options.now,
							onAudit: options.onAudit,
						},
					);
				} catch (error) {
					const detail = error instanceof Error ? error.message : String(error);
					throw new Error(`${detail}`);
				}
				return toolResult({
					type: "office_batch_result",
					count: result.count,
					operationType: result.type,
					files: result.files,
					message: `已${summarizeOperation(input.operation)}：共修改 ${result.count} 个文件；每个文件改动前的版本都已保存，可逐个回退。`,
				});
			},
		});
	};
}

export { BATCH_EDIT_TOOL_NAME, createBatchEditTool, normalizeParams, summarizeOperation };
