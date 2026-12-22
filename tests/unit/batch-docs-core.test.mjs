/**
 * src/main/daemon/batch-docs-core.js 与 doc-compare.js 的 `diffTexts` 单测。
 *
 * 这一层不启动 Electron、不调用真实模型：文件校验用临时目录夹具，
 * 提示词 / 结果规范化 / 差异 / 命名 / 报告全部是纯函数断言。
 * 重点是那些「看起来能跑、实际漏了边界」的形态：中文路径、符号链接、
 * 超长截断说明、代码围栏剥离、docx 的 HTML 判定、过期判据与重名编号。
 */
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	BATCH_EXTENSIONS,
	BATCH_MAX_FILE_BYTES,
	BATCH_MAX_FILES,
	BATCH_MIN_FILES,
	BATCH_MODES,
	BATCH_REASONS,
	buildBatchFilePrompt,
	formatBatchCounts,
	isStale,
	normalizeBatchOutput,
	normalizeBatchRequest,
	previewDiff,
	renderBatchReportMarkdown,
	resolveBatchFiles,
	uniqueReportPath,
	uniqueRewriteDocxPath,
} from "../../src/main/daemon/batch-docs-core.js";
import { diffTexts } from "../../src/main/daemon/doc-compare.js";

let roots = [];

function tempDir(prefix = "zerowork-batch-docs-") {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of roots) rmSync(dir, { recursive: true, force: true });
	roots = [];
});

function writeText(dir, name, content) {
	const path = join(dir, name);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
	return path;
}

function sha256(bufferOrText) {
	return createHash("sha256").update(bufferOrText).digest("hex");
}

const FIXED_AT = new Date(2023, 10, 14, 9, 30, 0).getTime();

describe("常量与原因闭集", () => {
	it("导出固定模式的常量与数量/大小上限", () => {
		expect(BATCH_MODES).toEqual(["rewrite", "report"]);
		expect(BATCH_EXTENSIONS).toEqual([".docx", ".md", ".markdown", ".txt"]);
		expect(BATCH_MIN_FILES).toBe(2);
		expect(BATCH_MAX_FILES).toBe(30);
		expect(BATCH_MAX_FILE_BYTES).toBe(2 * 1024 * 1024);
	});

	it("BATCH_REASONS 包含设计稿列出的全部原因", () => {
		for (const reason of [
			"invalid-mode",
			"invalid-selection",
			"too-few",
			"too-many",
			"duplicate",
			"unsupported-ext",
			"outside-workspace",
			"symlink",
			"missing",
			"too-large",
			"empty-instruction",
			"empty-file",
			"empty-output",
			"invalid-output",
			"stale",
		]) {
			expect(BATCH_REASONS).toContain(reason);
		}
		expect(Object.isFrozen(BATCH_REASONS)).toBe(true);
	});
});

