/**
 * 跨文件批量修改的编排服务（#587）。
 *
 * 核心保证：**先全部校验、在临时副本上全部执行成功，再统一提交**。
 *
 * ```
 * 每个文件 copy -> 同目录 temp
 * 每个 temp 上执行引擎（任一失败 -> 删掉全部 temp，原文件从没被写过）
 * 全部成功后：给每个原文件记一版旧内容（失败 -> 同样全清）
 * 最后逐个 rename(temp -> 原文件)
 * ```
 *
 * 为什么不在原文件上直接改：三个引擎都支持 `--in --out`，让它们在独立副本上
 * 工作，原文件全程只读；失败批次里「改了一半」的情况因此不会发生。
 *
 * 本文件只做编排与纪律，不解析任何 Office 格式 —— 具体执行由 docx / xlsx /
 * pptx 引擎（通过注入的 patch 函数）完成，便于单测替换。
 */
import { createHash } from "node:crypto";
import { copyFileSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join } from "node:path";
import { clipAuditDetail, writeAuditRecord } from "./audit.js";
import { patchDocx } from "./docx-patch.js";
import { setXlsxCells } from "./xlsx-set-cell.js";
import { patchPptx } from "./pptx-patch.js";
import { resolveInsideWorkspace } from "./doc-edits.js";
import {
	DOCX_MAX_EDITS,
	OFFICE_BATCH_MAX_BYTES,
	OFFICE_BATCH_MAX_FILES,
	OFFICE_BATCH_MIN_FILES,
	PPTX_MAX_EDITS,
	TYPE_EXTENSIONS,
	XLSX_MAX_CELLS,
	OfficeBatchError,
	isPlainObject,
	normalizeOperation,
} from "./office-batch-spec.js";
import { recordBinaryVersion } from "./version-store.js";

function resolveTargets(cwd, paths, type, { trustedPaths = false } = {}) {
	if (!Array.isArray(paths)) throw new OfficeBatchError("bad-request", "批量修改的 paths 必须是数组");
	if (paths.length < OFFICE_BATCH_MIN_FILES || paths.length > OFFICE_BATCH_MAX_FILES) {
		throw new OfficeBatchError(
			"bad-request",
			`批量修改需要 ${OFFICE_BATCH_MIN_FILES}–${OFFICE_BATCH_MAX_FILES} 个文件（收到 ${paths.length} 个）`,
		);
	}
	const expected = TYPE_EXTENSIONS[type];
	const seen = new Set();
	const targets = [];
	for (let index = 0; index < paths.length; index += 1) {
		const raw = paths[index];
		if (typeof raw !== "string" || raw === "") {
			throw new OfficeBatchError("bad-request", `paths[${index}] 必须是非空字符串`, { fileIndex: index });
		}
		const absPath = trustedPaths ? raw : resolveInsideWorkspace(cwd, raw);
		if (trustedPaths && !isAbsolute(absPath)) {
			throw new OfficeBatchError("bad-request", `paths[${index}] 必须是绝对路径：${raw}`, { fileIndex: index });
		}
		if (absPath === undefined) {
			throw new OfficeBatchError(
				"bad-request",
				`paths[${index}] 不在工作区内（或经符号链接指向工作区外）：${raw}`,
				{ fileIndex: index },
			);
		}
		if (seen.has(absPath)) {
			throw new OfficeBatchError("bad-request", `paths 里有重复文件：${raw}`, { fileIndex: index, path: absPath });
		}
		seen.add(absPath);
		if (extname(absPath).toLowerCase() !== expected) {
			throw new OfficeBatchError(
				"bad-request",
				`${type} 只能处理 ${expected} 文件（第 ${index + 1} 个是 ${extname(absPath) || "无扩展名"}）`,
				{ fileIndex: index, path: absPath },
			);
		}
		let stats;
		try {
			stats = statSync(absPath);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			throw new OfficeBatchError("bad-request", `读取第 ${index + 1} 个文件失败：${detail}`, {
				fileIndex: index,
				path: absPath,
			});
		}
		if (!stats.isFile()) {
			throw new OfficeBatchError("bad-request", `第 ${index + 1} 个不是普通文件：${raw}`, { fileIndex: index, path: absPath });
		}
		if (stats.size > OFFICE_BATCH_MAX_BYTES) {
			throw new OfficeBatchError(
				"bad-request",
				`第 ${index + 1} 个文件超过 ${Math.round(OFFICE_BATCH_MAX_BYTES / (1024 * 1024))} MiB：${raw}`,
				{ fileIndex: index, path: absPath },
			);
		}
		targets.push({ path: absPath, name: basename(absPath) });
	}
	return targets;
}

