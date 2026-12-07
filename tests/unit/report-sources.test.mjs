/**
 * 成稿来源包（#615）的单测。
 *
 * 重点不是「能读文件」，而是拒绝面：工作区外、目录、超限、不支持格式、重复资料
 * 都必须在读正文之前给出可诊断的错误；来源包本身不携带全文。
 */
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	REPORT_MAX_SOURCES,
	REPORT_SOURCE_MAX_BYTES,
	REPORT_SOURCE_MAX_CHARS,
	ReportSourceError,
	collectReportSources,
	stripContinuation,
} from "../../src/main/daemon/report-sources.js";

let roots = [];

function tempDir(prefix = "zerowork-report-sources-") {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of roots) rmSync(dir, { recursive: true, force: true });
	roots = [];
});

function capture(promise) {
	return promise.then(
		() => null,
		(error) => error,
	);
}

function seed(dir, name, content) {
	const path = join(dir, name);
	writeFileSync(path, content);
	return path;
}

describe("来源包：读取与结构", () => {
	it("md / txt 直接读取：稳定 id、sha256、摘要与全文分离", async () => {
		const ws = tempDir();
		seed(ws, "甲.md", `# 标题\n\n${"前文内容。".repeat(40)}\n\n只在全文里出现的独家细节。`);
		seed(ws, "乙.txt", "第二份资料");

		const result = await collectReportSources({ cwd: ws, paths: ["甲.md", "乙.txt"] });
		expect(result.sources).toHaveLength(2);
		expect(result.sources.map((source) => source.id)).toEqual(["s1", "s2"]);
		expect(result.sources[0]).toMatchObject({
			name: "甲.md",
			ext: ".md",
			truncated: false,
		});
		expect(result.sources[0].sha256).toMatch(/^[0-9a-f]{64}$/u);
		expect(result.sources[0].chars).toBeGreaterThan(0);
		expect(result.sources[0].excerpt).toContain("标题");
		// 全文只出现在 texts 里，不进来源包
		expect(result.texts.s1).toContain("独家细节");
		expect(JSON.stringify(result.sources)).not.toContain("独家细节");
		expect(result.warnings).toEqual([]);
	});

	it("支持绝对路径与相对路径；目录子路径不逃逸", async () => {
		const ws = tempDir();
		mkdirSync(join(ws, "资料"));
		seed(join(ws, "资料"), "a.md", "内容 A");
		const result = await collectReportSources({ cwd: ws, paths: ["资料/a.md"] });
		expect(result.sources[0].path).toBe(join(ws, "资料", "a.md"));
	});

	it("超过 40k 字符截断并给出 warning", async () => {
		const ws = tempDir();
		seed(ws, "long.txt", "字".repeat(REPORT_SOURCE_MAX_CHARS + 100));
		const result = await collectReportSources({ cwd: ws, paths: ["long.txt"] });
		expect(result.sources[0].truncated).toBe(true);
		expect(result.sources[0].chars).toBe(REPORT_SOURCE_MAX_CHARS);
		expect(result.warnings[0]).toContain("内容较长");
	});

	it("Office 文档走注入的提取器：续读提示被去掉、分页拼接", async () => {
		const ws = tempDir();
		const docx = seed(ws, "报告.docx", "PK-dummy");
		const calls = [];
		const extract = async (path, offset, limit) => {
			calls.push({ path, offset, limit });
			if (offset === 1) {
				return {
					text: "第一段\n[已显示第 1-3 字符。继续读请用 offset=4]",
					truncated: true,
					nextOffset: 4,
				};
			}
			return { text: `第二段（offset=${offset}）`, truncated: false, nextOffset: void 0 };
		};
		const result = await collectReportSources({ cwd: ws, paths: ["报告.docx"], extract });
		expect(calls).toHaveLength(2);
		expect(calls[0].path).toBe(docx);
		expect(result.texts.s1).toBe("第一段\n第二段（offset=4）");
		expect(result.texts.s1).not.toContain("继续读");
	});

	it("stripContinuation 只去掉末尾提示行，保留正文分隔", () => {
		expect(stripContinuation("正文 [备注]\n[共 3 页，已显示第 1-2 页。继续读请用 offset=3]")).toBe(
			"正文 [备注]\n",
		);
		expect(stripContinuation("正文 [备注]")).toBe("正文 [备注]");
	});
});

describe("来源包：拒绝面", () => {
	it("空选择、超过 5 份、空路径", async () => {
		const ws = tempDir();
		seed(ws, "a.md", "a");
		expect((await capture(collectReportSources({ cwd: ws, paths: [] }))).code).toBe("bad-request");
		const many = Array.from({ length: REPORT_MAX_SOURCES + 1 }, () => "a.md");
		expect((await capture(collectReportSources({ cwd: ws, paths: many }))).code).toBe("too-many");
		expect((await capture(collectReportSources({ cwd: ws, paths: ["a.md", ""] }))).code).toBe("bad-request");
	});

	it("工作区外 / 不存在 / 目录 / 不支持格式", async () => {
		const ws = tempDir();
		const outside = tempDir("zerowork-report-outside-");
		seed(outside, "x.md", "x");
		seed(ws, "a.md", "a");
		mkdirSync(join(ws, "folder.md"));
		seed(ws, "b.exe", "x");
		expect((await capture(collectReportSources({ cwd: ws, paths: [join(outside, "x.md")] }))).code).toBe(
			"outside-workspace",
		);
		expect((await capture(collectReportSources({ cwd: ws, paths: ["missing.md"] }))).code).toBe("not-found");
		expect((await capture(collectReportSources({ cwd: ws, paths: ["folder.md"] }))).code).toBe("not-a-file");
		expect((await capture(collectReportSources({ cwd: ws, paths: ["b.exe"] }))).code).toBe("unsupported");
	});

	it("单份超过 20 MiB 在读取正文之前拒绝", async () => {
		const ws = tempDir();
		const big = join(ws, "big.md");
		writeFileSync(big, "x");
		truncateSync(big, REPORT_SOURCE_MAX_BYTES + 1);
		const error = await capture(collectReportSources({ cwd: ws, paths: ["big.md"] }));
		expect(error).toBeInstanceOf(ReportSourceError);
		expect(error.code).toBe("too-large");
	});

	it("内容完全相同的两份资料被拒绝", async () => {
		const ws = tempDir();
		seed(ws, "a.md", "same");
		seed(ws, "b.md", "same");
		expect((await capture(collectReportSources({ cwd: ws, paths: ["a.md", "b.md"] }))).code).toBe("duplicate");
	});
});