describe("normalizeBatchRequest", () => {
	const base = {
		workspaceDir: "/tmp/ws",
		paths: ["docs/a.md", "notes/b.txt"],
		mode: "rewrite",
		instruction: "  请精简措辞  ",
	};

	it("合法请求规范化路径分隔符并 trim 指令", () => {
		const response = normalizeBatchRequest({
			...base,
			paths: ["docs\\a.md", "./notes/b.txt"],
		});
		expect(response).toEqual({
			ok: true,
			request: {
				workspaceDir: "/tmp/ws",
				paths: ["docs/a.md", "notes/b.txt"],
				mode: "rewrite",
				instruction: "请精简措辞",
			},
		});
	});

	it("支持 report 模式与 docx/markdown/中文路径", () => {
		const response = normalizeBatchRequest({
			workspaceDir: "/tmp/ws",
			paths: ["报告/年度总结.docx", "报告/会议纪要.markdown"],
			mode: "report",
			instruction: "提取行动项",
		});
		expect(response.ok).toBe(true);
		expect(response.request.paths).toEqual(["报告/年度总结.docx", "报告/会议纪要.markdown"]);
		expect(response.request.mode).toBe("report");
	});

	it("模式非法返回 invalid-mode", () => {
		const response = normalizeBatchRequest({ ...base, mode: "translate" });
		expect(response).toMatchObject({ ok: false, reason: "invalid-mode" });
		expect(response.message).toContain("translate");
	});

	it("缺少工作区、paths 不是数组返回 invalid-selection", () => {
		expect(normalizeBatchRequest({ ...base, workspaceDir: "  " })).toMatchObject({
			ok: false,
			reason: "invalid-selection",
		});
		expect(normalizeBatchRequest({ ...base, paths: "docs/a.md" })).toMatchObject({
			ok: false,
			reason: "invalid-selection",
		});
	});

	it("数量少于 2 返回 too-few，多于 30 返回 too-many", () => {
		expect(normalizeBatchRequest({ ...base, paths: ["a.md"] })).toMatchObject({
			ok: false,
			reason: "too-few",
		});
		const tooMany = Array.from({ length: 31 }, (_, i) => `f${i}.md`);
		const response = normalizeBatchRequest({ ...base, paths: tooMany });
		expect(response).toMatchObject({ ok: false, reason: "too-many" });
		expect(response.message).toContain("30");
	});

	it("重复路径（含规范化后相同）返回 duplicate", () => {
		expect(normalizeBatchRequest({ ...base, paths: ["a.md", "a.md"] })).toMatchObject({
			ok: false,
			reason: "duplicate",
		});
		expect(normalizeBatchRequest({ ...base, paths: ["a.md", "./a.md"] })).toMatchObject({
			ok: false,
			reason: "duplicate",
		});
	});

	it("不支持的扩展名返回 unsupported-ext", () => {
		expect(normalizeBatchRequest({ ...base, paths: ["a.pdf", "b.md"] })).toMatchObject({
			ok: false,
			reason: "unsupported-ext",
		});
		expect(normalizeBatchRequest({ ...base, paths: ["README", "b.md"] })).toMatchObject({
			ok: false,
			reason: "unsupported-ext",
		});
	});

	it("绝对路径、盘符路径与 .. 片段返回 outside-workspace", () => {
		for (const bad of ["/etc/a.md", "C:\\docs\\a.md", "../a.md", "docs/../../a.md", "\\\\server\\a.md"]) {
			const response = normalizeBatchRequest({ ...base, paths: [bad, "b.md"] });
			expect(response).toMatchObject({ ok: false, reason: "outside-workspace" });
		}
	});

	it("含 NUL 的路径或空路径返回 invalid-selection", () => {
		expect(normalizeBatchRequest({ ...base, paths: ["a\0.md", "b.md"] })).toMatchObject({
			ok: false,
			reason: "invalid-selection",
		});
		expect(normalizeBatchRequest({ ...base, paths: ["  ", "b.md"] })).toMatchObject({
			ok: false,
			reason: "invalid-selection",
		});
	});

	it("空指令或纯空白指令返回 empty-instruction", () => {
		expect(normalizeBatchRequest({ ...base, instruction: "" })).toMatchObject({
			ok: false,
			reason: "empty-instruction",
		});
		expect(normalizeBatchRequest({ ...base, instruction: "  \n\t " })).toMatchObject({
			ok: false,
			reason: "empty-instruction",
		});
	});

	it("非对象输入不抛异常", () => {
		expect(normalizeBatchRequest(null)).toMatchObject({ ok: false, reason: "invalid-selection" });
		expect(normalizeBatchRequest(undefined)).toMatchObject({
			ok: false,
			reason: "invalid-selection",
		});
	});
});

