/**
 * 工作区知识库索引与检索（#640）单测。
 *
 * 重点：分块边界、中英混合分词、BM25 排序、增量复用、坏索引与上限。
 * 提取器用注入替身，测试不依赖 Python / officeparser。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	KNOWLEDGE_CHUNK_CHARS,
	KNOWLEDGE_MAX_FILES,
	KNOWLEDGE_MAX_FILE_BYTES,
	buildKnowledgeIndex,
	chunkText,
	knowledgeIndexPath,
	knowledgeStatus,
	readKnowledgeIndex,
	scanWorkspace,
	searchKnowledge,
	tokenize,
} from "../../src/main/daemon/knowledge-index.js";

let roots = [];

function tempDir(prefix = "zerowork-knowledge-") {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of roots) rmSync(dir, { recursive: true, force: true });
	roots = [];
});

function setup() {
	const workspace = tempDir("zerowork-knowledge-ws-");
	const dir = tempDir("zerowork-knowledge-index-");
	return { workspace, dir };
}

function write(workspace, name, content) {
	writeFileSync(join(workspace, name), content);
}

function emptyExtract() {
	return async () => ({ text: "", truncated: false, nextOffset: void 0 });
}

describe("分块与分词", () => {
	it("长文本切成约 800 字、有重叠、优先换行", () => {
		const text = `${"甲".repeat(500)}\n${"乙".repeat(700)}`;
		const chunks = chunkText(text);
		expect(chunks.length).toBeGreaterThan(1);
		expect(chunks[0].end).toBe(501);
		expect(chunks[0].text.endsWith("\n")).toBe(true);
		expect(chunks[1].start).toBeLessThan(chunks[0].end);
		expect(chunks.at(-1).end).toBe(text.length);
		expect(chunks.every((chunk) => chunk.text.length <= KNOWLEDGE_CHUNK_CHARS)).toBe(true);
	});

	it("短文本只有一块；空文本没有块", () => {
		expect(chunkText("短文本")).toEqual([{ start: 0, end: 3, text: "短文本" }]);
		expect(chunkText("")).toEqual([]);
	});

	it("分词：CJK 二元组 + ASCII 词 + 数字", () => {
		expect(tokenize("Q4营收增长12%")).toEqual(["q4", "营收", "收增", "增长", "12"]);
		expect(tokenize("单")).toEqual(["单"]);
		expect(tokenize("a")).toEqual([]);
		expect(tokenize("Hello world_2")).toEqual(["hello", "world_2"]);
	});
});

describe("扫描", () => {
	it("跳过隐藏目录 / node_modules / 不支持类型，路径用 /", () => {
		const { workspace } = setup();
		write(workspace, "a.md", "a");
		write(workspace, "n.exe", "x");
		writeFileSync(join(workspace, ".hidden.md"), "x");
		mkdirSync(join(workspace, "node_modules"));
		writeFileSync(join(workspace, "node_modules", "x.md"), "x");
		expect(scanWorkspace(workspace)).toEqual(["a.md"]);
	});
});

describe("建立索引与检索", () => {
	it("md/txt 直接索引；BM25 命中与文件名", async () => {
		const { workspace, dir } = setup();
		write(workspace, "营收.md", "Q4 营收 1280 万，环比增长 12%。客户反馈良好。");
		write(workspace, "客户.md", "客户最关心交付速度与售后响应。");
		const index = await buildKnowledgeIndex({ workspace, dir, now: 1_700_000_000_000 });
		expect(index.files).toHaveLength(2);
		expect(index.chunks.length).toBeGreaterThan(0);
		expect(index.builtAt).toBe(1_700_000_000_000);

		const result = searchKnowledge(workspace, "营收增长", { dir });
		expect(result.chunks.length).toBeGreaterThan(0);
		expect(result.chunks[0].name).toBe("营收.md");
		expect(result.chunks[0].text).toContain("1280");
		expect(result.chunks[0].score).toBeGreaterThan(0);

		const none = searchKnowledge(workspace, "完全无关的词汇", { dir });
		expect(none.chunks).toEqual([]);
		expect(none.reason).toBe("no-match");
	});

	it("状态只回摘要；空索引 needsRebuild", async () => {
		const { workspace, dir } = setup();
		const before = knowledgeStatus(workspace, { dir });
		expect(before).toMatchObject({ fileCount: 0, chunkCount: 0, needsRebuild: true });
		await buildKnowledgeIndex({ workspace, dir });
		const after = knowledgeStatus(workspace, { dir });
		expect(after).toMatchObject({ fileCount: 0, chunkCount: 0, needsRebuild: false });
	});

	it("Office 文档用注入提取器；增量未变文件不重复提取", async () => {
		const { workspace, dir } = setup();
		writeFileSync(join(workspace, "报告.docx"), "dummy-bytes");
		let calls = 0;
		const extract = async () => {
			calls += 1;
			return { text: "Q4 营收增长 12%", truncated: false, nextOffset: void 0 };
		};
		await buildKnowledgeIndex({ workspace, dir, extract });
		expect(calls).toBe(1);
		await buildKnowledgeIndex({ workspace, dir, extract });
		expect(calls).toBe(1, "未变文件不该再次解析");
		writeFileSync(join(workspace, "报告.docx"), "changed-bytes");
		await buildKnowledgeIndex({ workspace, dir, extract });
		expect(calls).toBe(2, "变更文件应重新解析");
	});

	it("chunk id 在重建/增量后仍唯一且连续", async () => {
		const { workspace, dir } = setup();
		write(workspace, "a.md", "营收增长");
		write(workspace, "b.md", "客户反馈");
		await buildKnowledgeIndex({ workspace, dir });
		const again = await buildKnowledgeIndex({ workspace, dir });
		const ids = again.chunks.map((chunk) => chunk.id);
		expect(new Set(ids).size).toBe(ids.length);
		expect(ids).toEqual(ids.map((_, index) => `k${index + 1}`));
	});

	it("删除文件后从索引移除", async () => {
		const { workspace, dir } = setup();
		write(workspace, "a.md", "营收增长");
		write(workspace, "b.md", "客户反馈");
		await buildKnowledgeIndex({ workspace, dir });
		rmSync(join(workspace, "b.md"));
		const index = await buildKnowledgeIndex({ workspace, dir });
		expect(index.files.map((file) => file.path)).toEqual(["a.md"]);
	});

	it("坏索引当空并提示重建", async () => {
		const { workspace, dir } = setup();
		writeFileSync(knowledgeIndexPath(workspace, dir), "{not json");
		const read = readKnowledgeIndex(workspace, { dir });
		expect(read.needsRebuild).toBe(true);
		expect(read.reason).toBe("corrupt");
		expect(knowledgeStatus(workspace, { dir }).needsRebuild).toBe(true);
	});
});

describe("上限与跳过", () => {
	it("超过 50 个文件记录跳过原因", async () => {
		const { workspace, dir } = setup();
		for (let index = 0; index < KNOWLEDGE_MAX_FILES + 2; index += 1) {
			write(workspace, `${String(index).padStart(3, "0")}.md`, `第 ${index} 份`);
		}
		const built = await buildKnowledgeIndex({ workspace, dir, extract: emptyExtract() });
		expect(built.files).toHaveLength(KNOWLEDGE_MAX_FILES);
		expect(built.skipped.some((item) => item.reason.includes("上限"))).toBe(true);
	});

	it("单文件超过 20 MiB 被跳过", async () => {
		const { workspace, dir } = setup();
		const big = join(workspace, "big.md");
		writeFileSync(big, "x");
		truncateSync(big, KNOWLEDGE_MAX_FILE_BYTES + 1);
		const built = await buildKnowledgeIndex({ workspace, dir, extract: emptyExtract() });
		expect(built.skipped[0]).toMatchObject({ path: "big.md" });
		expect(built.skipped[0].reason).toContain("20 MiB");
	});

	it("解析失败的文件被跳过，其余继续", async () => {
		const { workspace, dir } = setup();
		writeFileSync(join(workspace, "坏.docx"), "x");
		write(workspace, "好.md", "营收增长");
		const extract = async () => {
			throw new Error("解析失败");
		};
		const built = await buildKnowledgeIndex({ workspace, dir, extract });
		expect(built.files.map((file) => file.path)).toEqual(["好.md"]);
		expect(built.skipped.some((item) => item.path === "坏.docx")).toBe(true);
	});
});

describe("索引持久化", () => {
	it("写入后文件存在且可读回", async () => {
		const { workspace, dir } = setup();
		write(workspace, "a.md", "营收增长");
		await buildKnowledgeIndex({ workspace, dir });
		const raw = JSON.parse(readFileSync(knowledgeIndexPath(workspace, dir), "utf8"));
		expect(raw.chunks[0].path).toBe("a.md");
		expect(raw.workspace).toBe(workspace);
	});
});
