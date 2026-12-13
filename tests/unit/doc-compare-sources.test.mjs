/**
 * src/main/daemon/doc-compare-sources.js 的单元测试。
 *
 * 这一层只 stat、不读正文，因此测试全部在临时目录里造文件即可。要钉住的四条：
 *   · 扩展名白名单（.md / .markdown / .txt / .docx）与跳过目录；
 *   · 深度与条数上限（达到上限必须置 truncated：静默截断会让用户以为「工作区
 *     就这些文件」）；
 *   · 不跟随符号链接（与对照引擎同一条安全口径）；
 *   · 排序确定（mtime 降序，同时间戳按路径定序）。
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listComparableFiles } from "../../src/main/daemon/doc-compare-sources.js";

let roots = [];

function tempDir() {
	const dir = mkdtempSync(join(tmpdir(), "zerowork-doc-compare-sources-"));
	roots.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of roots) rmSync(dir, { recursive: true, force: true });
	roots = [];
});

function writeFile(dir, relativePath, content = "内容") {
	const path = join(dir, relativePath);
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, content, "utf8");
	return path;
}

function names(result) {
	return result.files.map((file) => file.name);
}

describe("扩展名白名单", () => {
	it("列出 .md / .markdown / .txt / .docx，忽略其他文件", () => {
		const dir = tempDir();
		writeFile(dir, "a.md");
		writeFile(dir, "b.markdown");
		writeFile(dir, "c.txt");
		writeFile(dir, "d.docx");
		writeFile(dir, "e.pdf");
		writeFile(dir, "f.exe");
		writeFile(dir, "README");
		const result = listComparableFiles(dir);
		expect(names(result).sort()).toEqual(["a.md", "b.markdown", "c.txt", "d.docx"]);
		expect(result.truncated).toBe(false);
		expect(result.skipped).toBe(0);
	});

	it("扩展名大小写不敏感", () => {
		const dir = tempDir();
		writeFile(dir, "A.MD");
		writeFile(dir, "B.Docx");
		expect(names(listComparableFiles(dir)).sort()).toEqual(["A.MD", "B.Docx"]);
	});

	it("返回相对路径 / name / dir / size / mtime", () => {
		const dir = tempDir();
		const abs = writeFile(dir, join("docs", "周报.md"), "# 周报\n");
		const result = listComparableFiles(dir);
		expect(result.files).toHaveLength(1);
		expect(result.files[0]).toMatchObject({
			path: join("docs", "周报.md"),
			name: "周报.md",
			dir: "docs",
			size: Buffer.byteLength("# 周报\n"),
		});
		expect(typeof result.files[0].mtime).toBe("number");
		expect(result.files[0].mtime).toBeGreaterThan(0);
		expect(result.files[0].path).not.toBe(abs);
	});

	it("根目录下的文件 dir 是「.」", () => {
		const dir = tempDir();
		writeFile(dir, "root.md");
		expect(listComparableFiles(dir).files[0].dir).toBe(".");
	});
});

describe("跳过目录", () => {
	it("不进入 .git / node_modules / out / release / artifacts / .zerowork", () => {
		const dir = tempDir();
		for (const skipped of [".git", "node_modules", "out", "release", "artifacts", ".zerowork"]) {
			writeFile(dir, join(skipped, "hidden.md"));
		}
		writeFile(dir, "visible.md");
		expect(names(listComparableFiles(dir))).toEqual(["visible.md"]);
	});

	it("同名目录在更深层同样跳过", () => {
		const dir = tempDir();
		writeFile(dir, join("docs", "node_modules", "hidden.md"));
		writeFile(dir, join("docs", "kept.md"));
		expect(names(listComparableFiles(dir))).toEqual(["kept.md"]);
	});
});

describe("上限", () => {
	it("超过 maxFiles 截断并置 truncated", () => {
		const dir = tempDir();
		for (let i = 0; i < 5; i += 1) writeFile(dir, `file-${i}.md`);
		const result = listComparableFiles(dir, { maxFiles: 3 });
		expect(result.files).toHaveLength(3);
		expect(result.truncated).toBe(true);
	});

	it("恰好达到上限不算截断（没有更多文件）", () => {
		const dir = tempDir();
		for (let i = 0; i < 3; i += 1) writeFile(dir, `file-${i}.md`);
		const result = listComparableFiles(dir, { maxFiles: 3 });
		expect(result.files).toHaveLength(3);
		expect(result.truncated).toBe(false);
	});

	it("超过 maxDepth 的目录不遍历", () => {
		const dir = tempDir();
		writeFile(dir, "level-1.md");
		writeFile(dir, join("a", "level-2.md"));
		writeFile(dir, join("a", "b", "level-3.md"));
		writeFile(dir, join("a", "b", "c", "level-4.md"));
		writeFile(dir, join("a", "b", "c", "d", "level-5.md"));
		const result = listComparableFiles(dir, { maxDepth: 2 });
		expect(names(result).sort()).toEqual(["level-1.md", "level-2.md"]);
	});

	it("默认深度为 4", () => {
		const dir = tempDir();
		writeFile(dir, "level-1.md");
		writeFile(dir, join("a", "b", "c", "d", "level-5.md"));
		const result = listComparableFiles(dir);
		expect(names(result)).toEqual(["level-1.md"]);
	});
});

describe("排序", () => {
	it("按 mtime 降序", () => {
		const dir = tempDir();
		const oldFile = writeFile(dir, "old.md");
		const newFile = writeFile(dir, "new.md");
		utimesSync(oldFile, new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
		utimesSync(newFile, new Date("2024-01-01T00:00:00Z"), new Date("2024-01-01T00:00:00Z"));
		expect(names(listComparableFiles(dir))).toEqual(["new.md", "old.md"]);
	});

	it("同一时间戳按路径定序（可复现）", () => {
		const dir = tempDir();
		const a = writeFile(dir, "b.md");
		const b = writeFile(dir, "a.md");
		const at = new Date("2024-01-01T00:00:00Z");
		utimesSync(a, at, at);
		utimesSync(b, at, at);
		expect(names(listComparableFiles(dir))).toEqual(["a.md", "b.md"]);
	});
});

describe("边界", () => {
	it("空 / 非字符串工作区返回空清单", () => {
		expect(listComparableFiles("")).toEqual({ files: [], truncated: false, skipped: 0 });
		expect(listComparableFiles(undefined)).toEqual({ files: [], truncated: false, skipped: 0 });
	});

	it("目录不存在返回空清单（空态，不是错误）", () => {
		const dir = tempDir();
		expect(listComparableFiles(join(dir, "missing"))).toEqual({ files: [], truncated: false, skipped: 0 });
	});

	it("相对路径的工作区也能被解析", () => {
		const dir = tempDir();
		writeFile(dir, "a.md");
		const cwd = process.cwd();
		process.chdir(dir);
		try {
			expect(names(listComparableFiles("."))).toEqual(["a.md"]);
		} finally {
			process.chdir(cwd);
		}
	});

	it.skipIf(process.platform === "win32")("符号链接不跟随（文件与目录都不列）", () => {
		const dir = tempDir();
		const realDir = join(dir, "real");
		mkdirSync(realDir, { recursive: true });
		writeFile(realDir, "inside.md");
		symlinkSync(join(realDir, "inside.md"), join(dir, "link.md"));
		symlinkSync(realDir, join(dir, "linked-dir"));
		const result = listComparableFiles(dir);
		expect(names(result)).toEqual(["inside.md"]);
		expect(result.files[0].path).toBe(join("real", "inside.md"));
	});
});