describe("resolveBatchFiles", () => {
	it("返回路径元数据与 SHA-256（含中文路径与子目录）", () => {
		const dir = tempDir();
		const content = "第一段\n第二段\n";
		writeText(dir, "报告/季度总结.md", content);
		writeText(dir, "notes/plan.txt", "todo");
		const response = resolveBatchFiles({
			workspaceDir: dir,
			paths: ["报告/季度总结.md", "notes/plan.txt"],
		});
		expect(response.ok).toBe(true);
		expect(response.files).toHaveLength(2);
		const [first, second] = response.files;
		expect(first).toMatchObject({
			relPath: "报告/季度总结.md",
			name: "季度总结.md",
			ext: ".md",
			size: Buffer.byteLength(content, "utf8"),
			sha256: sha256(content),
		});
		expect(first.absPath).toBe(join(dir, "报告/季度总结.md"));
		expect(typeof first.mtimeMs).toBe("number");
		expect(second).toMatchObject({
			relPath: "notes/plan.txt",
			name: "plan.txt",
			ext: ".txt",
			sha256: sha256("todo"),
		});
	});

	it("docx 只读取元数据与哈希，不尝试解析内容", () => {
		const dir = tempDir();
		const bytes = Buffer.from("PK\u0003\u0004 fake docx bytes");
		writeFileSync(join(dir, "a.docx"), bytes);
		writeText(dir, "b.md", "文本");
		const response = resolveBatchFiles({ workspaceDir: dir, paths: ["a.docx", "b.md"] });
		expect(response.ok).toBe(true);
		expect(response.files[0]).toMatchObject({
			relPath: "a.docx",
			ext: ".docx",
			size: bytes.length,
			sha256: sha256(bytes),
		});
	});

	it("文件不存在返回 missing 并指出文件名", () => {
		const dir = tempDir();
		writeText(dir, "b.md", "文本");
		const response = resolveBatchFiles({ workspaceDir: dir, paths: ["a.md", "b.md"] });
		expect(response).toMatchObject({ ok: false, reason: "missing" });
		expect(response.message).toContain("a.md");
	});

	it("符号链接文件返回 symlink", () => {
		const dir = tempDir();
		writeText(dir, "real.md", "原文");
		writeText(dir, "b.md", "文本");
		symlinkSync(join(dir, "real.md"), join(dir, "link.md"));
		const response = resolveBatchFiles({ workspaceDir: dir, paths: ["link.md", "b.md"] });
		expect(response).toMatchObject({ ok: false, reason: "symlink" });
		expect(response.message).toContain("link.md");
	});

	it("路径中间有符号链接目录也返回 symlink", () => {
		const dir = tempDir();
		mkdirSync(join(dir, "real"));
		writeText(dir, "real/a.md", "原文");
		writeText(dir, "b.md", "文本");
		symlinkSync(join(dir, "real"), join(dir, "linked"));
		const response = resolveBatchFiles({
			workspaceDir: dir,
			paths: ["linked/a.md", "b.md"],
		});
		expect(response).toMatchObject({ ok: false, reason: "symlink" });
	});

	it("越界路径返回 outside-workspace", () => {
		const dir = tempDir();
		const outside = tempDir();
		writeText(outside, "secret.md", "外部");
		writeText(dir, "b.md", "文本");
		const response = resolveBatchFiles({
			workspaceDir: dir,
			paths: ["../secret.md", "b.md"],
		});
		expect(response).toMatchObject({ ok: false, reason: "outside-workspace" });
	});

	it("目录（即使是 .md 名字）返回 invalid-selection", () => {
		const dir = tempDir();
		mkdirSync(join(dir, "dir.md"));
		writeText(dir, "b.md", "文本");
		const response = resolveBatchFiles({ workspaceDir: dir, paths: ["dir.md", "b.md"] });
		expect(response).toMatchObject({ ok: false, reason: "invalid-selection" });
		expect(response.message).toContain("dir.md");
	});

	it("空文件与纯空白文本返回 empty-file", () => {
		const dir = tempDir();
		writeText(dir, "empty.md", "");
		writeText(dir, "blank.txt", " \n\t \n");
		writeText(dir, "b.md", "文本");
		expect(resolveBatchFiles({ workspaceDir: dir, paths: ["empty.md", "b.md"] })).toMatchObject({
			ok: false,
			reason: "empty-file",
		});
		expect(resolveBatchFiles({ workspaceDir: dir, paths: ["blank.txt", "b.md"] })).toMatchObject(
			{ ok: false, reason: "empty-file" },
		);
	});

	it("超过 2 MiB 返回 too-large", () => {
		const dir = tempDir();
		writeFileSync(join(dir, "big.txt"), Buffer.alloc(BATCH_MAX_FILE_BYTES + 1, 0x61));
		writeText(dir, "b.md", "文本");
		const response = resolveBatchFiles({ workspaceDir: dir, paths: ["big.txt", "b.md"] });
		expect(response).toMatchObject({ ok: false, reason: "too-large" });
		expect(response.message).toContain("big.txt");
	});

	it("不支持的扩展名返回 unsupported-ext", () => {
		const dir = tempDir();
		writeText(dir, "a.pdf", "%PDF");
		writeText(dir, "b.md", "文本");
		expect(resolveBatchFiles({ workspaceDir: dir, paths: ["a.pdf", "b.md"] })).toMatchObject({
			ok: false,
			reason: "unsupported-ext",
		});
	});

	it("重复路径返回 duplicate", () => {
		const dir = tempDir();
		writeText(dir, "a.md", "内容");
		expect(resolveBatchFiles({ workspaceDir: dir, paths: ["a.md", "a.md"] })).toMatchObject({
			ok: false,
			reason: "duplicate",
		});
	});

	it("工作区不存在或路径列表为空返回可诊断失败", () => {
		const dir = tempDir();
		expect(
			resolveBatchFiles({ workspaceDir: join(dir, "missing-dir"), paths: ["a.md"] }),
		).toMatchObject({ ok: false, reason: "missing" });
		expect(resolveBatchFiles({ workspaceDir: dir, paths: [] })).toMatchObject({
			ok: false,
			reason: "invalid-selection",
		});
		expect(resolveBatchFiles({ workspaceDir: "", paths: ["a.md"] })).toMatchObject({
			ok: false,
			reason: "invalid-selection",
		});
	});
});

