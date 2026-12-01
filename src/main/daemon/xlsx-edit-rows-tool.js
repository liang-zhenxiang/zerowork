/**
 * xlsx_edit_rows（#541）：在已有 .xlsx 里**插入 / 删除一整行**，保留样式与其余内容。
 *
 * 与 xlsx_set_cell 同一套纪律：
 *
 * - **修订模式开启**：不写盘，生成 `kind:"xlsx"`、带 `op` 的待审建议；由用户在
 *   审阅台接受后才真正改文件。
 * - **修订模式关闭**：哈希守卫（ensure 前后各读一次）→ `recordBinaryVersion`
 *   → 引擎写回 → 审计。任一步失败都不改原文件。
 *
 * 边界（引擎的「受控 v1」）：只处理结构简单的表。公式、合并单元格、条件格式、
 * 数据验证、自动筛选、表格对象、绘图 / 图片锚点、超链接、分页符、冻结窗格
 * 出现任一即**拒绝并说明原因** —— 这些引用会随行列平移而错位，而本工具不做
 * 公式重算与锚点重排。宁可不做，也不留下静默错位。
 */
import { readFileSync, statSync } from "node:fs";
import { basename, extname } from "node:path";
import { Type } from "typebox";
import { clipAuditDetail, writeAuditRecord } from "./audit.js";
import {
	buildXlsxRowProposal,
	resolveInsideWorkspace,
	saveProposal,
	sha256Bytes,
	versionFailureText,
	XLSX_MAX_BYTES,
	XLSX_OP_DELETE,
	XLSX_OP_INSERT,
} from "./doc-edits.js";
import { editXlsxRows } from "./xlsx-edit-rows.js";
import { defaultPythonRuntimeOptions, defaultSpawn, ensurePythonRuntime } from "./runtimes.js";
import { recordBinaryVersion } from "./version-store.js";

/** 工具名；MUTATING 判定与 craft 白名单都靠它（改一处要同步三处）。 */
const XLSX_EDIT_ROWS_TOOL_NAME = "xlsx_edit_rows";

const XLSX_EXTENSION = ".xlsx";

/**
 * 语义拒绝（让用户去 Excel 里处理）与故障（可重试）分开说。
 * `unsupported-structure` 是**产品决定**，不是偶发失败 —— 不要建议重试。
 */
const SEMANTIC_CODES = new Set([
	"bad-request",
	"bad-input",
	"not-xlsx",
	"missing-sheet",
	"missing-row",
	"unsupported-structure",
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
		throw new Error(`xlsx_edit_rows 缺少必填参数 ${name}（必须是非空字符串）`);
	}
	if (value.includes("\0")) throw new Error(`xlsx_edit_rows 的参数 ${name} 含 NUL 字符`);
	return value;
}

function normalizeParams(params) {
	if (typeof params !== "object" || params === null) {
		throw new Error("xlsx_edit_rows 的参数必须是对象（path / sheet / action / row）");
	}
	const path = requireNonEmptyString(params.path, "path");
	const sheet = requireNonEmptyString(params.sheet, "sheet").trim();
	if (sheet === "") throw new Error("xlsx_edit_rows 的 sheet 不能是空白字符串");
	if (params.action !== "insert" && params.action !== "delete") {
		throw new Error(
			`xlsx_edit_rows 的 action 只能是 insert（在指定行前插入）或 delete（删除指定行），收到 ${String(params.action)}`,
		);
	}
	if (!Number.isInteger(params.row) || params.row < 1) {
		throw new Error(`xlsx_edit_rows 的 row 必须是 >= 1 的整数（收到 ${String(params.row)}；行号从 1 开始）`);
	}
	return { path, sheet, action: params.action, row: params.row };
}

function resolveTarget(cwd, rawPath) {
	const absPath = resolveInsideWorkspace(cwd, rawPath);
	if (absPath === undefined) {
		throw new Error(
			"xlsx_edit_rows 只能修改工作区内的文件：目标路径不在工作区内，或经符号链接指向了工作区外（空路径与含 NUL 的路径同样拒绝）。文件未修改。请改用工作区内的路径。",
		);
	}
	return absPath;
}