function tempPathFor(path) {
	return join(dirname(path), `.${basename(path)}.zw-batch-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`);
}

function cleanup(paths) {
	for (const path of paths) {
		try {
			rmSync(path, { force: true });
		} catch {
			/* 清理失败不掩盖原始错误 */
		}
	}
}

function audit(options, outcome, detail) {
	const record = { category: "file", outcome, detail: clipAuditDetail(detail) };
	if (typeof options.onAudit === "function") options.onAudit(record);
	else writeAuditRecord(record, options.auditDir);
}

function nowOf(options) {
	const value = options.now?.();
	return typeof value === "number" && Number.isFinite(value) ? value : Date.now();
}

async function runDocxOnTemp(options, operation, temp) {
	const patch = options.patchDocx ?? patchDocx;
	for (const edit of operation.edits) {
		await patch(
			{
				python: options.python,
				engineDir: options.engineDirs.docx,
				inputPath: temp,
				outputPath: temp,
				find: edit.find,
				replace: edit.replace,
			},
			options.run,
		);
	}
}

async function runXlsxOnTemp(options, operation, temp) {
	const writeCells = options.setXlsxCells ?? setXlsxCells;
	await writeCells(
		{
			python: options.python,
			engineDir: options.engineDirs.xlsx,
			inputPath: temp,
			outputPath: temp,
			cells: operation.cells,
		},
		options.run,
	);
}

async function runPptxOnTemp(options, operation, temp) {
	const patch = options.patchPptx ?? patchPptx;
	await patch(
		{
			python: options.python,
			engineDir: options.engineDirs.pptx,
			inputPath: temp,
			outputPath: temp,
			edits: operation.edits,
		},
		options.run,
	);
}

const RUNNERS = {
	"docx-replace": runDocxOnTemp,
	"xlsx-set-cell": runXlsxOnTemp,
	"pptx-replace": runPptxOnTemp,
};

/**
 * 在多个文件上执行同一类修改；全部成功才提交。
 *
 * @returns {Promise<{count:number, type:string, files:{path:string,name:string}[]}>}
 */