describe("buildBatchFilePrompt", () => {
	const base = {
		relPath: "docs/周报.md",
		text: "本周完成了三件事。",
		instruction: "把口吻改得更正式。",
		truncated: false,
	};

	it("rewrite + md：附文档原文并要求只输出完整正文、不用代码围栏", () => {
		const prompt = buildBatchFilePrompt({ ...base, mode: "rewrite", ext: ".md" });
		expect(prompt).toContain("把口吻改得更正式。");
		expect(prompt).toContain("docs/周报.md");
		expect(prompt).toContain("本周完成了三件事。");
		expect(prompt).toContain("不要使用 Markdown 代码围栏");
		expect(prompt).not.toContain("<html><body>");
		expect(prompt).not.toContain("仅提供前");
	});

	it("rewrite + txt 与 markdown 走同一套文本改写要求", () => {
		const txt = buildBatchFilePrompt({ ...base, relPath: "a.txt", ext: ".txt", mode: "rewrite" });
		const md = buildBatchFilePrompt({ ...base, relPath: "a.markdown", ext: ".markdown", mode: "rewrite" });
		expect(txt).toContain("只输出改写后的完整文档正文");
		expect(md).toContain("只输出改写后的完整文档正文");
		expect(txt).not.toContain("<html><body>");
	});

	it("rewrite + docx：要求输出完整 HTML 文档并说明生成新文件", () => {
		const prompt = buildBatchFilePrompt({ ...base, relPath: "报告.docx", ext: ".docx", mode: "rewrite" });
		expect(prompt).toContain("<html><body>");
		expect(prompt).toContain("</body></html>");
		expect(prompt).toContain("不覆盖原版");
		expect(prompt).toContain("报告.docx");
	});

	it("report：要求用 Markdown 输出审阅/提取结果", () => {
		const prompt = buildBatchFilePrompt({ ...base, mode: "report", ext: ".docx" });
		expect(prompt).toContain("Markdown");
		expect(prompt).toContain("审阅/提取结果");
		expect(prompt).not.toContain("<html><body>");
	});

	it("截断时在原文前后都标明「仅提供前 N 字」，不静默截断", () => {
		const text = "这是一段被截断的原文";
		const prompt = buildBatchFilePrompt({
			...base,
			mode: "rewrite",
			ext: ".md",
			text,
			truncated: true,
		});
		const marker = `前 ${text.length} 字`;
		expect(prompt.split(marker).length - 1).toBeGreaterThanOrEqual(3);
		expect(prompt).toContain(`原文过长，仅提供前 ${text.length} 字`);
		expect(prompt).toContain("已截断");
		// 原文位于前提示之后、后提示之前
		const firstNotice = prompt.indexOf("仅提供前");
		const bodyAt = prompt.indexOf(text);
		const lastNotice = prompt.lastIndexOf("已截断");
		expect(firstNotice).toBeLessThan(bodyAt);
		expect(bodyAt).toBeLessThan(lastNotice);
	});

	it("提供总页数时在文档信息里如实标出", () => {
		const prompt = buildBatchFilePrompt({
			...base,
			mode: "report",
			ext: ".docx",
			totalPages: 12,
		});
		expect(prompt).toContain("- 页数：共 12 页");
	});
});

