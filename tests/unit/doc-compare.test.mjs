/**
 * src/main/daemon/doc-compare.js 的单元测试。
 *
 * 为什么值得单独测：对照结果是界面、AI 引用核验与审阅单导出的共同输入。
 * 它写错的形态不是崩溃，而是「看起来对、统计却不对」—— 例如 CRLF 被当成
 * 内容差异、相同内容仍返回满屏 equal 行、预算超限时静默只比了前几段。
 * 这些都只能在纯函数层钉住，起 GUI 反而看不清。
 *
 * docx 路径全部注入假 extract：本测试要验证的是「续读循环、提示行剥离、
 * 失败映射、临时文件清理」，不是 officeparser 本身（那由 doc-extract-office 覆盖）。
 */
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { compareDocuments } from "../../src/main/daemon/doc-compare.js";

let roots = [];

function tempDir() {
	const dir = mkdtempSync(join(tmpdir(), "zerowork-doc-compare-"));
	roots.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of roots) rmSync(dir, { recursive: true, force: true });
	roots = [];
});

function writeText(dir, name, content) {
	const path = join(dir, name);
	writeFileSync(path, content, "utf8");
	return path;
}

/** 文本来源的常用简写：两侧都是工作区文件。 */
function compareText(dir, leftName, leftText, rightName, rightText, extra = {}) {
	writeText(dir, leftName, leftText);
	writeText(dir, rightName, rightText);
	return compareDocuments({
		left: { kind: "file", path: leftName },
		right: { kind: "file", path: rightName },
		workspaceDir: dir,
		...extra,
	});
}

function rowKinds(result) {
	return result.rows.map((row) => row.kind);
}

function joined(segments) {
	return segments.map((segment) => segment.text).join("");
}

describe("相同内容", () => {
	it("完全相同的文本返回 identical:true、rows:[]、stats 全 0", async () => {
		const dir = tempDir();
		const response = await compareText(dir, "a.txt", "第一段\nHello world\n共同段落", "b.txt", "第一段\nHello world\n共同段落");
		expect(response.ok).toBe(true);
		const result = response.result;
		expect(result.identical).toBe(true);
		expect(result.rows).toEqual([]);
		expect(result.stats).toEqual({ added: 0, removed: 0, changed: 0 });
		expect(result.left.paragraphs).toBe(3);
		expect(result.right.paragraphs).toBe(3);
		expect(result.left.name).toBe("a.txt");
		expect(result.left.sha256).toMatch(/^[0-9a-f]{64}$/);
	});

	it("CRLF 与 LF 视为相同（换行归一）", async () => {
		const dir = tempDir();
		const response = await compareText(dir, "a.md", "第一行\r\n第二行\r\n", "b.md", "第一行\n第二行\n");
		expect(response.ok).toBe(true);
		expect(response.result.identical).toBe(true);
		expect(response.result.rows).toEqual([]);
	});

	it("空文档与空文档相同，段数为 0", async () => {
		const dir = tempDir();
		const response = await compareText(dir, "a.txt", "", "b.txt", "");
		expect(response.ok).toBe(true);
		expect(response.result.identical).toBe(true);
		expect(response.result.rows).toEqual([]);
		expect(response.result.left.paragraphs).toBe(0);
	});
});

