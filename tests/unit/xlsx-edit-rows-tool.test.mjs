/**
 * xlsx_edit_rows（#541）的工具层测试。
 *
 * 覆盖：参数与路径拒绝、修订模式生成操作型建议（不碰运行时、不写盘）、直接写回
 * 的三道闸与失败中止、审计不记内容、MUTATING 判定，以及接受建议
 * （applyXlsxProposal）对「操作型」的分流、哈希守卫与版本先行。
 *
 * 引擎本身（平移、复杂结构拒绝、写后自检）由 xlsx-edit-rows.test.mjs 钉住；
 * 这里用注入的 editRows 只验证接线与纪律。
 */
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
	applyXlsxProposal,
	buildXlsxRowProposal,
	checkFreshness,
	listProposals,
	parseProposal,
	readProposal,
	saveProposal,
	sha256Bytes,
} from "../../src/main/daemon/doc-edits.js";
import { XLSX_EDIT_ROWS_TOOL_NAME, createXlsxEditRowsTool, normalizeParams } from "../../src/main/daemon/xlsx-edit-rows-tool.js";
import { MUTATING } from "../../src/main/daemon/command-exec.js";
import { readVersionBytes, readVersionFile, versionKeyOf } from "../../src/main/daemon/version-store.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const FIXTURE = join(ROOT, "tests", "fixtures", "xlsx", "data-table.xlsx");

let roots = [];

function tempDir(prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of roots) rmSync(dir, { recursive: true, force: true });
	roots = [];
});

function setup() {
	return {
		ws: tempDir("zerowork-xlsx-rows-tool-ws-"),
		store: tempDir("zerowork-xlsx-rows-tool-store-"),
		versions: tempDir("zerowork-xlsx-rows-tool-versions-"),
		audit: tempDir("zerowork-xlsx-rows-tool-audit-"),
	};
}

function seedXlsx(ctx, name = "表格.xlsx") {
	const absPath = join(ctx.ws, name);
	copyFileSync(FIXTURE, absPath);
	return absPath;
}

function bytesOf(path) {
	return readFileSync(path);
}

function makeTool(ctx, overrides = {}) {
	const calls = { ensure: 0, editRows: [], record: [] };
	let registered;
	const options = {
		cwd: ctx.ws,
		engineDir: join(ROOT, "resources", "xlsx-engine"),
		getDocEditMode: () => false,
		getSessionId: () => "sess-xlsx-rows-tool",
		docsDir: ctx.store,
		versionsDir: ctx.versions,
		auditDir: ctx.audit,
		now: () => 1_700_000_000_000,
		ensure: async () => {
			calls.ensure += 1;
			return { status: "ready", python: "python3" };
		},
		editRows: async (req) => {
			calls.editRows.push(req);
			return {
				sheet: req.sheet,
				action: req.action,
				row: req.row,
				rowsBefore: 5,
				rowsAfter: req.action === "insert" ? 6 : 4,
				entries: 7,
			};
		},
		...overrides,
	};
	if (!Object.prototype.hasOwnProperty.call(overrides, "recordBinaryVersion")) {
		options.recordBinaryVersion = (input, opts) => {
			calls.record.push({ input, opts });
			return { recorded: true, skipped: false, id: "v1", count: 1 };
		};
	}
	createXlsxEditRowsTool(options)({
		registerTool: (tool) => {
			registered = tool;
		},
	});
	return { tool: registered, options, calls };
}

async function run(tool, params) {
	const result = await tool.execute("call-1", params);
	expect(result.content).toHaveLength(1);
	return JSON.parse(result.content[0].text);
}

function readAudit(dir) {
	const records = [];
	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".jsonl")) continue;
		for (const line of readFileSync(join(dir, name), "utf8").split("\n")) {
			if (line.trim() === "") continue;
			records.push(JSON.parse(line));
		}
	}
	return records;
}

