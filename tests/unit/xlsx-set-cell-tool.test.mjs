/**
 * xlsx_set_cell（#515）的工具层测试。
 *
 * 覆盖：参数与路径拒绝、修订模式生成建议（旧值可读/不可读两种降级）、直接写回
 * 的三道闸与失败中止、审计不记内容、MUTATING 判定，以及接受建议（applyXlsxProposal）
 * 的哈希守卫与版本先行。
 */
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
	applyXlsxProposal,
	buildXlsxProposal,
	checkFreshness,
	listProposals,
	readProposal,
	saveProposal,
	sha256Bytes,
} from "../../src/main/daemon/doc-edits.js";
import { XLSX_SET_CELL_TOOL_NAME, createXlsxSetCellTool } from "../../src/main/daemon/xlsx-set-cell-tool.js";
import { MUTATING } from "../../src/main/daemon/command-exec.js";
import { readVersionBytes, readVersionFile, versionKeyOf } from "../../src/main/daemon/version-store.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const FIXTURE = join(ROOT, "tests", "fixtures", "xlsx", "inline-strings.xlsx");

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
		ws: tempDir("zerowork-xlsx-tool-ws-"),
		store: tempDir("zerowork-xlsx-tool-store-"),
		versions: tempDir("zerowork-xlsx-tool-versions-"),
		audit: tempDir("zerowork-xlsx-tool-audit-"),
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
	const calls = { ensure: 0, setCell: [], inspect: [], record: [] };
	const has = (key) => Object.prototype.hasOwnProperty.call(overrides, key);
	let registered;
	const options = {
		cwd: ctx.ws,
		engineDir: join(ROOT, "resources", "xlsx-engine"),
		getDocEditMode: () => false,
		getSessionId: () => "sess-xlsx-tool",
		docsDir: ctx.store,
		versionsDir: ctx.versions,
		auditDir: ctx.audit,
		now: () => 1_700_000_000_000,
		ensure: async () => {
			calls.ensure += 1;
			return { status: "ready", python: "python3" };
		},
		inspect: async (req) => {
			calls.inspect.push(req);
			return { sheet: req.sheet, cell: req.cell, kind: "string", old: "旧值", merged: null };
		},
		setCell: async (req) => {
			calls.setCell.push(req);
			return { sheet: req.sheet, cell: req.cell, kind: req.type, old: "旧值", value: req.value, entries: 7 };
		},
		...overrides,
	};
	if (!has("recordBinaryVersion")) {
		options.recordBinaryVersion = (input, opts) => {
			calls.record.push({ input, opts });
			return { recorded: true, skipped: false, id: "v1", count: 1 };
		};
	}
	createXlsxSetCellTool(options)({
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

function proposalsIn(dir) {
	return listProposals({ dir }).entries;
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
	it("缺参数 / 非法单元格 / 非数字 value 被拒绝", async () => {
		const ctx = setup();
		const absPath = seedXlsx(ctx);
		const { tool } = makeTool(ctx);
		await expect(run(tool, { path: absPath, sheet: "数据", cell: "B2" })).rejects.toThrow(/value/);
		await expect(run(tool, { path: absPath, sheet: "数据", cell: "1A", value: "x" })).rejects.toThrow(/单元格地址/);
		await expect(run(tool, { path: absPath, sheet: "数据", cell: "B2", value: "abc", type: "number" })).rejects.toThrow(/不是合法数字/);
		await expect(run(tool, { path: absPath, cell: "B2", value: "x" })).rejects.toThrow(/sheet/);
	});

	it("非 .xlsx、工作区外、不存在、超限被拒绝", async () => {
		const ctx = setup();
		const absPath = seedXlsx(ctx);
		const { tool } = makeTool(ctx);
		const txt = join(ctx.ws, "a.csv");
		writeFileSync(txt, "a,b");
		await expect(run(tool, { path: txt, sheet: "数据", cell: "B2", value: "x" })).rejects.toThrow(/只接受 \.xlsx/);
		await expect(run(tool, { path: "../x.xlsx", sheet: "数据", cell: "B2", value: "x" })).rejects.toThrow(/工作区内/);
		await expect(run(tool, { path: join(ctx.ws, "missing.xlsx"), sheet: "数据", cell: "B2", value: "x" })).rejects.toThrow(/不存在/);

		const big = join(ctx.ws, "big.xlsx");
		writeFileSync(big, Buffer.from("PK"));
		truncateSync(big, 21 * 1024 * 1024);
		await expect(run(tool, { path: big, sheet: "数据", cell: "B2", value: "x" })).rejects.toThrow(/20 MiB/);
		expect(absPath.endsWith(".xlsx")).toBe(true);
	});
});

describe("修订模式：只生成建议", () => {
	it("文件字节不变；建议带 sheet / cell / 新旧值与来源工具", async () => {
		const ctx = setup();
		const absPath = seedXlsx(ctx);
		const before = bytesOf(absPath);
		const { tool, calls } = makeTool(ctx, {
			getDocEditMode: () => true,
			getPythonStatus: () => ({ ready: true, python: "/venv/python" }),
		});
		const receipt = await run(tool, { path: absPath, sheet: "数据", cell: "b2", value: "改后的值" });
		expect(receipt.type).toBe("xlsx_set_cell_suggestion");
		expect(receipt.sheet).toBe("数据");
		expect(receipt.cell).toBe("B2");
		expect(receipt.old).toBe("旧值");
		expect(receipt.oldReadable).toBe(true);
		expect(calls.inspect).toHaveLength(1);
		expect(calls.inspect[0]).toMatchObject({ sheet: "数据", cell: "B2", inputPath: absPath });
		expect(bytesOf(absPath)).toEqual(before);
		expect(calls.ensure).toBe(0);

		const proposal = readProposal(receipt.id, { dir: ctx.store });
		expect(proposal).toMatchObject({ kind: "xlsx", sheet: "数据", cell: "B2", value: "改后的值", type: "string", toolName: XLSX_SET_CELL_TOOL_NAME });
		expect(proposalsIn(ctx.store)).toHaveLength(1);
	});

	it("运行时未就绪：建议照常生成，oldReadable=false 且不调用 inspect", async () => {
		const ctx = setup();
		const absPath = seedXlsx(ctx);
		const { tool, calls } = makeTool(ctx, {
			getDocEditMode: () => true,
			getPythonStatus: () => ({ ready: false, python: "" }),
		});
		const receipt = await run(tool, { path: absPath, sheet: "数据", cell: "B2", value: "x" });
		expect(receipt.oldReadable).toBe(false);
		expect(receipt.old).toBe("");
		expect(calls.inspect).toHaveLength(0);
		expect(readProposal(receipt.id, { dir: ctx.store }).oldReadable).toBe(false);
	});

	it("inspect 抛错：降级为「旧值不可读」，建议仍生成", async () => {
		const ctx = setup();
		const absPath = seedXlsx(ctx);
		const { tool } = makeTool(ctx, {
			getDocEditMode: () => true,
			getPythonStatus: () => ({ ready: true, python: "/venv/python" }),
			inspect: async () => {
				throw new Error("引擎挂了");
			},
		});
		const receipt = await run(tool, { path: absPath, sheet: "数据", cell: "B2", value: "x" });
		expect(receipt.type).toBe("xlsx_set_cell_suggestion");
		expect(receipt.oldReadable).toBe(false);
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
			setCell: async (req) => {
				order.push("setCell");
				calls.setCell.push(req);
				return { sheet: req.sheet, cell: req.cell, kind: req.type, old: "旧值", value: req.value, entries: 7 };
			},
		});
		const receipt = await run(tool, { path: absPath, sheet: "数据", cell: "B2", value: "新值" });
		expect(order).toEqual(["ensure", "version", "setCell"]);
		expect(receipt).toMatchObject({ type: "xlsx_set_cell_result", sheet: "数据", cell: "B2", old: "旧值", value: "新值" });
		expect(calls.setCell[0]).toMatchObject({ inputPath: absPath, outputPath: absPath, sheet: "数据", cell: "B2", value: "新值", type: "string" });
		// 版本拿到的是改前字节
		expect(Buffer.compare(calls.record[0].input.bytes, before)).toBe(0);

		const audit = readAudit(ctx.audit);
		expect(audit).toHaveLength(1);
		expect(audit[0]).toMatchObject({ category: "file", outcome: "allowed" });
		expect(audit[0].detail).toContain("表格.xlsx");
		expect(audit[0].detail).toContain("数据!B2");
		expect(audit[0].detail).not.toContain("新值");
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
		await expect(run(tool, { path: absPath, sheet: "数据", cell: "B2", value: "x" })).rejects.toThrow(/原文已变化/);
		expect(calls.record).toHaveLength(0);
		expect(calls.setCell).toHaveLength(0);
	});

	it("版本记录失败 → 中止，不调引擎", async () => {
		const ctx = setup();
		const absPath = seedXlsx(ctx);
		const { tool, calls } = makeTool(ctx, {
			recordBinaryVersion: () => ({ recorded: false, skipped: true, reason: "io-error", message: "磁盘已满" }),
		});
		await expect(run(tool, { path: absPath, sheet: "数据", cell: "B2", value: "x" })).rejects.toThrow(/旧版本/);
		expect(calls.setCell).toHaveLength(0);
	});

	it("引擎语义拒绝（公式 / 合并）→ 可读引导，且不写盘", async () => {
		const ctx = setup();
		const absPath = seedXlsx(ctx);
		const { tool } = makeTool(ctx, {
			setCell: async () => {
				const error = new Error("D2 是公式单元格");
				error.code = "formula-cell";
				throw error;
			},
		});
		await expect(run(tool, { path: absPath, sheet: "数据", cell: "D2", value: "x" })).rejects.toThrow(/先在 Excel 里处理/);
		expect(readAudit(ctx.audit)[0]).toMatchObject({ category: "file", outcome: "failed" });
	});
});