describe("段落对齐", () => {
	it("纯插入：多出一行 insert，added 计数正确", async () => {
		const dir = tempDir();
		const response = await compareText(dir, "a.txt", "A\nB", "b.txt", "A\nNEW\nB");
		expect(response.ok).toBe(true);
		const result = response.result;
		expect(rowKinds(result)).toEqual(["equal", "insert", "equal"]);
		expect(result.stats).toEqual({ added: 1, removed: 0, changed: 0 });
		const insert = result.rows[1];
		expect(insert.leftNo).toBeNull();
		expect(insert.rightNo).toBe(2);
		expect(insert.left).toEqual([]);
		expect(insert.right).toEqual([{ text: "NEW", kind: "ins" }]);
	});

	it("纯删除：少了一行 delete，removed 计数正确", async () => {
		const dir = tempDir();
		const response = await compareText(dir, "a.txt", "A\nB\nC", "b.txt", "A\nC");
		expect(response.ok).toBe(true);
		const result = response.result;
		expect(rowKinds(result)).toEqual(["equal", "delete", "equal"]);
		expect(result.stats).toEqual({ added: 0, removed: 1, changed: 0 });
		const removed = result.rows[1];
		expect(removed.leftNo).toBe(2);
		expect(removed.rightNo).toBeNull();
		expect(removed.right).toEqual([]);
	});

	it("整段替换：配对成 change，内联片段拼回两侧原文", async () => {
		const dir = tempDir();
		const response = await compareText(dir, "a.txt", "旧的一段\n共同", "b.txt", "全新的一段\n共同");
		expect(response.ok).toBe(true);
		const result = response.result;
		expect(rowKinds(result)).toEqual(["change", "equal"]);
		expect(result.stats).toEqual({ added: 0, removed: 0, changed: 1 });
		const change = result.rows[0];
		expect(joined(change.left)).toBe("旧的一段");
		expect(joined(change.right)).toBe("全新的一段");
		expect(change.leftNo).toBe(1);
		expect(change.rightNo).toBe(1);
	});

	it("中英文混排的局部改动给出字符级内联片段", async () => {
		const dir = tempDir();
		const response = await compareText(dir, "a.txt", "Hello world", "b.txt", "Hello brave world");
		expect(response.ok).toBe(true);
		const change = response.result.rows[0];
		expect(change.kind).toBe("change");
		// 两侧片段按顺序拼起来必须等于原文，否则高亮会与内容错位。
		expect(joined(change.left)).toBe("Hello world");
		expect(joined(change.right)).toBe("Hello brave world");
		expect(change.right.some((segment) => segment.kind === "ins" && segment.text.includes("brave"))).toBe(true);
		expect(change.left.every((segment) => segment.kind === "same" || segment.kind === "del")).toBe(true);
	});

	it("单侧空文档：另一端全是 insert", async () => {
		const dir = tempDir();
		const response = await compareText(dir, "a.txt", "", "b.txt", "只有一段");
		expect(response.ok).toBe(true);
		const result = response.result;
		expect(result.identical).toBe(false);
		expect(result.rows).toHaveLength(1);
		expect(result.rows[0].kind).toBe("insert");
		expect(result.left.paragraphs).toBe(0);
	});
});

describe("上限与截断", () => {
	it("超过 maxParagraphs：truncated + paragraph-limit，保留真实段数", async () => {
		const dir = tempDir();
		const response = await compareText(dir, "a.txt", "A\nB\nC", "b.txt", "A\nB\nC", {
			limits: { maxParagraphs: 2 },
		});
		expect(response.ok).toBe(true);
		const result = response.result;
		expect(result.truncated).toBe(true);
		expect(result.truncatedReason).toBe("paragraph-limit");
		expect(result.left.paragraphs).toBe(3);
		expect(result.rows).toHaveLength(2);
	});

	it("超过 DP 预算：按索引退化对齐，truncated + diff-budget", async () => {
		const dir = tempDir();
		const response = await compareText(dir, "a.txt", "A\nB", "b.txt", "A\nC", {
			limits: { maxDpCells: 1 },
		});
		expect(response.ok).toBe(true);
		const result = response.result;
		expect(result.truncated).toBe(true);
		expect(result.truncatedReason).toBe("diff-budget");
		expect(rowKinds(result)).toEqual(["equal", "change"]);
		expect(result.stats).toEqual({ added: 0, removed: 0, changed: 1 });
	});

	it("正文超过 maxTextBytes：只对照前缀并置 text-limit，size 仍是真实字节数", async () => {
		const dir = tempDir();
		const content = "abcdefghijklmnop";
		const response = await compareText(dir, "a.txt", content, "b.txt", content, {
			limits: { maxTextBytes: 10 },
		});
		expect(response.ok).toBe(true);
		const result = response.result;
		expect(result.truncated).toBe(true);
		expect(result.truncatedReason).toBe("text-limit");
		expect(result.left.size).toBe(Buffer.byteLength(content));
		// 截断前缀相同也不能声称「完全相同」—— 后面还有没看到的内容。
		expect(result.identical).toBe(false);
		expect(joined(result.rows[0].left)).toBe("abcdefghij");
	});

	it("单段超过 inlineMaxChars：退化为整段 del/ins", async () => {
		const dir = tempDir();
		const response = await compareText(dir, "a.txt", "abcd", "b.txt", "abef", {
			limits: { inlineMaxChars: 2 },
		});
		expect(response.ok).toBe(true);
		const change = response.result.rows[0];
		expect(change.kind).toBe("change");
		expect(change.left).toEqual([{ text: "abcd", kind: "del" }]);
		expect(change.right).toEqual([{ text: "abef", kind: "ins" }]);
	});
});