describe("参数与目标校验", () => {
	it("action / row / sheet 不合约时拒绝", () => {
		expect(() => normalizeParams({ path: "a.xlsx", sheet: "数据", action: "move", row: 1 })).toThrow(/action/);
		expect(() => normalizeParams({ path: "a.xlsx", sheet: "数据", action: "insert", row: 0 })).toThrow(/row/);
		expect(() => normalizeParams({ path: "a.xlsx", sheet: "数据", action: "insert", row: 1.5 })).toThrow(/row/);
		expect(() => normalizeParams({ path: "a.xlsx", sheet: "  ", action: "insert", row: 1 })).toThrow(/sheet/);
		expect(() => normalizeParams({ path: "", sheet: "数据", action: "insert", row: 1 })).toThrow(/path/);
	});

	it("非 .xlsx、工作区外、不存在、超限被拒绝", async () => {
		const ctx = setup();
		seedXlsx(ctx);
		const { tool } = makeTool(ctx);
		const txt = join(ctx.ws, "a.csv");
		writeFileSync(txt, "a,b");
		await expect(run(tool, { path: txt, sheet: "数据", action: "delete", row: 1 })).rejects.toThrow(/只接受 \.xlsx/);
		await expect(run(tool, { path: "../x.xlsx", sheet: "数据", action: "delete", row: 1 })).rejects.toThrow(/工作区内/);
		await expect(
			run(tool, { path: join(ctx.ws, "missing.xlsx"), sheet: "数据", action: "delete", row: 1 }),
		).rejects.toThrow(/不存在/);

		const big = join(ctx.ws, "big.xlsx");
		writeFileSync(big, Buffer.from("PK"));
		truncateSync(big, 21 * 1024 * 1024);
		await expect(run(tool, { path: big, sheet: "数据", action: "delete", row: 1 })).rejects.toThrow(/20 MiB/);
	});
});

describe("修订模式：只生成操作型建议", () => {
	it("文件字节不变；建议带 op / sheet / row 与来源工具，且不启动运行时", async () => {
		const ctx = setup();
		const absPath = seedXlsx(ctx);
		const before = bytesOf(absPath);
		const { tool, calls } = makeTool(ctx, { getDocEditMode: () => true });
		const receipt = await run(tool, { path: absPath, sheet: "数据", action: "insert", row: 3 });
		expect(receipt.type).toBe("xlsx_edit_rows_suggestion");
		expect(receipt).toMatchObject({ op: "insert-row", sheet: "数据", row: 3 });
		expect(receipt.message).toContain("第 3 行前插入一行");
		expect(receipt.message).toContain("文件尚未修改");
		expect(bytesOf(absPath)).toEqual(before);
		expect(calls.ensure).toBe(0);

		const proposal = readProposal(receipt.id, { dir: ctx.store });
		expect(proposal).toMatchObject({
			kind: "xlsx",
			op: "insert-row",
			sheet: "数据",
			row: 3,
			toolName: XLSX_EDIT_ROWS_TOOL_NAME,
			sessionId: "sess-xlsx-rows-tool",
		});
		/* 列表摘要：操作型报「1 处结构修改」的计数，而不是单元格条数。 */
		const [entry] = listProposals({ dir: ctx.store }).entries;
		expect(entry).toMatchObject({ kind: "xlsx", hunkCount: 1, op: "insert-row", sheet: "数据", row: 3 });
	});

	it("删除操作同样只有建议，且 parseProposal 能往返读出", async () => {
		const ctx = setup();
		const absPath = seedXlsx(ctx);
		const { tool } = makeTool(ctx, { getDocEditMode: () => true });
		const receipt = await run(tool, { path: absPath, sheet: "数据", action: "delete", row: 2 });
		expect(receipt.op).toBe("delete-row");
		const raw = readProposal(receipt.id, { dir: ctx.store });
		expect(parseProposal(raw)).toMatchObject({ kind: "xlsx", op: "delete-row", sheet: "数据", row: 2 });
	});

	it("缺少 sheet 的行操作建议不会被误读成单元格建议", () => {
		const parsed = parseProposal({
			id: "20261202-120000-abcdef",
			kind: "xlsx",
			path: "/tmp/a.xlsx",
			baseSha256: "a".repeat(64),
			op: "insert-row",
			sheet: "",
			row: 3,
			createdAt: 1,
		});
		expect(parsed).toBeUndefined();
	});

	it("buildXlsxRowProposal 拒绝非法操作与缺失哈希", () => {
		const base = { absPath: "/tmp/a.xlsx", baseSha256: "a".repeat(64), sheet: "数据", row: 1 };
		expect(() => buildXlsxRowProposal({ ...base, op: "move-row" })).toThrow(/行列操作/);
		expect(() => buildXlsxRowProposal({ ...base, op: "insert-row", row: 0 })).toThrow(/行列操作/);
		expect(() => buildXlsxRowProposal({ ...base, op: "insert-row", baseSha256: "" })).toThrow(/基准哈希/);
	});
});

