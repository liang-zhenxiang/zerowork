/**
 * xlsx_set_cell（#515）：修改已有 .xlsx 里的**一个单元格**，保留样式与其余内容。
 *
 * 与 docx_replace 同一套纪律：
 *
 * - **修订模式开启**：不写盘，生成 `kind:"xlsx"` 的待审建议。旧值在运行时已就绪时
 *   通过引擎的只读 `--inspect` 读取（`oldReadable` 如实记录；读不到就标记不可读，
 *   不编造）。
 * - **修订模式关闭**：哈希守卫（ensure 后重读）→ `recordBinaryVersion` → 引擎写回
 *   → 审计。任一步失败都不改原文件。
 *
 * 边界：工作区内、`.xlsx`、普通文件、≤20 MiB；公式单元格、合并区域非锚点、
 * 缺失工作表 / 单元格由引擎拒绝并给出可读原因。
 */
import { readFileSync, statSync } from "node:fs";
import { basename, extname } from "node:path";
import { Type } from "typebox";
import { clipAuditDetail, writeAuditRecord } from "./audit.js";
import {
	buildXlsxProposal,
	resolveInsideWorkspace,
	saveProposal,
	sha256Bytes,
	versionFailureText,
	XLSX_MAX_BYTES,
} from "./doc-edits.js";
import { inspectXlsxCell, setXlsxCell } from "./xlsx-set-cell.js";
import { defaultPythonRuntimeOptions, defaultSpawn, ensurePythonRuntime } from "./runtimes.js";
import { recordBinaryVersion } from "./version-store.js";

/** 工具名；MUTATING 判定与 craft 白名单都靠它（改一处要同步三处）。 */
const XLSX_SET_CELL_TOOL_NAME = "xlsx_set_cell";

const XLSX_EXTENSION = ".xlsx";
const XLSX_CELL_RE = /^[A-Z]{1,3}[1-9][0-9]{0,6}$/;

/** 引擎错误码 → 收尾引导。语义拒绝（先改表格结构）与故障（可重试）分开说。 */
const SEMANTIC_CODES = new Set(["bad-input", "not-xlsx", "missing-sheet", "missing-cell", "formula-cell", "merged-cell"]);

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
		throw new Error(`xlsx_set_cell 缺少必填参数 ${name}（必须是非空字符串）`);
	}
	if (value.includes("\0")) throw new Error(`xlsx_set_cell 的参数 ${name} 含 NUL 字符`);
	return value;
}

function normalizeParams(params) {
	if (typeof params !== "object" || params === null) {
		throw new Error("xlsx_set_cell 的参数必须是对象（path / sheet / cell / value）");
	}
	const path = requireNonEmptyString(params.path, "path");
	const sheet = requireNonEmptyString(params.sheet, "sheet");
	const cell = requireNonEmptyString(params.cell, "cell").trim().toUpperCase();
	if (!XLSX_CELL_RE.test(cell)) {
		throw new Error(`单元格地址不合法：${params.cell}（形如 B2；不支持整列 / 区域写入）`);
	}
	if (typeof params.value !== "string" && typeof params.value !== "number") {
		throw new Error("xlsx_set_cell 的 value 必须是字符串或数字");
	}
	const value = String(params.value);
	const type = params.type === void 0 ? (typeof params.value === "number" ? "number" : "string") : params.type;
	if (type !== "string" && type !== "number") {
		throw new Error(`单元格类型只能是 string 或 number（收到 ${String(params.type)}）`);
	}
	if (type === "number") {
		const parsed = Number(value);
		if (!Number.isFinite(parsed)) throw new Error(`value 不是合法数字：${value}`);
	}
	return { path, sheet, cell, value, type };
}

function resolveTarget(cwd, rawPath) {
	const absPath = resolveInsideWorkspace(cwd, rawPath);
	if (absPath === undefined) {
		throw new Error(
			"xlsx_set_cell 只能修改工作区内的文件：目标路径不在工作区内，或经符号链接指向了工作区外（空路径与含 NUL 的路径同样拒绝）。文件未修改。请改用工作区内的路径。",
		);
	}
	return absPath;
}