describe("文件来源的边界", () => {
	it("工作区外的相对路径被拒绝", async () => {
		const dir = tempDir();
		const outside = join(dirname(dir), "outside-doc-compare.txt");
		writeFileSync(outside, "越界内容", "utf8");
		try {
			const response = await compareDocuments({
				left: { kind: "file", path: outside },
				right: { kind: "file", path: outside },
				workspaceDir: dir,
			});
			expect(response).toMatchObject({ ok: false, reason: "outside-workspace" });
		} finally {
			rmSync(outside, { force: true });
		}
	});

	it("工作区外的 .. 路径被拒绝", async () => {
		const dir = tempDir();
		const response = await compareDocuments({
			left: { kind: "file", path: "../escape.txt" },
			right: { kind: "file", path: "../escape.txt" },
			workspaceDir: dir,
		});
		expect(response).toMatchObject({ ok: false, reason: "outside-workspace" });
	});

	it.skipIf(process.platform === "win32")("符号链接被拒绝（不跟随）", async () => {
		const dir = tempDir();
		const real = writeText(dir, "real.txt", "真实文件");
		symlinkSync(real, join(dir, "link.txt"));
		const response = await compareDocuments({
			left: { kind: "file", path: "link.txt" },
			right: { kind: "file", path: "real.txt" },
			workspaceDir: dir,
		});
		expect(response).toMatchObject({ ok: false, reason: "symlink" });
	});

	it("缺失文件返回 missing", async () => {
		const dir = tempDir();
		writeText(dir, "right.txt", "内容");
		const response = await compareDocuments({
			left: { kind: "file", path: "nope.txt" },
			right: { kind: "file", path: "right.txt" },
			workspaceDir: dir,
		});
		expect(response).toMatchObject({ ok: false, reason: "missing" });
	});

	it("不支持的扩展名返回 unsupported，并列出支持格式", async () => {
		const dir = tempDir();
		writeText(dir, "a.pdf", "%PDF-1.7");
		writeText(dir, "b.txt", "内容");
		const response = await compareDocuments({
			left: { kind: "file", path: "a.pdf" },
			right: { kind: "file", path: "b.txt" },
			workspaceDir: dir,
		});
		expect(response).toMatchObject({ ok: false, reason: "unsupported" });
		expect(response.message).toContain(".docx");
	});

	it("文本文件含 NUL 字节时按二进制拒绝，而不是解出乱码", async () => {
		const dir = tempDir();
		writeFileSync(join(dir, "a.txt"), Buffer.from([0x41, 0x00, 0x42]));
		writeText(dir, "b.txt", "内容");
		const response = await compareDocuments({
			left: { kind: "file", path: "a.txt" },
			right: { kind: "file", path: "b.txt" },
			workspaceDir: dir,
		});
		expect(response).toMatchObject({ ok: false, reason: "unsupported" });
		expect(response.message).toContain("二进制");
	});

	it("非法来源形态返回 invalid-source，不抛异常", async () => {
		const dir = tempDir();
		const response = await compareDocuments({
			left: { kind: "clipboard", text: "x" },
			right: { kind: "file", path: "b.txt" },
			workspaceDir: dir,
		});
		expect(response).toMatchObject({ ok: false, reason: "invalid-source" });
	});
});

