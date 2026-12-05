/**
 * 跨文件批量修改的共享契约（#588）：常量、错误类型与 operation 归一化。
 *
 * 单独拆出来是为了让 `doc-edits.js`（建议的 build / parse / 新鲜度）与
 * `office-batch.js`（执行服务）共用同一套校验，同时避免两个模块互相 import
 * 形成环。
 */

const OFFICE_BATCH_MAX_FILES = 50;
const OFFICE_BATCH_MIN_FILES = 2;
const OFFICE_BATCH_MAX_BYTES = 20 * 1024 * 1024;

/** 每种操作对应的扩展名。 */
const TYPE_EXTENSIONS = {
	"docx-replace": ".docx",
	"xlsx-set-cell": ".xlsx",
	"pptx-replace": ".pptx",
};

const DOCX_MAX_EDITS = 50;
const XLSX_MAX_CELLS = 100;
const PPTX_MAX_EDITS = 20;

class OfficeBatchError extends Error {
	constructor(code, message, { fileIndex, path, committed } = {}) {
		super(message);
		this.name = "OfficeBatchError";
		this.code = code;
		this.fileIndex = fileIndex;
		this.path = path;
		this.committed = committed;
	}
}

function isPlainObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeOperation(raw) {
	if (!isPlainObject(raw)) {
		throw new OfficeBatchError("bad-request", "批量操作缺少 operation（必须是对象）");
	}
	const type = raw.type;
	if (!Object.prototype.hasOwnProperty.call(TYPE_EXTENSIONS, type)) {
		throw new OfficeBatchError(
			"bad-request",
			`批量操作的类型只能是 ${Object.keys(TYPE_EXTENSIONS).join(" / ")}（收到 ${String(type)}）`,
		);
	}
	if (type === "xlsx-set-cell") {
		if (!Array.isArray(raw.cells) || raw.cells.length === 0 || raw.cells.length > XLSX_MAX_CELLS) {
			throw new OfficeBatchError("bad-request", `xlsx 批量操作需要 1–${XLSX_MAX_CELLS} 条 cells`);
		}
		const cells = raw.cells.map((item, index) => {
			if (!isPlainObject(item)) throw new OfficeBatchError("bad-request", `cells[${index}] 必须是对象`);
			if (typeof item.sheet !== "string" || item.sheet === "") {
				throw new OfficeBatchError("bad-request", `cells[${index}].sheet 必须是非空字符串`);
			}
			if (typeof item.cell !== "string" || item.cell === "") {
				throw new OfficeBatchError("bad-request", `cells[${index}].cell 必须是非空字符串`);
			}
			if (typeof item.value !== "string" && typeof item.value !== "number") {
				throw new OfficeBatchError("bad-request", `cells[${index}].value 必须是字符串或数字`);
			}
			const cellType = item.type === void 0 ? (typeof item.value === "number" ? "number" : "string") : item.type;
			if (cellType !== "string" && cellType !== "number") {
				throw new OfficeBatchError("bad-request", `cells[${index}].type 只能是 string 或 number`);
			}
			return { sheet: item.sheet, cell: item.cell, value: String(item.value), type: cellType };
		});
		return { type, cells };
	}
	const limit = type === "docx-replace" ? DOCX_MAX_EDITS : PPTX_MAX_EDITS;
	if (!Array.isArray(raw.edits) || raw.edits.length === 0 || raw.edits.length > limit) {
		throw new OfficeBatchError("bad-request", `${type} 批量操作需要 1–${limit} 条 edits`);
	}
	const edits = raw.edits.map((item, index) => {
		if (!isPlainObject(item)) throw new OfficeBatchError("bad-request", `edits[${index}] 必须是对象`);
		if (typeof item.find !== "string" || item.find === "") {
			throw new OfficeBatchError("bad-request", `edits[${index}].find 必须是非空字符串`);
		}
		if (typeof item.replace !== "string") {
			throw new OfficeBatchError("bad-request", `edits[${index}].replace 必须是字符串`);
		}
		if (type === "pptx-replace") {
			if (!Number.isInteger(item.slide) || item.slide < 1) {
				throw new OfficeBatchError("bad-request", `edits[${index}].slide 必须是 >= 1 的整数`);
			}
			return { slide: item.slide, find: item.find, replace: item.replace };
		}
		return { find: item.find, replace: item.replace };
	});
	return { type, edits };
}

export {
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
};