describe("直接写回：三道闸", () => {
	it("顺序 ensure → 版本 → 引擎；回执与审计齐全且不记内容", async () => {
		const ctx = setup();
		const absPath = seedXlsx(ctx);
		const before = bytesOf(absPath);
		const order = [];
		const { tool, calls } = makeTool(ctx, {
			ensure: async () => {
				order.push("ensure");
				return { status: "ready", python: "python3" };
			},
			recordBinaryVersion: (input, opts) => {
				order.push("version");
				calls.record.push({ input, opts });
				return { recorded: true, skipped: false, id: "v1", count: 1 };
			},
			editRows: async (req) => {
				order.push("editRows");
				calls.editRows.push(req);
				return { sheet: req.sheet, action: req.action, row: req.row, rowsBefore: 5, rowsAfter: 6, entries: 7 };
			},
		});
		const receipt = await run(tool, { path: absPath, sheet: "数据", action: "insert", row: 3 });
		expect(order).toEqual(["ensure", "version", "editRows"]);
		expect(receipt.type).toBe("xlsx_edit_rows_result");
		expect(receipt).toMatchObject({ op: "insert-row", sheet: "数据", row: 3, rowsBefore: 5, rowsAfter: 6 });
		expect(calls.editRows[0]).toMatchObject({ inputPath: absPath, outputPath: absPath, sheet: "数据", action: "insert", row: 3 });
		expect(calls.record[0].input.tool).toBe(XLSX_EDIT_ROWS_TOOL_NAME);
		expect(Buffer.compare(calls.record[0].input.bytes, before)).toBe(0);

		const audit = readAudit(ctx.audit);
		expect(audit).toHaveLength(1);
		expect(audit[0]).toMatchObject({ category: "file", outcome: "allowed" });
		expect(audit[0].detail).toContain("表格.xlsx");
		expect(audit[0].detail).toContain("第 3 行前插入一行");
		expect(audit[0].detail).toContain("5 → 6");
		expect(proposalsIn(ctx.store)).toEqual([]);
	});

	it("ensure 期间文件被改 → 哈希守卫拒绝，不留版本、不调引擎", async () => {
		const ctx = setup();
		const absPath = seedXlsx(ctx);
		const changed = Buffer.concat([bytesOf(absPath), Buffer.from([0])]);
		const { tool, calls } = makeTool(ctx, {
			ensure: async () => {
				writeFileSync(absPath, changed);
				return { status: "ready", python: "python3" };
			},
		});
		await expect(run(tool, { path: absPath, sheet: "数据", action: "delete", row: 2 })).rejects.toThrow(/原文已变化/);
		expect(calls.record).toHaveLength(0);
		expect(calls.editRows).toHaveLength(0);
	});

	it("版本记录失败 → 中止，不调引擎", async () => {
		const ctx = setup();
		const absPath = seedXlsx(ctx);
		const { tool, calls } = makeTool(ctx, {
			recordBinaryVersion: () => ({ recorded: false, skipped: true, reason: "io-error", message: "磁盘已满" }),
		});
		await expect(run(tool, { path: absPath, sheet: "数据", action: "delete", row: 2 })).rejects.toThrow(/旧版本/);
		expect(calls.editRows).toHaveLength(0);
	});

	it("引擎语义拒绝（复杂结构）→ 可读引导，不写盘", async () => {
		const ctx = setup();
		const absPath = seedXlsx(ctx);
		const before = bytesOf(absPath);
		const { tool } = makeTool(ctx, {
			editRows: async () => {
				const error = new Error("工作表里有公式（formula）");
				error.code = "unsupported-structure";
				throw error;
			},
		});
		await expect(run(tool, { path: absPath, sheet: "数据", action: "delete", row: 2 })).rejects.toThrow(/先在 Excel 里处理/);
		expect(bytesOf(absPath)).toEqual(before);
		expect(readAudit(ctx.audit)[0]).toMatchObject({ category: "file", outcome: "failed" });
	});

	it("运行时未就绪 → 中止并给安装指引，不调引擎", async () => {
		const ctx = setup();
		const absPath = seedXlsx(ctx);
		const { tool, calls } = makeTool(ctx, {
			ensure: async () => ({ status: "missing", phase: "download", error: "没有网络" }),
		});
		await expect(run(tool, { path: absPath, sheet: "数据", action: "delete", row: 2 })).rejects.toThrow(/内置运行时/);
		expect(calls.editRows).toHaveLength(0);
	});
});

function proposalsIn(dir) {
	return listProposals({ dir }).entries;
}

