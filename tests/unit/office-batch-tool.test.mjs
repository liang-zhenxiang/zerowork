/**
 * batch_edit（#588）的工具与建议层测试。
 *
 * 批量服务的执行细节由 office-batch.test.mjs 覆盖；这里守接线：建议形态、
 * 新鲜度、参数校验与直接写回调用。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	buildOfficeBatchProposal,
	checkFreshness,
	listProposals,
	readProposal,
	saveProposal,
	sha256Bytes,
} from "../../src/main/daemon/doc-edits.js";
import { BATCH_EDIT_TOOL_NAME, createBatchEditTool, normalizeParams } from "../../src/main/daemon/batch-edit.js";
import { MUTATING } from "../../src/main/daemon/command-exec.js";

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
	const ws = tempDir("zerowork-batch-tool-ws-");
	const store = tempDir("zerowork-batch-tool-store-");
	const versions = tempDir("zerowork-batch-tool-versions-");
	const audit = tempDir("zerowork-batch-tool-audit-");
	return { ws, store, versions, audit };
}

function seed(ctx, names, ext = ".docx") {
	return names.map((name) => {
		const path = join(ctx.ws, `${name}${ext}`);
		writeFileSync(path, `内容-${name}`);
		return path;
	});
}

function docxOperation() {
	return { type: "docx-replace", edits: [{ find: "旧", replace: "新" }] };
}

function makeTool(ctx, overrides = {}) {
	const calls = { ensure: 0, batch: [] };
	let registered;
	const options = {
		cwd: ctx.ws,
		engineDirs: { docx: "/e/docx", xlsx: "/e/xlsx", pptx: "/e/pptx" },
		getDocEditMode: () => false,
		getSessionId: () => "sess-batch-tool",
		docsDir: ctx.store,
		versionsDir: ctx.versions,
		auditDir: ctx.audit,
		now: () => 1_700_000_000_000,
		ensure: async () => {
			calls.ensure += 1;
			return { status: "ready", python: "python3" };
		},
		applyBatch: async (req) => {
			calls.batch.push(req);
			return { count: req.paths.length, type: req.operation.type, files: req.paths.map((path) => ({ path, name: path })) };
		},
		...overrides,
	};
	createBatchEditTool(options)({ registerTool: (tool) => (registered = tool) });
	return { tool: registered, options, calls };
}

async function run(tool, params) {
	const result = await tool.execute("call-1", params);
	return JSON.parse(result.content[0].text);
}

describe("参数校验", () => {
	it("paths 数量 / operation 不合法时拒绝", () => {
		expect(() => normalizeParams({ paths: ["a.docx"], operation: docxOperation() })).toThrow(/2–50/);
		expect(() => normalizeParams({ paths: ["a.docx", ""], operation: docxOperation() })).toThrow(/非空字符串/);
		expect(() => normalizeParams({ paths: ["a.docx", "b.docx"], operation: { type: "move" } })).toThrow(/类型/);
		expect(() =>
			normalizeParams({ paths: ["a.docx", "b.docx"], operation: { type: "docx-replace", edits: [] } }),
		).toThrow(/1–50/);
	});
});

describe("建议：build / parse / 新鲜度", () => {
	it("生成与读回：文件清单、operation 与列表摘要", () => {
		const ctx = setup();
		const [a, b] = seed(ctx, ["甲", "乙"]);
		const proposal = buildOfficeBatchProposal({
			files: [
				{ path: a, baseSha256: sha256Bytes(Buffer.from("内容-甲")) },
				{ path: b, baseSha256: sha256Bytes(Buffer.from("内容-乙")) },
			],
			operation: docxOperation(),
			sessionId: "sess-batch",
			toolName: BATCH_EDIT_TOOL_NAME,
		});
		saveProposal(proposal, { dir: ctx.store });
		const read = readProposal(proposal.id, { dir: ctx.store });
		expect(read.files).toHaveLength(2);
		expect(read.operation).toEqual(docxOperation());
		const [entry] = listProposals({ dir: ctx.store }).entries;
		expect(entry).toMatchObject({ kind: "office-batch", fileCount: 2, hunkCount: 2, operationType: "docx-replace" });
	});

	it("非法 files / operation 被拒绝", () => {
		expect(() => buildOfficeBatchProposal({ files: [], operation: docxOperation() })).toThrow(/2–50/);
		expect(() =>
			buildOfficeBatchProposal({
				files: [{ path: "/a.docx", baseSha256: "x" }, { path: "/b.docx", baseSha256: "x" }],
				operation: docxOperation(),
			}),
		).toThrow(/2–50/);
		expect(() =>
			buildOfficeBatchProposal({
				files: [
					{ path: "/a.docx", baseSha256: "a".repeat(64) },
					{ path: "/a.docx", baseSha256: "a".repeat(64) },
				],
				operation: docxOperation(),
			}),
		).toThrow(/2–50/);
	});

	it("任一文件变化 / 缺失 → 整条过期并指出文件", () => {
		const ctx = setup();
		const [a, b] = seed(ctx, ["甲", "乙"]);
		const proposal = buildOfficeBatchProposal({
			files: [
				{ path: a, baseSha256: sha256Bytes(Buffer.from("内容-甲")) },
				{ path: b, baseSha256: sha256Bytes(Buffer.from("内容-乙")) },
			],
			operation: docxOperation(),
		});
		expect(checkFreshness(proposal)).toMatchObject({ stale: false, missing: false });
		writeFileSync(b, "被改过");
		const changed = checkFreshness(proposal);
		expect(changed.stale).toBe(true);
		expect(changed.stalePath).toBe(b);
		rmSync(a);
		expect(checkFreshness(proposal).missing).toBe(true);
	});
});

describe("工具执行", () => {
	it("修订模式：文件不变、建议带文件与 operation、不启动运行时", async () => {
		const ctx = setup();
		const [a, b] = seed(ctx, ["甲", "乙"]);
		const before = [readFileSyncText(a), readFileSyncText(b)];
		const { tool, calls } = makeTool(ctx, { getDocEditMode: () => true });
		const receipt = await run(tool, { paths: ["甲.docx", "乙.docx"], operation: docxOperation() });
		expect(receipt.type).toBe("office_batch_suggestion");
		expect(receipt.files).toHaveLength(2);
		expect(receipt.operation).toEqual(docxOperation());
		expect(calls.ensure).toBe(0);
		expect([readFileSyncText(a), readFileSyncText(b)]).toEqual(before);
		const proposal = readProposal(receipt.id, { dir: ctx.store });
		expect(proposal.files).toHaveLength(2);
	});

	it("直接写回：哈希、引擎目录与 operation 交给批量服务", async () => {
		const ctx = setup();
		seed(ctx, ["甲", "乙"]);
		const { tool, calls } = makeTool(ctx);
		const receipt = await run(tool, { paths: ["甲.docx", "乙.docx"], operation: docxOperation() });
		expect(receipt).toMatchObject({ type: "office_batch_result", count: 2, operationType: "docx-replace" });
		expect(calls.batch).toHaveLength(1);
		expect(calls.batch[0].paths).toEqual(["甲.docx", "乙.docx"]);
		expect(Object.keys(calls.batch[0].expectedSha256)).toHaveLength(2);
		expect(calls.batch[0].engineDirs.docx).toBe("/e/docx");
	});

	it("批量服务失败：原样抛出可诊断错误", async () => {
		const ctx = setup();
		seed(ctx, ["甲", "乙"]);
		const { tool } = makeTool(ctx, {
			applyBatch: async () => {
				const error = new Error("第 2 个文件（乙.docx）失败：找不到原文；整批未写入。");
				error.code = "file-failed";
				throw error;
			},
		});
		await expect(run(tool, { paths: ["甲.docx", "乙.docx"], operation: docxOperation() })).rejects.toThrow(
			/第 2 个文件.*整批未写入/,
		);
	});
});

describe("权限门", () => {
	it("MUTATING 包含 batch_edit", () => {
		expect(MUTATING.has("batch_edit")).toBe(true);
	});
});

function readFileSyncText(path) {
	return readFileSync(path, "utf8");
}