async function applyOfficeBatch(request) {
	if (!isPlainObject(request)) throw new OfficeBatchError("bad-request", "批量修改的请求必须是对象");
	const options = request;
	const operation = normalizeOperation(options.operation);
	const targets = resolveTargets(options.cwd, options.paths, operation.type, {
		trustedPaths: options.trustedPaths === true,
	});
	const runner = RUNNERS[operation.type];
	if (typeof runner !== "function" || typeof options.python !== "string" || options.python === "") {
		throw new OfficeBatchError("bad-request", "批量修改缺少 Python 运行时或执行函数");
	}
	const engineDirs = options.engineDirs ?? {};
	for (const key of ["docx", "xlsx", "pptx"]) {
		if (typeof engineDirs[key] !== "string" || engineDirs[key] === "") {
			throw new OfficeBatchError("bad-request", `批量修改缺少 ${key} 引擎目录`);
		}
	}
	const record = options.recordBinaryVersion ?? recordBinaryVersion;

	/* 1) 读取原始字节（用于哈希守卫与版本），并在同目录建临时副本。 */
	const originals = [];
	const temps = [];
	try {
		for (let index = 0; index < targets.length; index += 1) {
			const target = targets[index];
			const bytes = readFileSync(target.path);
			const expected = options.expectedSha256?.[target.path];
			if (typeof expected === "string" && expected !== sha256(bytes)) {
				throw new OfficeBatchError("stale", `第 ${index + 1} 个文件原文已变化：${target.name}`, {
					fileIndex: index,
					path: target.path,
				});
			}
			originals.push({ ...target, bytes });
			const temp = tempPathFor(target.path);
			copyFileSync(target.path, temp);
			temps.push(temp);
		}
	} catch (error) {
		cleanup(temps);
		if (error instanceof OfficeBatchError) throw error;
		const detail = error instanceof Error ? error.message : String(error);
		throw new OfficeBatchError("bad-request", `准备批量修改失败：${detail}`);
	}

	/* 2) 在临时副本上逐个执行；任一失败全清。 */
	for (let index = 0; index < originals.length; index += 1) {
		try {
			await runner(options, operation, temps[index]);
		} catch (error) {
			cleanup(temps);
			const detail = error instanceof Error ? error.message : String(error);
			const code = typeof error?.code === "string" && error.code !== "" ? error.code : "file-failed";
			audit(options, "failed", `batch_edit 中止：第 ${index + 1} 个文件失败（${originals[index].name}，${code}）：${detail}`);
			throw new OfficeBatchError(
				"file-failed",
				`第 ${index + 1} 个文件（${originals[index].name}）失败：${detail}；整批未写入，所有文件未被修改。`,
				{ fileIndex: index, path: originals[index].path },
			);
		}
	}

	/* 3) 全部成功后才记版本；任一步失败同样全清。 */
	for (let index = 0; index < originals.length; index += 1) {
		const original = originals[index];
		let recorded;
		try {
			recorded = record(
				{
					path: original.path,
					bytes: original.bytes,
					at: nowOf(options),
					sessionId: options.sessionId ?? "",
					tool: "batch_edit",
				},
				{ dir: options.versionsDir },
			);
		} catch (error) {
			cleanup(temps);
			const detail = error instanceof Error ? error.message : String(error);
			audit(options, "failed", `batch_edit 中止：第 ${index + 1} 个文件无法保存旧版本（${original.name}）：${detail}`);
			throw new OfficeBatchError("version-failed", `第 ${index + 1} 个文件（${original.name}）无法保存旧版本：${detail}；整批未写入。`, {
				fileIndex: index,
				path: original.path,
			});
		}
		if (recorded?.recorded !== true) {
			cleanup(temps);
			const reason = recorded?.reason ?? "unknown";
			audit(options, "failed", `batch_edit 中止：第 ${index + 1} 个文件无法保存旧版本（${original.name}）：${reason}`);
			throw new OfficeBatchError("version-failed", `第 ${index + 1} 个文件（${original.name}）无法保存旧版本（${reason}）；整批未写入。`, {
				fileIndex: index,
				path: original.path,
			});
		}
	}

	/* 4) 统一 rename。此阶段若中途失败，已提交的文件保持新内容。 */
	const committed = [];
	for (let index = 0; index < originals.length; index += 1) {
		const original = originals[index];
		try {
			renameSync(temps[index], original.path);
		} catch (error) {
			cleanup(temps.slice(index));
			const detail = error instanceof Error ? error.message : String(error);
			audit(options, "failed", `batch_edit 提交阶段失败（${original.name}）：${detail}`);
			throw new OfficeBatchError(
				"commit-failed",
				`提交第 ${index + 1} 个文件（${original.name}）失败：${detail}。已提交 ${committed.length} 个文件；其余保持原样。`,
				{ fileIndex: index, path: original.path, committed },
			);
		}
		committed.push(original.path);
	}

	audit(options, "allowed", `batch_edit：${operation.type} 修改 ${originals.length} 个文件（${originals.map((item) => item.name).join("、")}）`);
	return {
		count: originals.length,
		type: operation.type,
		files: originals.map((item) => ({ path: item.path, name: item.name })),
	};
}

function sha256(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
}

export {
	DOCX_MAX_EDITS,
	OFFICE_BATCH_MAX_BYTES,
	OFFICE_BATCH_MAX_FILES,
	OFFICE_BATCH_MIN_FILES,
	PPTX_MAX_EDITS,
	XLSX_MAX_CELLS,
	OfficeBatchError,
	applyOfficeBatch,
	normalizeOperation,
	resolveTargets,
};