describe("版本快照来源", () => {
	const KEY = "0123456789abcdef";

	function versionMeta(path) {
		return () => ({ key: KEY, path, skipped: 0, versions: [] });
	}

	it("文本版本可读，name 取原文件名", async () => {
		const dir = tempDir();
		writeText(dir, "b.txt", "第一行\n第二行");
		const bytes = Buffer.from("第一行\n第二行", "utf8");
		const response = await compareDocuments({
			left: { kind: "version", key: KEY, versionId: "1" },
			right: { kind: "file", path: "b.txt" },
			workspaceDir: dir,
			readVersionMeta: versionMeta("/virtual/旧稿.md"),
			readVersion: () => ({ ok: true, bytes, at: 1 }),
		});
		expect(response.ok).toBe(true);
		const result = response.result;
		expect(result.identical).toBe(true);
		expect(result.left.name).toBe("旧稿.md");
		expect(result.left.size).toBe(bytes.length);
		expect(result.left.sha256).toMatch(/^[0-9a-f]{64}$/);
	});

	it("版本读不到返回 version-missing", async () => {
		const dir = tempDir();
		writeText(dir, "b.txt", "内容");
		const response = await compareDocuments({
			left: { kind: "version", key: KEY, versionId: "9" },
			right: { kind: "file", path: "b.txt" },
			workspaceDir: dir,
			readVersionMeta: versionMeta("/virtual/旧稿.md"),
			readVersion: () => ({ ok: false, reason: "no-such-version" }),
		});
		expect(response).toMatchObject({ ok: false, reason: "version-missing" });
	});

	it("版本 key 形态非法返回 invalid-source", async () => {
		const dir = tempDir();
		const response = await compareDocuments({
			left: { kind: "version", key: "not-a-key", versionId: "1" },
			right: { kind: "file", path: "b.txt" },
			workspaceDir: dir,
		});
		expect(response).toMatchObject({ ok: false, reason: "invalid-source" });
	});

	it("docx 版本写临时文件后清理，表格文本按段落参与对照", async () => {
		const dir = tempDir();
		const tableText = "姓名\t分数\n张三\t90";
		writeText(dir, "b.txt", tableText);
		let tempPath;
		let callCount = 0;
		const extract = async (path) => {
			callCount += 1;
			tempPath = path;
			return { text: tableText, truncated: false };
		};
		const response = await compareDocuments({
			left: { kind: "version", key: KEY, versionId: "2" },
			right: { kind: "file", path: "b.txt" },
			workspaceDir: dir,
			readVersionMeta: versionMeta("/virtual/成绩.docx"),
			readVersion: () => ({ ok: true, bytes: Buffer.from([0x50, 0x4b, 0x03, 0x04]), at: 2 }),
			extract,
		});
		expect(response.ok).toBe(true);
		expect(response.result.identical).toBe(true);
		expect(response.result.left.name).toBe("成绩.docx");
		expect(callCount).toBe(1);
		expect(tempPath.endsWith(".docx")).toBe(true);
		// finally 必须删掉整个 mkdtemp 目录，不能只删文件。
		expect(existsSync(dirname(tempPath))).toBe(false);
	});

	it("docx 版本提取失败时临时目录同样被清理", async () => {
		const dir = tempDir();
		writeText(dir, "b.txt", "内容");
		let tempPath;
		const extract = async (path) => {
			tempPath = path;
			throw Object.assign(new Error("文档结构损坏"), { code: "corrupt" });
		};
		const response = await compareDocuments({
			left: { kind: "version", key: KEY, versionId: "3" },
			right: { kind: "file", path: "b.txt" },
			workspaceDir: dir,
			readVersionMeta: versionMeta("/virtual/坏文件.docx"),
			readVersion: () => ({ ok: true, bytes: Buffer.from([0x50, 0x4b, 0x03, 0x04]), at: 3 }),
			extract,
		});
		expect(response).toMatchObject({ ok: false, reason: "corrupt" });
		expect(existsSync(dirname(tempPath))).toBe(false);
	});
});