describe("normalizeBatchOutput", () => {
	it("去掉外层 ```markdown 代码围栏并统一换行", () => {
		const response = normalizeBatchOutput("```markdown\r\n# 标题\r\n\r\n正文\r\n```\r\n", {
			mode: "rewrite",
			ext: ".md",
		});
		expect(response).toEqual({ ok: true, text: "# 标题\n\n正文" });
	});

	it("去掉无语言标识的围栏与 ```html 围栏", () => {
		expect(
			normalizeBatchOutput("```\n纯文本结果\n```", { mode: "rewrite", ext: ".txt" }),
		).toEqual({ ok: true, text: "纯文本结果" });
		expect(
			normalizeBatchOutput("```html\n<html><body><p>改写</p></body></html>\n```", {
				mode: "rewrite",
				ext: ".docx",
			}),
		).toEqual({ ok: true, text: "<html><body><p>改写</p></body></html>" });
	});

	it("没有外层围栏时原样保留（内部代码块不误删）", () => {
		const raw = "说明文字\n\n```js\nconst a = 1;\n```\n\n结尾";
		expect(normalizeBatchOutput(raw, { mode: "report", ext: ".md" })).toEqual({
			ok: true,
			text: raw,
		});
	});

	it("空字符串、纯空白与非字符串返回 empty-output", () => {
		expect(normalizeBatchOutput("", { mode: "report", ext: ".md" })).toMatchObject({
			ok: false,
			reason: "empty-output",
		});
		expect(normalizeBatchOutput("  \n\t ", { mode: "rewrite", ext: ".md" })).toMatchObject({
			ok: false,
			reason: "empty-output",
		});
		expect(normalizeBatchOutput(null, { mode: "rewrite", ext: ".md" })).toMatchObject({
			ok: false,
			reason: "empty-output",
		});
		expect(normalizeBatchOutput("```\n```", { mode: "rewrite", ext: ".md" })).toMatchObject({
			ok: false,
			reason: "empty-output",
		});
	});

	it("rewrite + docx 输出不像 HTML 时返回 invalid-output", () => {
		expect(
			normalizeBatchOutput("这只是一段普通文字", { mode: "rewrite", ext: ".docx" }),
		).toMatchObject({ ok: false, reason: "invalid-output" });
		expect(
			normalizeBatchOutput("前半段 < 没有闭合的尖括号", { mode: "rewrite", ext: ".docx" }),
		).toMatchObject({ ok: false, reason: "invalid-output" });
	});

	it("report 模式不强制 HTML 或 Markdown 特定结构", () => {
		expect(normalizeBatchOutput("审阅要点：\n- 第一条", { mode: "report", ext: ".docx" })).toEqual({
			ok: true,
			text: "审阅要点：\n- 第一条",
		});
	});
});