describe("接受操作型建议（applyXlsxProposal）", () => {
	function seedProposal(ctx, action = "insert") {
		const absPath = seedXlsx(ctx);
		const bytes = bytesOf(absPath);
		const proposal = buildXlsxRowProposal({
			absPath,
			baseSha256: sha256Bytes(bytes),
			op: action === "insert" ? "insert-row" : "delete-row",
			sheet: "数据",
			row: 2,
			sessionId: "sess-accept-rows",
			toolName: XLSX_EDIT_ROWS_TOOL_NAME,
			at: 1_700_000_000_000,
		});
		saveProposal(proposal, { dir: ctx.store });
		return { absPath, bytes, proposal };
	}

	function acceptOptions(ctx, extra = {}) {
		return {
			python: "/venv/python",
			engineDir: join(ROOT, "resources", "xlsx-engine"),
			dir: ctx.store,
			versionsDir: ctx.versions,
			auditDir: ctx.audit,
			now: () => 1_700_000_100_000,
			...extra,
		};
	}

	it("哈希守卫 → 留旧版本 → 引擎改行 → 审计 → 删除建议", async () => {
		const ctx = setup();
		const { absPath, bytes, proposal } = seedProposal(ctx);
		const calls = [];
		const result = await applyXlsxProposal(
			proposal.id,
			acceptOptions(ctx, {
				editRows: async (req) => {
					calls.push(req);
					return { sheet: req.sheet, action: req.action, row: req.row, rowsBefore: 5, rowsAfter: 6, entries: 7 };
				},
				/* 操作型不该走单元格写入：给出会抛错的替身，路由错了立刻失败。 */
				setCells: async () => {
					throw new Error("操作型建议不该调用 setXlsxCells");
				},
			}),
		);
		expect(result).toMatchObject({ path: absPath, op: "insert-row", sheet: "数据", row: 2, rowsBefore: 5, rowsAfter: 6, proposalDeleted: true });
		expect(calls[0]).toMatchObject({ inputPath: absPath, outputPath: absPath, sheet: "数据", action: "insert", row: 2 });
		expect(readProposal(proposal.id, { dir: ctx.store })).toBeUndefined();

		const key = versionKeyOf(absPath);
		const history = readVersionFile(key, { dir: ctx.versions });
		expect(readVersionBytes(key, history.versions[0].id, { dir: ctx.versions }).bytes).toEqual(bytes);
		expect(readAudit(ctx.audit)[0]).toMatchObject({ category: "file", outcome: "allowed" });
	});

	it("删除操作翻译成 action=delete；checkFreshness 按字节判定", () => {
		const ctx = setup();
		const { absPath, proposal } = seedProposal(ctx, "delete");
		expect(checkFreshness(proposal)).toMatchObject({ stale: false, missing: false });
		writeFileSync(absPath, Buffer.concat([bytesOf(absPath), Buffer.from([0])]));
		expect(checkFreshness(proposal)).toMatchObject({ stale: true, reason: "changed" });
	});

	it("原文已变化 → 拒绝，不记版本、不调引擎、建议仍在", async () => {
		const ctx = setup();
		const { absPath, bytes, proposal } = seedProposal(ctx);
		writeFileSync(absPath, Buffer.concat([bytes, Buffer.from([0])]));
		let called = 0;
		await expect(
			applyXlsxProposal(
				proposal.id,
				acceptOptions(ctx, {
					editRows: async () => void (called += 1),
				}),
			),
		).rejects.toThrow(/原文已变化/);
		expect(called).toBe(0);
		expect(readProposal(proposal.id, { dir: ctx.store })).not.toBeUndefined();
	});

	it("引擎拒绝（结构复杂）→ 错误带上原因，建议保留、文件不变", async () => {
		const ctx = setup();
		const { absPath, bytes, proposal } = seedProposal(ctx);
		await expect(
			applyXlsxProposal(
				proposal.id,
				acceptOptions(ctx, {
					editRows: async () => {
						const error = new Error("工作表里有合并单元格（merged-cells）");
						error.code = "unsupported-structure";
						throw error;
					},
				}),
			),
		).rejects.toThrow(/合并单元格.*目标文件没有被修改/);
		expect(bytesOf(absPath)).toEqual(bytes);
		expect(readProposal(proposal.id, { dir: ctx.store })).not.toBeUndefined();
		expect(readAudit(ctx.audit)[0]).toMatchObject({ category: "file", outcome: "failed" });
	});
});

describe("权限门与注册", () => {
	it("MUTATING 集合包含 xlsx_edit_rows", () => {
		expect(MUTATING.has("xlsx_edit_rows")).toBe(true);
	});
});
