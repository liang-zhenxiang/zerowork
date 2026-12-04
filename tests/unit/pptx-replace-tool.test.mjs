/**
 * pptx_replace（#560）的工具层测试。
 *
 * 覆盖：参数与路径拒绝、修订模式生成建议（不碰运行时、不写盘）、直接写回的三道闸
 * 与失败中止、审计不记正文、MUTATING 判定，以及接受建议（applyPptxProposal）的
 * 哈希守卫、版本先行与失败保留建议。
 */
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
	applyPptxProposal,
	buildPptxProposal,
	checkFreshness,
	listProposals,
	readProposal,
	saveProposal,
	sha256Bytes,
} from "../../src/main/daemon/doc-edits.js";
import { MUTATING } from "../../src/main/daemon/command-exec.js";
import {
	PPTX_REPLACE_TOOL_NAME,
	createPptxReplaceTool,
	normalizeParams,
} from "../../src/main/daemon/pptx-replace.js";
import { readVersionBytes, readVersionFile, versionKeyOf } from "../../src/main/daemon/version-store.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const FIXTURE = join(ROOT, "tests", "fixtures", "pptx", "text-basic.pptx");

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
		ws: tempDir("zerowork-pptx-tool-ws-"),
		store: tempDir("zerowork-pptx-tool-store-"),
		versions: tempDir("zerowork-pptx-tool-versions-"),
		audit: tempDir("zerowork-pptx-tool-audit-"),
	};
}

function seedPptx(ctx, name = "演示稿.pptx") {
	const absPath = join(ctx.ws, name);
	copyFileSync(FIXTURE, absPath);
	return absPath;
}

function bytesOf(path) {
	return readFileSync(path);
}