describe("diffTexts（doc-compare 新导出）", () => {
	it("相同文本返回 identical:true、rows:[]、stats 全 0", () => {
		const result = diffTexts({ leftText: "第一段\n第二段", rightText: "第一段\r\n第二段\r\n" });
		expect(result.identical).toBe(true);
		expect(result.truncated).toBe(false);
		expect(result.truncatedReason).toBeNull();
		expect(result.rows).toEqual([]);
		expect(result.stats).toEqual({ added: 0, removed: 0, changed: 0 });
		expect(result.left.name).toBe("左侧");
		expect(result.right.name).toBe("右侧");
		expect(result.left.sha256).toMatch(/^[0-9a-f]{64}$/);
		expect(result.limits).toEqual({
			maxTextBytes: 2 * 1024 * 1024,
			maxParagraphs: 4000,
			maxDpCells: 4_000_000,
		});
	});

	it("增 / 删 / 改分别体现在 rows 与 stats 中", () => {
		const result = diffTexts({
			leftText: "一\n待删除\n二\n旧说法\n三",
			rightText: "一\n二\n新说法\n三\n新增",
			leftName: "原文.md",
			rightName: "改写.md",
		});
		expect(result.identical).toBe(false);
		expect(result.left.name).toBe("原文.md");
		expect(result.right.name).toBe("改写.md");
		expect(result.stats).toEqual({ added: 1, removed: 1, changed: 1 });
		const kinds = result.rows.map((row) => row.kind);
		expect(kinds).toEqual(["equal", "delete", "equal", "change", "equal", "insert"]);
		const change = result.rows.find((row) => row.kind === "change");
		expect(change.left.map((seg) => seg.text).join("")).toBe("旧说法");
		expect(change.right.map((seg) => seg.text).join("")).toBe("新说法");
	});

	it("超过段落上限时标记 truncated 与 paragraph-limit", () => {
		const result = diffTexts({
			leftText: "a\nb\nc",
			rightText: "a\nb\nd",
			limits: { maxParagraphs: 2 },
		});
		expect(result.truncated).toBe(true);
		expect(result.truncatedReason).toBe("paragraph-limit");
		expect(result.rows).toHaveLength(2);
	});

	it("对齐预算超限时退化为按索引配对并标记 diff-budget", () => {
		const result = diffTexts({
			leftText: "左一\n左二",
			rightText: "右一\n右二",
			limits: { maxDpCells: 1, maxParagraphs: 10 },
		});
		expect(result.truncated).toBe(true);
		expect(result.truncatedReason).toBe("diff-budget");
		expect(result.rows.length).toBeGreaterThan(0);
		expect(result.rows.every((row) => row.kind !== "equal")).toBe(true);
	});

	it("非字符串输入按空文本处理，不抛异常", () => {
		const result = diffTexts({ leftText: undefined, rightText: null });
		expect(result.identical).toBe(true);
	});

	it("单段完全改写时给出 change 行", () => {
		// 对照台原有行为由 doc-compare.test.mjs 覆盖；这里补一条 diffTexts 的直接形态。
		const result = diffTexts({ leftText: "x", rightText: "y" });
		expect(result.stats).toEqual({ added: 0, removed: 0, changed: 1 });
	});
});

describe("previewDiff", () => {
	it("rewrite + md：原原文对照模型输出", () => {
		const result = previewDiff({
			mode: "rewrite",
			ext: ".md",
			originalText: "第一段\n第二段",
			outputText: "第一段\n第二段改写",
		});
		expect(result.right.name).toBe("改写结果");
		expect(result.left.name).toBe("原文");
		expect(result.stats.changed).toBe(1);
	});

	it("rewrite + docx：HTML 去标签、解码实体后参与差异", () => {
		const result = previewDiff({
			mode: "rewrite",
			ext: ".docx",
			originalText: "第一段\nA & B",
			outputText: "<html><body><p>第一段</p><p>A &amp; B</p></body></html>",
		});
		expect(result.identical).toBe(true);
		expect(result.rows).toEqual([]);
	});

	it("rewrite + docx：标签换成换行、折叠空白、script/style 不计入正文", () => {
		const result = previewDiff({
			mode: "rewrite",
			ext: ".docx",
			originalText: "旧段落",
			outputText:
				"<html><head><style>p{color:red}</style></head><body>" +
				"<p>  新   段落 </p><script>alert(1)</script><p>第二段<br>换行</p>" +
				"</body></html>",
		});
		expect(result.rows.some((row) => row.right.some((seg) => seg.text.includes("<")))).toBe(false);
		const rightText = result.rows
			.map((row) => row.right.map((seg) => seg.text).join(""))
			.join("\n");
		expect(rightText).toContain("新 段落");
		expect(rightText).toContain("第二段");
		expect(rightText).toContain("换行");
		expect(rightText).not.toContain("alert");
		expect(rightText).not.toContain("color:red");
	});

	it("report：右侧是审阅输出，命名「审阅结果」", () => {
		const result = previewDiff({
			mode: "report",
			ext: ".md",
			originalText: "原文内容",
			outputText: "## 审阅要点\n- 风险一",
		});
		expect(result.right.name).toBe("审阅结果");
		expect(result.rows.some((row) => row.kind === "insert")).toBe(true);
	});

	it("支持传入 limits 控制预算", () => {
		const result = previewDiff({
			mode: "rewrite",
			ext: ".md",
			originalText: "a\nb\nc",
			outputText: "a\nb\nd",
			limits: { maxParagraphs: 2 },
		});
		expect(result.truncatedReason).toBe("paragraph-limit");
	});
});