function statTarget(absPath) {
	if (extname(absPath).toLowerCase() !== XLSX_EXTENSION) {
		throw new Error(
			`xlsx_edit_rows 只接受 .xlsx 文件（收到 ${extname(absPath) || "无扩展名"}）。.xls 请先另存为 .xlsx；文件未修改。`,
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
	if (stats.size > XLSX_MAX_BYTES) {
		throw new Error(
			`目标文件超过 xlsx_edit_rows 的 ${Math.round(XLSX_MAX_BYTES / (1024 * 1024))} MiB 上限（${stats.size} 字节）；文件未修改。`,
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
		audit(options, "runtime", "failed", `xlsx 行编辑运行时未就绪（${env?.phase ?? "unknown"}）：${env?.error ?? "未知原因"}`);
		throw new Error(
			`xlsx 行编辑环境未就绪（${env?.phase ?? "unknown"}）：${env?.error ?? "未知原因"}\n请到「设置 → 内置运行时」安装后再试；修复前可以在 Excel / WPS 里手动插入或删除行。文件未修改。`,
		);
	}
	return env;
}

function actionLabel(action, row) {
	return action === "insert" ? `在第 ${row} 行前插入一行` : `删除第 ${row} 行`;
}

function describeWriteFailure(error, name, sheet, action, row) {
	const message = error instanceof Error ? error.message : String(error);
	const code = typeof error?.code === "string" ? error.code : "unknown";
	const where = `${name} / ${sheet}（${actionLabel(action, row)}）`;
	if (SEMANTIC_CODES.has(code)) {
		return `${message}\n整次没有写入（${where}）。请先在 Excel 里处理它（公式 / 合并 / 图表等结构、或确认行号），再重试。文件未修改。`;
	}
	return `${message}\n文件未修改（${where}）。可重试一次；反复失败请检查文件是否被 Excel / WPS 占用、运行时是否正常。`;
}

function toolResult(payload) {
	return {
		content: [{ type: "text", text: JSON.stringify(payload) }],
		details: payload,
	};
}

/**
 * 注册 xlsx_edit_rows 工具。
 *
 * @param {object} options 与 createXlsxSetCellTool 同形：cwd / engineDir / homeDir /
 * getDocEditMode / getSessionId / docsDir / versionsDir / auditDir /
 * ensure / editRows / run / onAudit / now。
 */
function createXlsxEditRowsTool(options) {
	const { cwd } = options;
	return (pi) => {
		pi.registerTool({
			name: XLSX_EDIT_ROWS_TOOL_NAME,
			label: "插入/删除表格行",
			description:
				"在已有 .xlsx 的**一张工作表**里插入或删除**一整行**（sheet + action + row，行号从 1 开始；insert = 在指定行前插入空行），后续行号与单元格引用会一起平移，并更新表格范围。只处理结构简单的表：表里有公式、合并单元格、条件格式、数据验证、自动筛选、表格对象、图表 / 图片、超链接、分页符或冻结窗格时会被拒绝并说明原因（请先在 Excel 里完成这一步，不要改用其它脚本直接改压缩包）。修订模式开启时不会写盘，而是保存为待审建议。",
			promptSnippet:
				"xlsx_edit_rows: 在 .xlsx 里插入/删除一整行（path/sheet/action/row），后续引用自动平移；结构复杂的表整体拒绝",
			promptGuidelines: [
				"只在用户明确要求插入或删除**整行**时使用；改单元格值用 xlsx_set_cell。",
				"insert 是「在 row 这一行之前插入」：要在第 5 行前插入就传 row=5；追加到末尾传「现有行数 + 1」。",
				"先确认工作表的真实行号（例如先用 read_document 看一眼），不要按数据条数猜；被拒绝时按原因回退，不要换个行号硬试。",
				"修订模式开启时这一步不会写盘：告诉用户改动已存为待审建议，需要到审阅台接受后才生效。",
			],
			parameters: Type.Object({
				path: Type.String({ description: "要修改的 .xlsx 文件路径（必须位于工作区内）。" }),
				sheet: Type.String({ description: "工作表名称（与 Excel 里显示的一致）。" }),
				action: Type.Union([Type.Literal("insert"), Type.Literal("delete")], {
					description: "insert = 在指定行前插入一行；delete = 删除指定行。",
				}),
				row: Type.Integer({ minimum: 1, description: "行号（从 1 开始）。" }),
			}),
			async execute(_toolCallId, params) {
				const input = normalizeParams(params);
				const absPath = resolveTarget(cwd, input.path);
				statTarget(absPath);
				const bytes = readTargetBytes(absPath);
				const baseSha256 = sha256Bytes(bytes);
				const sessionId = options.getSessionId?.() ?? "";
				const name = basename(absPath);
				const label = actionLabel(input.action, input.row);

				/* ── 修订模式：只生成建议，不碰运行时、不碰原文件 ───────────── */
				if (options.getDocEditMode?.() === true) {
					let proposal;
					let saved;
					try {
						proposal = buildXlsxRowProposal({
							absPath,
							baseSha256,
							op: input.action === "insert" ? XLSX_OP_INSERT : XLSX_OP_DELETE,
							sheet: input.sheet,
							row: input.row,
							sessionId,
							toolName: XLSX_EDIT_ROWS_TOOL_NAME,
							at: nowOf(options),
						});
						saved = saveProposal(proposal, { dir: options.docsDir });
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						throw new Error(`生成待审建议失败（${message}）；文件未修改。如需直接改动，请让用户先关闭修订模式。`);
					}
					return toolResult({
						type: "xlsx_edit_rows_suggestion",
						id: saved.id,
						path: absPath,
						op: proposal.op,
						sheet: proposal.sheet,
						row: proposal.row,
						message: `修订模式已开启：${label}（${name} / ${input.sheet}）已保存为待审建议，**文件尚未修改**。请告知用户到审阅台接受或拒绝，不要原样重试。`,
					});
				}

				/* ── 直接写回：哈希守卫 → 版本 → 引擎 → 审计 ─────────────────── */
				const env = await ensureRuntime(options);

				const currentBytes = readTargetBytes(absPath);
				if (sha256Bytes(currentBytes) !== baseSha256) {
					audit(options, "file", "failed", `xlsx_edit_rows 中止：原文在准备运行时期间发生变化（${name}），未写入`);
					throw new Error(
						"原文已变化：在准备表格运行时的过程中，这份文件被改动过。为避免覆盖这些改动，本次没有修改文件。请重新读取文件、确认行号后再次调用。",
					);
				}

				const recordVersionFn = options.recordBinaryVersion ?? recordBinaryVersion;
				const recorded = recordVersionFn(
					{
						path: absPath,
						bytes: currentBytes,
						at: nowOf(options),
						sessionId,
						tool: XLSX_EDIT_ROWS_TOOL_NAME,
					},
					{ dir: options.versionsDir },
				);
				if (recorded?.recorded !== true) {
					const reason = versionFailureText(recorded, true);
					audit(options, "file", "failed", `xlsx_edit_rows 中止：写回前无法保存旧版本（${name}）：${reason}`);
					throw new Error(
						`无法在写回前保存旧版本（${reason}），为避免改坏之后退不回去，本次没有修改文件。可以改用修订模式（不写盘，先存为建议），或在 Excel 里手动修改。`,
					);
				}

				const writeRows = options.editRows ?? editXlsxRows;
				let result;
				try {
					result = await writeRows(
						{
							python: env.python,
							engineDir: options.engineDir,
							inputPath: absPath,
							outputPath: absPath,
							sheet: input.sheet,
							action: input.action,
							row: input.row,
						},
						options.run,
					);
				} catch (error) {
					const detail = error instanceof Error ? error.message : String(error);
					const code = typeof error?.code === "string" && error.code !== "" ? error.code : "unknown";
					audit(options, "file", "failed", `xlsx_edit_rows 失败（${name}，${code}）：${detail}`);
					throw new Error(describeWriteFailure(error, name, input.sheet, input.action, input.row));
				}

				audit(
					options,
					"file",
					"allowed",
					`xlsx_edit_rows：${label}（${name} / ${input.sheet}，行数 ${result.rowsBefore} → ${result.rowsAfter}）`,
				);
				return toolResult({
					type: "xlsx_edit_rows_result",
					path: absPath,
					op: input.action === "insert" ? XLSX_OP_INSERT : XLSX_OP_DELETE,
					sheet: result.sheet,
					row: result.row,
					rowsBefore: result.rowsBefore,
					rowsAfter: result.rowsAfter,
					entries: result.entries,
					message: `已${label}（${name} / ${input.sheet}）：行数 ${result.rowsBefore} → ${result.rowsAfter}，后续行号与单元格引用已平移。改动前的旧版本已保存在文件历史里，可以回退。`,
				});
			},
		});
	};
}

export {
	XLSX_EDIT_ROWS_TOOL_NAME,
	XLSX_EXTENSION,
	createXlsxEditRowsTool,
	normalizeParams,
};