function makeTool(ctx, overrides = {}) {
	const calls = { ensure: 0, patch: [], record: [] };
	let registered;
	const options = {
		cwd: ctx.ws,
		engineDir: join(ROOT, "resources", "pptx-engine"),
		getDocEditMode: () => false,
		getSessionId: () => "sess-pptx-tool",
		docsDir: ctx.store,
		versionsDir: ctx.versions,
		auditDir: ctx.audit,
		now: () => 1_700_000_000_000,
		ensure: async () => {
			calls.ensure += 1;
			return { status: "ready", python: "python3" };
		},
		patch: async (req) => {
			calls.patch.push(req);
			return {
				edits: req.edits.length,
				slides: [...new Set(req.edits.map((edit) => edit.slide))].sort((a, b) => a - b),
				entries: 6,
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
	createPptxReplaceTool(options)({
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

function proposalsIn(dir) {
	return listProposals({ dir }).entries;
}

describe("参数与目标校验", () => {
	it("slide / find / replace 不合约时拒绝", () => {
		expect(() => normalizeParams({ path: "a.pptx", slide: 0, find: "x", replace: "y" })).toThrow(/slide/);
		expect(() => normalizeParams({ path: "a.pptx", slide: 1.5, find: "x", replace: "y" })).toThrow(/slide/);
		expect(() => normalizeParams({ path: "a.pptx", slide: 1, find: "", replace: "y" })).toThrow(/find/);
		expect(() => normalizeParams({ path: "a.pptx", slide: 1, find: "x" })).toThrow(/replace/);
		expect(() => normalizeParams({ path: "", slide: 1, find: "x", replace: "y" })).toThrow(/path/);
	});

	it("非 .pptx、工作区外、不存在、超限被拒绝", async () => {
		const ctx = setup();
		seedPptx(ctx);
		const { tool } = makeTool(ctx);
		const docx = join(ctx.ws, "a.docx");
		writeFileSync(docx, "x");
		await expect(run(tool, { path: docx, slide: 1, find: "x", replace: "y" })).rejects.toThrow(/只接受 \.pptx/);
		await expect(run(tool, { path: "../x.pptx", slide: 1, find: "x", replace: "y" })).rejects.toThrow(/工作区内/);
		await expect(
			run(tool, { path: join(ctx.ws, "missing.pptx"), slide: 1, find: "x", replace: "y" }),
		).rejects.toThrow(/不存在/);

		const big = join(ctx.ws, "big.pptx");
		writeFileSync(big, Buffer.from("PK"));
		truncateSync(big, 21 * 1024 * 1024);
		await expect(run(tool, { path: big, slide: 1, find: "x", replace: "y" })).rejects.toThrow(/20 MiB/);
	});
});

describe("修订模式：只生成建议", () => {
	it("文件字节不变；建议带页码 / 原文 / 新文与来源工具，且不启动运行时", async () => {
		const ctx = setup();
		const absPath = seedPptx(ctx);
		const before = bytesOf(absPath);
		const { tool, calls } = makeTool(ctx, { getDocEditMode: () => true });
		const receipt = await run(tool, { path: absPath, slide: 1, find: "本季度营收增长", replace: "本季度净收入增长" });
		expect(receipt.type).toBe("pptx_replace_suggestion");
		expect(receipt.edits[0]).toMatchObject({ slide: 1, find: "本季度营收增长", replace: "本季度净收入增长" });
		expect(receipt.message).toContain("第 1 页");
		expect(receipt.message).toContain("文件尚未修改");
		expect(bytesOf(absPath)).toEqual(before);
		expect(calls.ensure).toBe(0);

		const proposal = readProposal(receipt.id, { dir: ctx.store });
		expect(proposal).toMatchObject({
			kind: "pptx",
			slide: 1,
			find: "本季度营收增长",
			replace: "本季度净收入增长",
			toolName: PPTX_REPLACE_TOOL_NAME,
			sessionId: "sess-pptx-tool",
		});
		expect(proposal.edits).toHaveLength(1);
		const [entry] = proposalsIn(ctx.store);
		expect(entry).toMatchObject({ kind: "pptx", hunkCount: 1, slide: 1 });
	});

	it("edits 多条：一条建议带全部条目，统计按条数", async () => {
		const ctx = setup();
		const absPath = seedPptx(ctx);
		const { tool, calls } = makeTool(ctx, { getDocEditMode: () => true });
		const receipt = await run(tool, {
			path: absPath,
			edits: [
				{ slide: 1, find: "本季度营收增长", replace: "新营收" },
				{ slide: 2, find: "第二页内容", replace: "新第二页" },
			],
		});
		expect(receipt.type).toBe("pptx_replace_suggestion");
		expect(receipt.edits).toHaveLength(2);
		expect(receipt.message).toContain("这 2 处替换");
		const proposal = readProposal(receipt.id, { dir: ctx.store });
		expect(proposal.edits).toHaveLength(2);
		expect(proposalsIn(ctx.store)[0]).toMatchObject({ kind: "pptx", hunkCount: 2 });
		expect(calls.ensure).toBe(0);
	});

	it("buildPptxProposal 拒绝非法页码与空原文", () => {
		const base = { absPath: "/tmp/a.pptx", baseSha256: "a".repeat(64), find: "x", replace: "y" };
		expect(() => buildPptxProposal({ ...base, slide: 0 })).toThrow(/替换条目/);
		expect(() => buildPptxProposal({ ...base, slide: 1, find: "" })).toThrow(/替换条目/);
		expect(() => buildPptxProposal({ ...base, slide: 1, baseSha256: "" })).toThrow(/基准哈希/);
	});

	it("允许空 replace（删除文字）", () => {
		expect(normalizeParams({ path: "a.pptx", slide: 1, find: "x", replace: "" }).edits[0].replace).toBe("");
	});
});

describe("直接写回：三道闸", () => {
	it("顺序 ensure → 版本 → 引擎；回执与审计齐全且不记正文", async () => {
		const ctx = setup();
		const absPath = seedPptx(ctx);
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
			patch: async (req) => {
				order.push("patch");
				calls.patch.push(req);
				return { edits: req.edits.length, slides: [1], entries: 6 };
			},
		});
		const receipt = await run(tool, { path: absPath, slide: 1, find: "本季度营收增长", replace: "本季度净收入增长" });
		expect(order).toEqual(["ensure", "version", "patch"]);
		expect(receipt.type).toBe("pptx_replace_result");
		expect(receipt).toMatchObject({ edits: 1, slides: [1] });
		expect(calls.patch[0]).toMatchObject({ inputPath: absPath, outputPath: absPath });
		expect(calls.patch[0].edits[0]).toMatchObject({
			slide: 1,
			find: "本季度营收增长",
			replace: "本季度净收入增长",
		});
		expect(calls.record[0].input.tool).toBe(PPTX_REPLACE_TOOL_NAME);
		expect(Buffer.compare(calls.record[0].input.bytes, before)).toBe(0);

		const audit = readAudit(ctx.audit);
		expect(audit).toHaveLength(1);
		expect(audit[0]).toMatchObject({ category: "file", outcome: "allowed" });
		expect(audit[0].detail).toContain("演示稿.pptx");
		expect(audit[0].detail).toContain("第 1 页");
		expect(audit[0].detail).not.toContain("本季度营收增长");
		expect(proposalsIn(ctx.store)).toEqual([]);
	});

	it("ensure 期间文件被改 → 哈希守卫拒绝，不留版本、不调引擎", async () => {
		const ctx = setup();
		const absPath = seedPptx(ctx);
		const changed = Buffer.concat([bytesOf(absPath), Buffer.from([0])]);
		const { tool, calls } = makeTool(ctx, {
			ensure: async () => {
				writeFileSync(absPath, changed);
				return { status: "ready", python: "python3" };
			},
		});
		await expect(run(tool, { path: absPath, slide: 1, find: "x", replace: "y" })).rejects.toThrow(/原文已变化/);
		expect(calls.record).toHaveLength(0);
		expect(calls.patch).toHaveLength(0);
	});

	it("版本记录失败 → 中止，不调引擎", async () => {
		const ctx = setup();
		const absPath = seedPptx(ctx);
		const { tool, calls } = makeTool(ctx, {
			recordBinaryVersion: () => ({ recorded: false, skipped: true, reason: "io-error", message: "磁盘已满" }),
		});
		await expect(run(tool, { path: absPath, slide: 1, find: "x", replace: "y" })).rejects.toThrow(/旧版本/);
		expect(calls.patch).toHaveLength(0);
	});

	it("引擎语义拒绝（多处命中）→ 可读引导，且不写盘", async () => {
		const ctx = setup();
		const absPath = seedPptx(ctx);
		const before = bytesOf(absPath);
		const { tool } = makeTool(ctx, {
			patch: async () => {
				const error = new Error("原文在目标幻灯片里命中 2 处");
				error.code = "multiple-matches";
				throw error;
			},
		});
		await expect(run(tool, { path: absPath, slide: 1, find: "重复文字", replace: "x" })).rejects.toThrow(
			/先在 PowerPoint 里处理/,
		);
		expect(bytesOf(absPath)).toEqual(before);
		expect(readAudit(ctx.audit)[0]).toMatchObject({ category: "file", outcome: "failed" });
	});

	it("运行时未就绪 → 中止并给安装指引，不调引擎", async () => {
		const ctx = setup();
		const absPath = seedPptx(ctx);
		const { tool, calls } = makeTool(ctx, {
			ensure: async () => ({ status: "missing", phase: "download", error: "没有网络" }),
		});
		await expect(run(tool, { path: absPath, slide: 1, find: "x", replace: "y" })).rejects.toThrow(/内置运行时/);
		expect(calls.patch).toHaveLength(0);
	});
});

describe("接受建议（applyPptxProposal）", () => {
	function seedProposal(ctx) {
		const absPath = seedPptx(ctx);
		const bytes = bytesOf(absPath);
		const proposal = buildPptxProposal({
			absPath,
			baseSha256: sha256Bytes(bytes),
			slide: 1,
			find: "本季度营收增长",
			replace: "接受后的文字",
			sessionId: "sess-accept-pptx",
			toolName: PPTX_REPLACE_TOOL_NAME,
			at: 1_700_000_000_000,
		});
		saveProposal(proposal, { dir: ctx.store });
		return { absPath, bytes, proposal };
	}

	function acceptOptions(ctx, extra = {}) {
		return {
			python: "/venv/python",
			engineDir: join(ROOT, "resources", "pptx-engine"),
			dir: ctx.store,
			versionsDir: ctx.versions,
			auditDir: ctx.audit,
			now: () => 1_700_000_100_000,
			...extra,
		};
	}

	it("哈希守卫 → 留旧版本 → 引擎替换 → 审计 → 删除建议", async () => {
		const ctx = setup();
		const { absPath, bytes, proposal } = seedProposal(ctx);
		const calls = [];
		const result = await applyPptxProposal(
			proposal.id,
			acceptOptions(ctx, {
				patch: async (req) => {
					calls.push(req);
					return { edits: req.edits.length, slides: [1], entries: 6 };
				},
			}),
		);
		expect(result).toMatchObject({ path: absPath, edits: 1, slides: [1], proposalDeleted: true });
		/* 子集接受走同目录临时副本：patch 的输入输出都是 temp，成功后才 rename 覆盖原文件。 */
		expect(calls[0].inputPath).toBe(calls[0].outputPath);
		expect(calls[0].inputPath).not.toBe(absPath);
		expect(dirname(calls[0].inputPath)).toBe(dirname(absPath));
		expect(calls[0].edits[0]).toMatchObject({ slide: 1, find: "本季度营收增长", replace: "接受后的文字" });
		expect(readProposal(proposal.id, { dir: ctx.store })).toBeUndefined();

		const key = versionKeyOf(absPath);
		const history = readVersionFile(key, { dir: ctx.versions });
		expect(readVersionBytes(key, history.versions[0].id, { dir: ctx.versions }).bytes).toEqual(bytes);
		expect(readAudit(ctx.audit)[0]).toMatchObject({ category: "file", outcome: "allowed" });
	});

	it("子集接受：只把勾选的条目交给引擎", async () => {
		const ctx = setup();
		const absPath = seedPptx(ctx);
		const bytes = bytesOf(absPath);
		const proposal = buildPptxProposal({
			absPath,
			baseSha256: sha256Bytes(bytes),
			edits: [
				{ slide: 1, find: "本季度营收增长", replace: "第一处" },
				{ slide: 2, find: "第二页内容", replace: "第二处" },
			],
			sessionId: "sess-pptx-subset",
			toolName: PPTX_REPLACE_TOOL_NAME,
		});
		saveProposal(proposal, { dir: ctx.store });
		const calls = [];
		const result = await applyPptxProposal(
			proposal.id,
			acceptOptions(ctx, {
				selectedIndices: [1],
				patch: async (req) => {
					calls.push(req);
					return { edits: req.edits.length, slides: [2], entries: 6 };
				},
			}),
		);
		expect(result).toMatchObject({ edits: 1, slides: [2], proposalDeleted: true });
		expect(calls[0].edits).toEqual([{ slide: 2, find: "第二页内容", replace: "第二处" }]);
	});

	it("checkFreshness：pptx 也按字节判定新鲜 / 过期", () => {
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
			applyPptxProposal(proposal.id, acceptOptions(ctx, { patch: async () => void (called += 1) })),
		).rejects.toThrow(/原文已变化/);
		expect(called).toBe(0);
		expect(readProposal(proposal.id, { dir: ctx.store })).not.toBeUndefined();
	});

	it("引擎拒绝（跨 run）→ 错误带上原因，建议保留、文件不变", async () => {
		const ctx = setup();
		const { absPath, bytes, proposal } = seedProposal(ctx);
		await expect(
			applyPptxProposal(
				proposal.id,
				acceptOptions(ctx, {
					patch: async () => {
						const error = new Error("原文被拆在多个 run（a:r）里");
						error.code = "cross-run";
						throw error;
					},
				}),
			),
		).rejects.toThrow(/拆在多个 run.*目标文件没有被修改/);
		expect(bytesOf(absPath)).toEqual(bytes);
		expect(readProposal(proposal.id, { dir: ctx.store })).not.toBeUndefined();
		expect(readAudit(ctx.audit)[0]).toMatchObject({ category: "file", outcome: "failed" });
	});
});

describe("权限门与注册", () => {
	it("MUTATING 集合包含 pptx_replace", () => {
		expect(MUTATING.has("pptx_replace")).toBe(true);
	});
});