describe("isStale", () => {
	const hash = "a".repeat(64);

	it("哈希一致（忽略大小写与首尾空白）不算过期", () => {
		expect(isStale({ snapshotSha256: hash, currentSha256: hash })).toBe(false);
		expect(isStale({ snapshotSha256: hash.toUpperCase(), currentSha256: ` ${hash} ` })).toBe(false);
	});

	it("哈希不同算过期", () => {
		expect(isStale({ snapshotSha256: hash, currentSha256: "b".repeat(64) })).toBe(true);
	});

	it("空快照或缺失当前哈希一律视为过期", () => {
		expect(isStale({ snapshotSha256: "", currentSha256: hash })).toBe(true);
		expect(isStale({ snapshotSha256: undefined, currentSha256: hash })).toBe(true);
		expect(isStale({ snapshotSha256: hash, currentSha256: undefined })).toBe(true);
		expect(isStale()).toBe(true);
	});
});

describe("uniqueRewriteDocxPath", () => {
	it("落在同目录并命名为 <原名>（改写）.docx", () => {
		const dir = tempDir();
		const path = uniqueRewriteDocxPath(join(dir, "季度报告.docx"));
		expect(path).toBe(join(dir, "季度报告（改写）.docx"));
	});

	it("重名依次追加 （2）、（3）", () => {
		const dir = tempDir();
		const original = join(dir, "季度报告.docx");
		writeFileSync(original, "x");
		const first = uniqueRewriteDocxPath(original);
		expect(first).toBe(join(dir, "季度报告（改写）.docx"));
		writeFileSync(first, "x");
		const second = uniqueRewriteDocxPath(original);
		expect(second).toBe(join(dir, "季度报告（改写）（2）.docx"));
		writeFileSync(second, "x");
		expect(uniqueRewriteDocxPath(original)).toBe(join(dir, "季度报告（改写）（3）.docx"));
	});

	it("不改动原文件名、不依赖原文件存在", () => {
		const dir = tempDir();
		const path = uniqueRewriteDocxPath(join(dir, "不存在.docx"));
		expect(basename(path)).toBe("不存在（改写）.docx");
		expect(existsSync(path)).toBe(false);
	});
});

describe("uniqueReportPath", () => {
	it("按本地时间命名 批量审阅-YYYYMMDD-HHmm.md", () => {
		const dir = tempDir();
		const path = uniqueReportPath(dir, FIXED_AT);
		expect(path).toBe(join(dir, "批量审阅-20231114-0930.md"));
	});

	it("支持函数与 Date 形式的 now", () => {
		const dir = tempDir();
		const date = new Date(2024, 0, 2, 3, 4, 0);
		expect(uniqueReportPath(dir, () => date)).toBe(join(dir, "批量审阅-20240102-0304.md"));
		expect(uniqueReportPath(dir, date)).toBe(join(dir, "批量审阅-20240102-0304.md"));
	});

	it("重名依次追加 （2）、（3）", () => {
		const dir = tempDir();
		const first = uniqueReportPath(dir, FIXED_AT);
		writeFileSync(first, "# 报告");
		const second = uniqueReportPath(dir, FIXED_AT);
		expect(second).toBe(join(dir, "批量审阅-20231114-0930（2）.md"));
		writeFileSync(second, "# 报告");
		expect(uniqueReportPath(dir, FIXED_AT)).toBe(
			join(dir, "批量审阅-20231114-0930（3）.md"),
		);
	});
});