function statTarget(absPath) {
	if (extname(absPath).toLowerCase() !== XLSX_EXTENSION) {
		throw new Error(
			`xlsx_set_cell 只接受 .xlsx 文件（收到 ${extname(absPath) || "无扩展名"}）。.xls 请先另存为 .xlsx；文件未修改。`,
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
			`目标文件超过 xlsx_set_cell 的 ${Math.round(XLSX_MAX_BYTES / (1024 * 1024))} MiB 上限（${stats.size} 字节）；文件未修改。`,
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
		audit(options, "runtime", "failed", `xlsx 写入运行时未就绪（${env?.phase ?? "unknown"}）：${env?.error ?? "未知原因"}`);
		throw new Error(
			`xlsx 写入环境未就绪（${env?.phase ?? "unknown"}）：${env?.error ?? "未知原因"}\n请到「设置 → 内置运行时」安装后再试；修复前可以在 Excel / WPS 里手动修改。文件未修改。`,
		);
	}
	return env;
}

/** 只读旧值：运行时未就绪或读取失败时返回「不可读」，不影响建议生成。 */
async function maybeOldValue(options, { absPath, sheet, cell }) {
	if (typeof options.getPythonStatus !== "function") return { old: "", oldReadable: false };
	let status;
	try {
		status = options.getPythonStatus();
	} catch {
		return { old: "", oldReadable: false };
	}
	if (status?.ready !== true || typeof status.python !== "string" || status.python === "") {
		return { old: "", oldReadable: false };
	}
	const inspect = options.inspect ?? inspectXlsxCell;
	try {
		const result = await inspect({ python: status.python, engineDir: options.engineDir, inputPath: absPath, sheet, cell }, options.run);
		return { old: typeof result.old === "string" ? result.old : "", oldReadable: true };
	} catch {
		return { old: "", oldReadable: false };
	}
}

function describeWriteFailure(error, name, sheet, cell) {
	const message = error instanceof Error ? error.message : String(error);
	const code = typeof error?.code === "string" ? error.code : "unknown";
	if (SEMANTIC_CODES.has(code)) {
		return `${message}\n这一处没有写入（${name} ${sheet}!${cell}）。请先在 Excel 里处理它（取消合并 / 改数据源 / 选对单元格），再重试。文件未修改。`;
	}
	return `${message}\n文件未修改（${name} ${sheet}!${cell}）。可重试一次；反复失败请检查文件是否被 Excel / WPS 占用、运行时是否正常。`;
}

function toolResult(payload) {
	return {
		content: [{ type: "text", text: JSON.stringify(payload) }],
		details: payload,
	};
}

/**
 * 注册 xlsx_set_cell 工具。
 *
 * @param {object} options 与 createDocxReplaceTool 同形：cwd / engineDir / homeDir /
 * getDocEditMode / getSessionId / getPythonStatus / docsDir / versionsDir / auditDir /
 * ensure / inspect / setCell / run / onAudit / now。
 */
function createXlsxSetCellTool(options) {
	const { cwd } = options;
	return (pi) => {
		pi.registerTool({
			name: XLSX_SET_CELL_TOOL_NAME,
			label: "修改表格单元格",
			description:
				"修改已有 .xlsx 的**一个单元格**（工作表 + 地址 + 值），保留样式与其余内容。只支持字符串与数字：公式单元格、合并区域里不是左上角的单元格、不存在的工作表 / 单元格都会被拒绝并说明原因（请先在 Excel 里处理，不要改用其它脚本直接改压缩包）。写入前先用 read_document 或工具回执确认单元格与旧值。修订模式开启时不会写盘，而是保存为待审建议，由用户在审阅台接受或拒绝。",
			promptSnippet:
				"xlsx_set_cell: 修改 .xlsx 的一个单元格（path + sheet + cell + value），保留样式；公式 / 合并区域非锚点会被拒绝",
			promptGuidelines: [
				"只在用户明确要求修改**已有**表格时使用；要重新生成整表用相应生成工具（那会丢原样式）。",
				"cell 必须是单个地址（如 B2），不支持区域 / 整列；sheet 名称要与 Excel 里显示的一致。",
				"修订模式开启时这一步不会写盘：告诉用户改动已存为待审建议，需要到审阅台接受后才生效。",
			],
			parameters: Type.Object({
				path: Type.String({ description: "要修改的 .xlsx 文件路径（必须位于工作区内）。" }),
				sheet: Type.String({ description: "工作表名称，与 Excel 标签上显示的一致。" }),
				cell: Type.String({ description: "单元格地址，如 B2（大写字母 + 行号，单个单元格）。" }),
				value: Type.Union([Type.String(), Type.Number()], { description: "要写入的值：文本或数字。" }),
				type: Type.Optional(
					Type.Union([Type.Literal("string"), Type.Literal("number")], {
						description: "值的类型；省略时按 value 的类型推断。",
					}),
				),
			}),
			async execute(_toolCallId, params) {
				const input = normalizeParams(params);
				const absPath = resolveTarget(cwd, input.path);
				statTarget(absPath);
				const bytes = readTargetBytes(absPath);
				const baseSha256 = sha256Bytes(bytes);
				const sessionId = options.getSessionId?.() ?? "";
				const name = basename(absPath);

				/* ── 修订模式：只生成建议，不碰运行时、不碰原文件 ───────────── */
				if (options.getDocEditMode?.() === true) {
					const { old, oldReadable } = await maybeOldValue(options, {
						absPath,
						sheet: input.sheet,
						cell: input.cell,
					});
					let proposal;
					let saved;
					try {
						proposal = buildXlsxProposal({
							absPath,
							baseSha256,
							sheet: input.sheet,
							cell: input.cell,
							value: input.value,
							type: input.type,
							old,
							oldReadable,
							sessionId,
							toolName: XLSX_SET_CELL_TOOL_NAME,
							at: nowOf(options),
						});
						saved = saveProposal(proposal, { dir: options.docsDir });
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						throw new Error(`生成待审建议失败（${message}）；文件未修改。如需直接改动，请让用户先关闭修订模式。`);
					}
					return toolResult({
						type: "xlsx_set_cell_suggestion",
						id: saved.id,
						path: absPath,
						sheet: proposal.sheet,
						cell: proposal.cell,
						old: proposal.old,
						oldReadable: proposal.oldReadable,
						value: proposal.value,
						valueType: proposal.type,
						message:
							"修订模式已开启：这次修改已保存为待审建议，**文件尚未修改**。请告知用户到审阅台接受或拒绝，不要原样重试。",
					});
				}

				/* ── 直接写回：哈希守卫 → 版本 → 引擎 → 审计 ─────────────────── */
				const env = await ensureRuntime(options);

				const currentBytes = readTargetBytes(absPath);
				if (sha256Bytes(currentBytes) !== baseSha256) {
					audit(options, "file", "failed", `xlsx_set_cell 中止：原文在准备运行时期间发生变化（${name}），未写入`);
					throw new Error(
						"原文已变化：在准备表格运行时的过程中，这份文件被改动过。为避免覆盖这些改动，本次没有修改文件。请重新读取文件、确认单元格后再次调用。",
					);
				}

				const recordVersionFn = options.recordBinaryVersion ?? recordBinaryVersion;
				const recorded = recordVersionFn(
					{
						path: absPath,
						bytes: currentBytes,
						at: nowOf(options),
						sessionId,
						tool: XLSX_SET_CELL_TOOL_NAME,
					},
					{ dir: options.versionsDir },
				);
				if (recorded?.recorded !== true) {
					const reason = versionFailureText(recorded, true);
					audit(options, "file", "failed", `xlsx_set_cell 中止：写回前无法保存旧版本（${name}）：${reason}`);
					throw new Error(
						`无法在写回前保存旧版本（${reason}），为避免改坏之后退不回去，本次没有修改文件。可以改用修订模式（不写盘，先存为建议），或在 Excel 里手动修改。`,
					);
				}

				const writeCell = options.setCell ?? setXlsxCell;
				let result;
				try {
					result = await writeCell(
						{
							python: env.python,
							engineDir: options.engineDir,
							inputPath: absPath,
							outputPath: absPath,
							sheet: input.sheet,
							cell: input.cell,
							value: input.value,
							type: input.type,
						},
						options.run,
					);
				} catch (error) {
					const detail = error instanceof Error ? error.message : String(error);
					const code = typeof error?.code === "string" && error.code !== "" ? error.code : "unknown";
					audit(options, "file", "failed", `xlsx_set_cell 失败（${name} ${input.sheet}!${input.cell}，${code}）：${detail}`);
					throw new Error(describeWriteFailure(error, name, input.sheet, input.cell));
				}

				audit(
					options,
					"file",
					"allowed",
					`xlsx_set_cell：修改 ${name} 的 ${input.sheet}!${input.cell}（旧值${describeOldValue(result.old)}）`,
				);
				return toolResult({
					type: "xlsx_set_cell_result",
					path: absPath,
					sheet: result.sheet,
					cell: result.cell,
					old: result.old,
					value: result.value,
					entries: result.entries,
					message: "已修改单元格；改动前的旧版本已保存在文件历史里，可以回退。",
				});
			},
		});
	};
}

/** 审计里只说「有没有读到旧值」，不记内容。 */
function describeOldValue(old) {
	return typeof old === "string" && old !== "" ? "已读" : "未读";
}

export {
	XLSX_CELL_RE,
	XLSX_EXTENSION,
	XLSX_SET_CELL_TOOL_NAME,
	createXlsxSetCellTool,
	normalizeParams,
};
