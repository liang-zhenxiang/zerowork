/**
 * 跨文件批量服务（#587）的单测。
 *
 * 用注入的 patch 函数替代真实引擎：验证「暂存副本 → 全部执行 → 统一版本 →
 * 统一 rename」的顺序与失败清理，不需要 Python。
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
	OFFICE_BATCH_MAX_BYTES,
	OfficeBatchError,
	applyOfficeBatch,
	normalizeOperation,
	resolveTargets,
} from "../../src/main/daemon/office-batch.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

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
		ws: tempDir("zerowork-batch-ws-"),
		versions: tempDir("zerowork-batch-versions-"),
		audit: tempDir("zerowork-batch-audit-"),
	};
}

function seed(ctx, names, ext = ".docx") {
	return names.map((name) => {
		const path = join(ctx.ws, `${name}${ext}`);
		writeFileSync(path, `原始内容-${name}`);
		return path;
	});
}

function baseOptions(ctx, overrides = {}) {
	const calls = { docx: [], xlsx: [], pptx: [], versions: [] };
	const options = {
		cwd: ctx.ws,
		python: "python3",
		engineDirs: {
			docx: join(ROOT, "resources", "docx-engine"),
			xlsx: join(ROOT, "resources", "xlsx-engine"),
			pptx: join(ROOT, "resources", "pptx-engine"),
		},
		versionsDir: ctx.versions,
		auditDir: ctx.audit,
		now: () => 1_700_000_000_000,
		sessionId: "sess-batch",
		patchDocx: async (req) => {
			calls.docx.push(req);
			writeFileSync(req.inputPath, `${readFileSync(req.inputPath, "utf8")}|${req.find}->${req.replace}`);
			return { replaced: 1, bytesBefore: 1, bytesAfter: 1 };
		},
		setXlsxCells: async (req) => {
			calls.xlsx.push(req);
			writeFileSync(req.inputPath, `${readFileSync(req.inputPath, "utf8")}|xp`);
			return { entries: 6, cells: req.cells };
		},
		patchPptx: async (req) => {
			calls.pptx.push(req);
			writeFileSync(req.inputPath, `${readFileSync(req.inputPath, "utf8")}|pp`);
			return { edits: req.edits.length, slides: [1], entries: 6 };
		},
		recordBinaryVersion: (input, opts) => {
			calls.versions.push({ input, opts });
			return { recorded: true, skipped: false, id: "v1", count: 1 };
		},
		...overrides,
	};
	return { options, calls };
}

function docxOperation() {
	return { type: "docx-replace", edits: [{ find: "旧表述", replace: "新表述" }] };
}

async function capture(promise) {
	try {
		await promise;
		return null;
	} catch (error) {
		return error;
	}
}

function readAudit(dir) {
	const records = [];
	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".jsonl")) continue;
		for (const line of readFileSync(join(dir, name), "utf8").split("\n")) {
			if (line.trim() !== "") records.push(JSON.parse(line));
		}
	}
	return records;
}

function tempsIn(dir) {
	return readdirSync(dir).filter((name) => name.endsWith(".tmp"));
}

describe("参数与 operation 校验", () => {
	it("文件数量、类型与 operation 不合法时拒绝", () => {
		expect(() => normalizeOperation({ type: "move" })).toThrow(OfficeBatchError);
		expect(() => normalizeOperation({ type: "docx-replace", edits: [] })).toThrow(/1–50/);
		expect(() =>
			normalizeOperation({ type: "pptx-replace", edits: [{ slide: 0, find: "a", replace: "b" }] }),
		).toThrow(/slide/);
		const ctx = setup();
		seed(ctx, ["a", "b"]);
		expect(() => resolveTargets(ctx.ws, ["a.docx"], "docx-replace")).toThrow(/2–50/);
		expect(() => resolveTargets(ctx.ws, ["a.docx", "a.docx"], "docx-replace")).toThrow(/重复/);
		expect(() => resolveTargets(ctx.ws, ["a.docx", "b.xlsx"], "docx-replace")).toThrow(/只能处理 \.docx/);
	});

	it("工作区外 / 不存在 / 超限 / 非文件被拒绝", () => {
		const ctx = setup();
		seed(ctx, ["a", "b"]);
		expect(() => resolveTargets(ctx.ws, ["../a.docx", "b.docx"], "docx-replace")).toThrow(/工作区内/);
		expect(() => resolveTargets(ctx.ws, ["missing.docx", "b.docx"], "docx-replace")).toThrow(/读取第 1 个文件失败/);
		const big = join(ctx.ws, "big.docx");
		writeFileSync(big, "x");
		truncateSync(big, OFFICE_BATCH_MAX_BYTES + 1);
		expect(() => resolveTargets(ctx.ws, ["big.docx", "b.docx"], "docx-replace")).toThrow(/MiB/);
	});
});

describe("原子提交", () => {
	it("全部成功：所有文件变化、每个文件记一版旧内容、临时文件清理", async () => {
		const ctx = setup();
		const paths = seed(ctx, ["甲", "乙", "丙"]);
		const { options, calls } = baseOptions(ctx);
		const result = await applyOfficeBatch({
			...options,
			paths: ["甲.docx", "乙.docx", "丙.docx"],
			operation: docxOperation(),
		});
		expect(result.count).toBe(3);
		for (const path of paths) {
			expect(readFileSync(path, "utf8")).toContain("旧表述->新表述");
		}
		expect(calls.versions).toHaveLength(3);
		expect(calls.versions.map((item) => item.input.bytes.toString("utf8"))).toEqual([
			"原始内容-甲",
			"原始内容-乙",
			"原始内容-丙",
		]);
		expect(tempsIn(ctx.ws)).toEqual([]);
		const audit = readAudit(ctx.audit);
		expect(audit).toHaveLength(1);
		expect(audit[0]).toMatchObject({ category: "file", outcome: "allowed" });
		expect(audit[0].detail).not.toContain("旧表述");
	});

	it("第 2 个文件失败：整批不写、无版本、临时文件清理、错误带序号", async () => {
		const ctx = setup();
		const paths = seed(ctx, ["甲", "乙", "丙"]);
		const before = paths.map((path) => readFileSync(path, "utf8"));
		const { options, calls } = baseOptions(ctx, {
			patchDocx: async (req) => {
				if (req.inputPath.includes("乙")) {
					const error = new Error("找不到原文");
					error.code = "not-found";
					throw error;
				}
				writeFileSync(req.inputPath, `${readFileSync(req.inputPath, "utf8")}|ok`);
				return {};
			},
		});
		const error = await capture(
			applyOfficeBatch({ ...options, paths: ["甲.docx", "乙.docx", "丙.docx"], operation: docxOperation() }),
		);
		expect(error).toBeInstanceOf(OfficeBatchError);
		expect(error.code).toBe("file-failed");
		expect(error.fileIndex).toBe(1);
		expect(error.message).toContain("第 2 个文件");
		expect(error.message).toContain("整批未写入");
		expect(paths.map((path) => readFileSync(path, "utf8"))).toEqual(before);
		expect(calls.versions).toHaveLength(0);
		expect(tempsIn(ctx.ws)).toEqual([]);
	});

	it("版本记录失败：整批不写、临时文件清理", async () => {
		const ctx = setup();
		const paths = seed(ctx, ["甲", "乙"]);
		const before = paths.map((path) => readFileSync(path, "utf8"));
		let recorded = 0;
		const { options } = baseOptions(ctx, {
			recordBinaryVersion: () => {
				recorded += 1;
				return recorded === 1
					? { recorded: true, skipped: false, id: "v1", count: 1 }
					: { recorded: false, skipped: true, reason: "io-error" };
			},
		});
		const error = await capture(applyOfficeBatch({ ...options, paths: ["甲.docx", "乙.docx"], operation: docxOperation() }));
		expect(error.code).toBe("version-failed");
		expect(error.fileIndex).toBe(1);
		expect(paths.map((path) => readFileSync(path, "utf8"))).toEqual(before);
		expect(tempsIn(ctx.ws)).toEqual([]);
	});

	it("预期哈希不一致：拒绝且文件不变", async () => {
		const ctx = setup();
		const paths = seed(ctx, ["甲", "乙"]);
		const before = paths.map((path) => readFileSync(path, "utf8"));
		const { options } = baseOptions(ctx);
		const error = await capture(
			applyOfficeBatch({
				...options,
				paths: ["甲.docx", "乙.docx"],
				operation: docxOperation(),
				expectedSha256: { [paths[0]]: "0".repeat(64) },
			}),
		);
		expect(error.code).toBe("stale");
		expect(error.fileIndex).toBe(0);
		expect(paths.map((path) => readFileSync(path, "utf8"))).toEqual(before);
		expect(tempsIn(ctx.ws)).toEqual([]);
	});

	it("xlsx 与 pptx operation 路由到各自的执行函数", async () => {
		const ctx = setup();
		seed(ctx, ["表一", "表二"], ".xlsx");
		const { options: xlsxOptions, calls: xlsxCalls } = baseOptions(ctx);
		const xlsxResult = await applyOfficeBatch({
			...xlsxOptions,
			paths: ["表一.xlsx", "表二.xlsx"],
			operation: { type: "xlsx-set-cell", cells: [{ sheet: "数据", cell: "B2", value: "1", type: "number" }] },
		});
		expect(xlsxResult.type).toBe("xlsx-set-cell");
		expect(xlsxCalls.xlsx).toHaveLength(2);
		expect(xlsxCalls.xlsx[0].cells[0]).toEqual({ sheet: "数据", cell: "B2", value: "1", type: "number" });

		const ctx2 = setup();
		seed(ctx2, ["稿一", "稿二"], ".pptx");
		const { options: pptxOptions, calls: pptxCalls } = baseOptions(ctx2);
		const pptxResult = await applyOfficeBatch({
			...pptxOptions,
			paths: ["稿一.pptx", "稿二.pptx"],
			operation: { type: "pptx-replace", edits: [{ slide: 1, find: "旧", replace: "新" }] },
		});
		expect(pptxResult.type).toBe("pptx-replace");
		expect(pptxCalls.pptx).toHaveLength(2);
		expect(pptxCalls.pptx[0].edits[0]).toEqual({ slide: 1, find: "旧", replace: "新" });
	});
});