describe("formatBatchCounts 与 renderBatchReportMarkdown", () => {
	it("按状态统计份数，非数组与未知状态不炸", () => {
		const counts = formatBatchCounts([
			{ status: "done" },
			{ status: "done" },
			{ status: "failed" },
			{ status: "accepted" },
			{ status: "rejected" },
			{ status: "stale" },
			{ status: "running" },
			null,
		]);
		expect(counts).toEqual({
			total: 7,
			done: 2,
			failed: 1,
			accepted: 1,
			rejected: 1,
			stale: 1,
		});
		expect(formatBatchCounts(undefined)).toEqual({
			total: 0,
			done: 0,
			failed: 0,
			accepted: 0,
			rejected: 0,
			stale: 0,
		});
	});

	it("渲染标题、时间、指令、汇总与逐文件分节（含错误与截断说明）", () => {
		const markdown = renderBatchReportMarkdown({
			mode: "report",
			instruction: "提取行动项",
			now: FIXED_AT,
			files: [
				{
					name: "周报.md",
					status: "done",
					resultText: "## 要点\n- 完成三件事",
				},
				{
					relPath: "docs/预算.txt",
					status: "failed",
					error: "模型请求超时",
				},
				{
					name: "长文.docx",
					status: "done",
					resultText: "审阅结论",
					truncated: true,
					truncatedReason: "text-limit",
				},
				{ name: "已接受.md", status: "accepted" },
				{ name: "已拒绝.md", status: "rejected" },
				{ name: "已过期.md", status: "stale" },
			],
		});
		expect(markdown).toContain("# 批量审阅报告");
		expect(markdown).toContain("生成时间：2023-11-14 09:30");
		expect(markdown).toContain("提取行动项");
		expect(markdown).toContain(
			"共 6 份：完成 2、失败 1、已接受 1、已拒绝 1、已过期 1",
		);
		expect(markdown).toContain("### 1. 周报.md");
		expect(markdown).toContain("- 状态：完成");
		expect(markdown).toContain("## 要点\n- 完成三件事");
		expect(markdown).toContain("### 2. docs/预算.txt");
		expect(markdown).toContain("- 状态：失败");
		expect(markdown).toContain("- 失败原因：模型请求超时");
		expect(markdown).toContain("### 3. 长文.docx");
		expect(markdown).toContain("- 截断说明：原文过长，仅提供了前部分内容。");
		expect(markdown).toContain("- 状态：已过期");
		expect(markdown).not.toContain("本次没有可用的审阅结果");
		expect(markdown.endsWith("\n")).toBe(true);
	});

	it("没有任何结果（或没有文件）时如实写出，不假装导出成功", () => {
		const failedOnly = renderBatchReportMarkdown({
			instruction: "提取行动项",
			now: FIXED_AT,
			files: [{ name: "a.md", status: "failed", message: "连接失败" }],
		});
		expect(failedOnly).toContain("本次没有可用的审阅结果");
		expect(failedOnly).toContain("- 失败原因：连接失败");

		const empty = renderBatchReportMarkdown({ now: FIXED_AT, files: [] });
		expect(empty).toContain("本次没有可用的审阅结果");
		expect(empty).toContain("没有可汇总的文档");
		expect(empty).toContain("共 0 份");
		expect(empty).not.toContain("## 指令");
	});

	it("同一输入与固定时间产生确定性输出", () => {
		const input = {
			instruction: "审阅",
			now: FIXED_AT,
			files: [{ name: "a.md", status: "done", resultText: "ok" }],
		};
		expect(renderBatchReportMarkdown(input)).toBe(renderBatchReportMarkdown(input));
	});
});