describe("接受建议（applyXlsxProposal）", () => {
	function seedProposal(ctx) {
		const absPath = seedXlsx(ctx);
		const bytes = bytesOf(absPath);
		const proposal = buildXlsxProposal({
			absPath,
			baseSha256: sha256Bytes(bytes),
			sheet: "数据",
			cell: "B2",
			value: "接受后的值",
			type: "string",
			old: "旧值",
			oldReadable: true,
			sessionId: "sess-accept",
			toolName: XLSX_SET_CELL_TOOL_NAME,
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

	it("哈希守卫 → 留旧版本 → 写入 → 审计 → 删除建议", async () => {
		const ctx = setup();
		const { absPath, bytes, proposal } = seedProposal(ctx);
		const result = await applyXlsxProposal(
			proposal.id,
			acceptOptions(ctx, {
				setCell: async (req) => ({ sheet: req.sheet, cell: req.cell, kind: req.type, old: "旧值", value: req.value, entries: 7 }),
			}),
		);
		expect(result).toMatchObject({ path: absPath, sheet: "数据", cell: "B2", proposalDeleted: true });
		expect(readProposal(proposal.id, { dir: ctx.store })).toBeUndefined();

		const key = versionKeyOf(absPath);
		const history = readVersionFile(key, { dir: ctx.versions });
		expect(readVersionBytes(key, history.versions[0].id, { dir: ctx.versions }).bytes).toEqual(bytes);
		expect(readAudit(ctx.audit)[0]).toMatchObject({ category: "file", outcome: "allowed" });
	});

	it("checkFreshness：xlsx 也按字节判定新鲜 / 过期", () => {
		const ctx = setup();
		const { absPath, proposal } = seedProposal(ctx);
		expect(checkFreshness(proposal)).toMatchObject({ stale: false, missing: false });
		writeFileSync(absPath, Buffer.concat([bytesOf(absPath), Buffer.from([0])]));
		expect(checkFreshness(proposal)).toMatchObject({ stale: true, reason: "changed" });
		rmSync(absPath);
		expect(checkFreshness(proposal)).toMatchObject({ stale: true, missing: true, reason: "missing" });
	});

	it("原文已变化 → 拒绝，不记版本、不调引擎、建议仍在", async () => {
		const ctx = setup();
		const { absPath, bytes, proposal } = seedProposal(ctx);
		writeFileSync(absPath, Buffer.concat([bytes, Buffer.from([0])]));
		let called = 0;
		await expect(
			applyXlsxProposal(proposal.id, acceptOptions(ctx, { setCell: async () => void (called += 1) })),
		).rejects.toThrow(/原文已变化/);
		expect(called).toBe(0);
		expect(readProposal(proposal.id, { dir: ctx.store })).not.toBeUndefined();
	});
});

describe("权限门与注册", () => {
	it("MUTATING 集合包含 xlsx_set_cell", () => {
		expect(MUTATING.has("xlsx_set_cell")).toBe(true);
	});
});