describe("docx 提取路径", () => {
	function writeDummyDocx(dir, name = "a.docx") {
		const path = join(dir, name);
		writeFileSync(path, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]));
		return path;
	}

	it("按 offset 循环续读，并剥掉引擎追加的续读提示行", async () => {
		const dir = tempDir();
		writeDummyDocx(dir);
		writeText(dir, "b.txt", "AAABBB\nCCC");
		const offsets = [];
		const extract = async (_path, offset) => {
			offsets.push(offset);
			if (offset === 1) {
				return {
					text: "AAA\n[已显示第 1-3 字符。继续读请用 offset=4]",
					truncated: true,
					nextOffset: 4,
				};
			}
			return { text: "BBB\nCCC", truncated: false };
		};
		const response = await compareDocuments({
			left: { kind: "file", path: "a.docx" },
			right: { kind: "file", path: "b.txt" },
			workspaceDir: dir,
			extract,
		});
		expect(response.ok).toBe(true);
		expect(offsets).toEqual([1, 4]);
		expect(response.result.identical).toBe(true);
	});

	it("加密 docx 映射为 encrypted", async () => {
		const dir = tempDir();
		writeDummyDocx(dir);
		writeText(dir, "b.txt", "内容");
		const extract = async () => {
			throw Object.assign(new Error("文件已加密，无法读取"), { code: "encrypted" });
		};
		const response = await compareDocuments({
			left: { kind: "file", path: "a.docx" },
			right: { kind: "file", path: "b.txt" },
			workspaceDir: dir,
			extract,
		});
		expect(response).toMatchObject({ ok: false, reason: "encrypted" });
	});

	it("损坏 docx 映射为 corrupt，不抛未捕获异常", async () => {
		const dir = tempDir();
		writeDummyDocx(dir);
		writeText(dir, "b.txt", "内容");
		const extract = async () => {
			throw Object.assign(new Error("zip 结构损坏"), { code: "corrupt" });
		};
		const response = await compareDocuments({
			left: { kind: "file", path: "a.docx" },
			right: { kind: "file", path: "b.txt" },
			workspaceDir: dir,
			extract,
		});
		expect(response).toMatchObject({ ok: false, reason: "corrupt" });
	});

	it("提取器声称截断却不给续读位置时返回 extract-failed，而不是静默只读一半", async () => {
		const dir = tempDir();
		writeDummyDocx(dir);
		writeText(dir, "b.txt", "内容");
		const extract = async () => ({ text: "半截", truncated: true });
		const response = await compareDocuments({
			left: { kind: "file", path: "a.docx" },
			right: { kind: "file", path: "b.txt" },
			workspaceDir: dir,
			extract,
		});
		expect(response).toMatchObject({ ok: false, reason: "extract-failed" });
	});

	it("提取器返回空文档时不报错，按空文档参与对照", async () => {
		const dir = tempDir();
		writeDummyDocx(dir);
		writeText(dir, "b.txt", "");
		const extract = async () => ({ text: "", truncated: false });
		const response = await compareDocuments({
			left: { kind: "file", path: "a.docx" },
			right: { kind: "file", path: "b.txt" },
			workspaceDir: dir,
			extract,
		});
		expect(response.ok).toBe(true);
		expect(response.result.identical).toBe(true);
	});
});

describe("结果形状", () => {
	it("不依赖临时目录之外的模块状态：只读文件，不修改源文件", async () => {
		const dir = tempDir();
		writeText(dir, "a.txt", "原始内容");
		writeText(dir, "b.txt", "对照内容");
		const response = await compareText(dir, "a.txt", "原始内容", "b.txt", "对照内容");
		expect(response.ok).toBe(true);
		expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("原始内容");
		expect(readFileSync(join(dir, "b.txt"), "utf8")).toBe("对照内容");
	});

	it("limits 回显实际生效的上限值", async () => {
		const dir = tempDir();
		const response = await compareText(dir, "a.txt", "A", "b.txt", "B", {
			limits: { maxParagraphs: 3, maxDpCells: 10 },
		});
		expect(response.ok).toBe(true);
		expect(response.result.limits).toEqual({
			maxParagraphs: 3,
			maxDpCells: 10,
			maxTextBytes: 2 * 1024 * 1024,
		});
	});
});
