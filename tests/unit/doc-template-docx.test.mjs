/**
 * docx 模板渲染引擎（`resources/docx-engine/render_template.py`）与 Node 封装
 * （`src/main/daemon/docx-template.js`）单元测试（#755）。
 *
 * 两层：
 * - **Node 封装**用注入 `run` 覆盖请求校验、参数翻译、成功/失败契约解析与错误映射；
 * - **真跑引擎**用 JSZip 现场生成夹具验证：多占位符、多处出现、跨同格式 run、
 *   格式不同跨 run 拒绝、换行 → `<w:br/>`、XML 转义、页眉替换、未知占位符、
 *   其余条目逐字节不变、暂存目标已存在时拒绝覆盖、批次失败清理已写出的文件。
 *
 * 引擎只用 Python 标准库；本机没有 `python3` 时引擎组显式跳过。
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 30_000 });
import { DocxTemplateError, renderDocxTemplates } from "../../src/main/daemon/docx-template.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const ENGINE_DIR = join(ROOT, "resources", "docx-engine");

let dirs = [];

function tempDir() {
	const dir = mkdtempSync(join(tmpdir(), "zerowork-docx-template-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	dirs = [];
});

function detectPython() {
	for (const command of ["python3", "python"]) {
		const result = spawnSync(command, ["--version"], { encoding: "utf8" });
		if (result.status === 0) return command;
	}
	return null;
}

const PYTHON = detectPython();

function docXml(body) {
	return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`;
}

function p(inner) {
	return `<w:p>${inner}</w:p>`;
}

function r(text) {
	return `<w:r><w:t>${text}</w:t></w:r>`;
}

async function makeDocx(entries) {
	const zip = new JSZip();
	for (const [name, content] of Object.entries(entries)) {
		zip.file(name, content, { createFolders: false });
	}
	return zip.generateAsync({ type: "nodebuffer" });
}

async function writeDocx(dir, name, entries) {
	const path = join(dir, name);
	writeFileSync(path, await makeDocx(entries));
	return path;
}

async function readDocxEntries(path) {
	const zip = await JSZip.loadAsync(readFileSync(path));
	const result = {};
	for (const name of Object.keys(zip.files)) {
		if (zip.files[name].dir) continue;
		result[name] = await zip.file(name).async("nodebuffer");
	}
	return result;
}

function textFromXml(xml) {
	const paragraphs = [];
	const paragraphRe = /<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g;
	let pm = paragraphRe.exec(xml);
	while (pm !== null) {
		let text = "";
		const textRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g;
		let tm = textRe.exec(pm[1] ?? "");
		while (tm !== null) {
			text += (tm[1] ?? "")
				.replace(/&lt;/g, "<")
				.replace(/&gt;/g, ">")
				.replace(/&quot;/g, '"')
				.replace(/&apos;/g, "'")
				.replace(/&amp;/g, "&");
			tm = textRe.exec(pm[1] ?? "");
		}
		paragraphs.push(text);
		pm = paragraphRe.exec(xml);
	}
	return paragraphs.join("\n");
}

function makeReq(overrides = {}) {
	return {
		python: "python3",
		engineDir: ENGINE_DIR,
		inputPath: "/tmp/template.docx",
		stageDir: "/tmp/stage",
		names: ["out-0.docx"],
		rows: [{ index: 1, values: { name: "张三" } }],
		...overrides,
	};
}

function fakeRun(outcome) {
	const calls = [];
	const run = async (req) => {
		calls.push(req);
		return outcome;
	};
	return { run, calls };
}

async function capture(promise) {
	try {
		await promise;
		return null;
	} catch (error) {
		return error;
	}
}

describe("renderDocxTemplates：请求与参数", () => {
	it("翻译成引擎 CLI 参数，写任务文件并在调用后清理", async () => {
		const dir = tempDir();
		const { run, calls } = fakeRun({ code: 0, stdout: '{"ok":true,"count":1,"parts":["word/document.xml"]}\n', stderr: "" });
		const result = await renderDocxTemplates(
			makeReq({
				stageDir: dir,
				rows: [{ index: 1, values: { name: "张三" } }],
			}),
			run,
		);
		expect(result).toEqual({ count: 1, parts: ["word/document.xml"] });
		expect(calls).toHaveLength(1);
		const req = calls[0];
		expect(req.command).toBe("python3");
		expect(req.args.slice(0, 6)).toEqual([
			join(ENGINE_DIR, "render_template.py"),
			"--in",
			"/tmp/template.docx",
			"--stage",
			dir,
			"--job",
		]);
		expect(req.env).toEqual({ PYTHONPATH: ENGINE_DIR });
		expect(req.args[6].startsWith(join(dir, ".render-job-"))).toBe(true);
		// 任务文件在调用后已清理
		expect(existsSync(req.args[6])).toBe(false);
	});

	it("请求校验：非对象 / 缺参数 / 非法文件名 / 重复名 / rows 不一致 / 非字符串值", async () => {
		const cases = [
			[null, /must|对象|请求/],
			[makeReq({ python: "" }), /python/],
			[makeReq({ names: [] }), /names/],
			[makeReq({ names: ["a/b.docx"] }), /不合法/],
			[makeReq({ names: ["a.docx", "a.docx"], rows: [{ values: {} }, { values: {} }] }), /重复/],
			[makeReq({ rows: [{ values: {} }, { values: {} }] }), /数量/],
			[makeReq({ rows: [{ values: { name: 1 } }] }), /字符串/],
			[makeReq({ rows: ["x"] }), /对象/],
		];
		for (const [req, pattern] of cases) {
			const error = await capture(renderDocxTemplates(req, async () => ({ code: 0, stdout: "", stderr: "" })));
			expect(error).toBeInstanceOf(DocxTemplateError);
			expect(error.code).toBe("bad-request");
			expect(error.message).toMatch(pattern);
		}
	});
});

describe("renderDocxTemplates：契约解析与错误映射", () => {
	it("引擎错误码映射成中文可诊断消息", async () => {
		const { run } = fakeRun({
			code: 1,
			stdout: "",
			stderr: '{"ok":false,"code":"cross-run","error":"字段 name 跨了格式不同的 run"}\n',
		});
		const error = await capture(renderDocxTemplates(makeReq({ stageDir: tempDir() }), run));
		expect(error).toBeInstanceOf(DocxTemplateError);
		expect(error.code).toBe("cross-run");
		expect(error.message).toContain("格式不同的 run");
		expect(error.message).toContain("字段 name");
	});

	it("超时 / 输出截断 / 未启动 / 非契约输出 / 数量不符分别映射", async () => {
		const dir = tempDir();
		const timeout = await capture(
			renderDocxTemplates(makeReq({ stageDir: dir }), async () => ({ code: null, stdout: "", stderr: "", timedOut: true })),
		);
		expect(timeout.code).toBe("timeout");
		const truncated = await capture(
			renderDocxTemplates(makeReq({ stageDir: dir }), async () => ({ code: null, stdout: "", stderr: "", outputTruncated: true })),
		);
		expect(truncated.code).toBe("output-too-large");
		const spawnFail = await capture(
			renderDocxTemplates(makeReq({ stageDir: dir }), async () => ({ code: null, stdout: "", stderr: "", error: "ENOENT" })),
		);
		expect(spawnFail.code).toBe("spawn-failed");
		expect(spawnFail.message).toContain("运行时");
		const garbage = await capture(
			renderDocxTemplates(makeReq({ stageDir: dir }), async () => ({ code: 0, stdout: "not json", stderr: "" })),
		);
		expect(garbage.code).toBe("contract-error");
		const wrongCount = await capture(
			renderDocxTemplates(makeReq({ stageDir: dir }), async () => ({ code: 0, stdout: '{"ok":true,"count":2,"parts":[]}', stderr: "" })),
		);
		expect(wrongCount.code).toBe("contract-error");
		const badStderr = await capture(
			renderDocxTemplates(makeReq({ stageDir: dir }), async () => ({ code: 1, stdout: "", stderr: "boom" })),
		);
		expect(badStderr.code).toBe("contract-error");
	});

	it("run 抛异常映射为 spawn-failed", async () => {
		const error = await capture(
			renderDocxTemplates(makeReq({ stageDir: tempDir() }), async () => {
				throw new Error("boom");
			}),
		);
		expect(error.code).toBe("spawn-failed");
		expect(error.message).toContain("boom");
	});
});

const describeEngine = PYTHON === null ? describe.skip : describe;

describeEngine("render_template.py：真跑引擎", () => {
	async function render(dir, entries, rows, names) {
		const source = await writeDocx(dir, "template.docx", entries);
		const stage = join(dir, "stage");
		mkdirSync(stage, { recursive: true });
		const outputNames = names ?? rows.map((_, index) => `out-${index}.docx`);
		await renderDocxTemplates({
			python: PYTHON,
			engineDir: ENGINE_DIR,
			inputPath: source,
			stageDir: stage,
			names: outputNames,
			rows,
		});
		return { source, stage, outputNames };
	}

	it("多处出现全部替换，其余 zip 条目逐字节保留", async () => {
		const dir = tempDir();
		const styles = Buffer.from("<w:styles>keep me 逐字节</w:styles>", "utf8");
		const image = Buffer.from([0, 1, 2, 255, 128, 64]);
		const { source, stage } = await render(
			dir,
			{
				"word/document.xml": docXml(
					p(r("你好 {{name}}，") + r("再次 {{ name }}")) + p(r("{{note}}")),
				),
				"word/styles.xml": styles,
				"word/media/image1.bin": image,
			},
			[{ index: 1, values: { name: "张三", note: "备注" } }],
		);
		const before = await readDocxEntries(source);
		const after = await readDocxEntries(join(stage, "out-0.docx"));
		expect(Object.keys(after)).toEqual(Object.keys(before));
		expect(after["word/styles.xml"].equals(styles)).toBe(true);
		expect(after["word/media/image1.bin"].equals(image)).toBe(true);
		const xml = after["word/document.xml"].toString("utf8");
		expect(xml).not.toContain("{{");
		expect(textFromXml(xml)).toBe("你好 张三，再次 张三\n备注");
	});

	it("占位符跨同格式相邻 run 时合并；值含换行写成 w:br", async () => {
		const dir = tempDir();
		const { stage } = await render(
			dir,
			{
				"word/document.xml": docXml(
					p(`<w:r><w:t>前</w:t></w:r><w:r><w:t>{{na</w:t></w:r><w:r><w:t>me}}</w:t></w:r><w:r><w:t>后</w:t></w:r>`) +
						p(r("{{note}}")),
				),
			},
			[{ index: 1, values: { name: "张三", note: "第一行\n第二行" } }],
		);
		const after = await readDocxEntries(join(stage, "out-0.docx"));
		const xml = after["word/document.xml"].toString("utf8");
		expect(textFromXml(xml)).toBe("前张三后\n第一行第二行");
		expect(xml).toContain("<w:br/>");
		expect(xml).toContain('xml:space="preserve"');
	});

	it("跨格式 run 的占位符拒绝并指出字段，不产出文件", async () => {
		const dir = tempDir();
		const source = await writeDocx(dir, "template.docx", {
			"word/document.xml": docXml(
				p(
					`<w:r><w:rPr><w:b/></w:rPr><w:t>{{na</w:t></w:r>` +
						`<w:r><w:rPr><w:i/></w:rPr><w:t>me}}</w:t></w:r>`,
				),
			),
		});
		const stage = join(dir, "stage");
		mkdirSync(stage);
		const error = await capture(
			renderDocxTemplates({
				python: PYTHON,
				engineDir: ENGINE_DIR,
				inputPath: source,
				stageDir: stage,
				names: ["out-0.docx"],
				rows: [{ index: 1, values: { name: "张三" } }],
			}),
		);
		expect(error).toBeInstanceOf(DocxTemplateError);
		expect(error.code).toBe("cross-run");
		expect(error.message).toContain("字段「name」");
		expect(existsSync(join(stage, "out-0.docx"))).toBe(false);
	});

	it("XML 特殊字符转义；值里自带的 {{...}} 不二次展开", async () => {
		const dir = tempDir();
		const { stage } = await render(
			dir,
			{ "word/document.xml": docXml(p(r("值：{{value}}；另一个 {{other}}"))) },
			[{ index: 1, values: { value: 'a < b & c > d "q"', other: "{{value}}" } }],
		);
		const xml = (await readDocxEntries(join(stage, "out-0.docx")))["word/document.xml"].toString("utf8");
		expect(xml).toContain("a &lt; b &amp; c &gt; d");
		expect(textFromXml(xml)).toBe('值：a < b & c > d "q"；另一个 {{value}}');
	});

	it("页眉/页脚部件也会渲染，其余条目不变", async () => {
		const dir = tempDir();
		const { stage } = await render(
			dir,
			{
				"word/document.xml": docXml(p(r("正文 {{name}}"))),
				"word/header1.xml": docXml(p(r("页眉 {{name}}"))),
				"word/footer1.xml": docXml(p(r("页脚 {{name}}"))),
				"word/settings.xml": "<w:settings/>",
			},
			[{ index: 1, values: { name: "李四" } }],
		);
		const after = await readDocxEntries(join(stage, "out-0.docx"));
		expect(textFromXml(after["word/document.xml"].toString("utf8"))).toBe("正文 李四");
		expect(textFromXml(after["word/header1.xml"].toString("utf8"))).toBe("页眉 李四");
		expect(textFromXml(after["word/footer1.xml"].toString("utf8"))).toBe("页脚 李四");
		expect(textFromXml(after["word/settings.xml"].toString("utf8"))).toBe("");
	});

	it("未知占位符 / 保留名 / 数据缺少字段都拒绝，且批次失败清理已写出的暂存文件", async () => {
		const dir = tempDir();
		const source = await writeDocx(dir, "template.docx", {
			"word/document.xml": docXml(p(r("{{name}} / {{missing}}"))),
		});
		const stage = join(dir, "stage");
		mkdirSync(stage);
		const error = await capture(
			renderDocxTemplates({
				python: PYTHON,
				engineDir: ENGINE_DIR,
				inputPath: source,
				stageDir: stage,
				names: ["out-0.docx", "out-1.docx"],
				rows: [
					{ index: 1, values: { name: "张三", missing: "" } },
					{ index: 2, values: { name: "李四" } },
				],
			}),
		);
		expect(error.code).toBe("unknown-placeholder");
		expect(error.message).toContain("{{missing}}");
		// 第二行失败前第一行已写入暂存，失败后引擎应清理它
		expect(existsSync(join(stage, "out-0.docx"))).toBe(false);
		expect(existsSync(join(stage, "out-1.docx"))).toBe(false);

		const reserved = await writeDocx(dir, "reserved.docx", {
			"word/document.xml": docXml(p(r("{{_index}}"))),
		});
		const error2 = await capture(
			renderDocxTemplates({
				python: PYTHON,
				engineDir: ENGINE_DIR,
				inputPath: reserved,
				stageDir: stage,
				names: ["bad.docx"],
				rows: [{ index: 1, values: { _index: "1" } }],
			}),
		);
		expect(error2.code).toBe("unknown-placeholder");
	});

	it("批次渲染多行；模板本身逐字节不变；暂存目标已存在时拒绝覆盖", async () => {
		const dir = tempDir();
		const source = await writeDocx(dir, "template.docx", {
			"word/document.xml": docXml(p(r("你好 {{name}}"))),
			"word/extra.xml": "<x/>",
		});
		const sourceSha = createHash("sha256").update(readFileSync(source)).digest("hex");
		const stage = join(dir, "stage");
		mkdirSync(stage);
		await renderDocxTemplates({
			python: PYTHON,
			engineDir: ENGINE_DIR,
			inputPath: source,
			stageDir: stage,
			names: ["a.docx", "b.docx"],
			rows: [
				{ index: 1, values: { name: "甲" } },
				{ index: 2, values: { name: "乙" } },
			],
		});
		expect(textFromXml((await readDocxEntries(join(stage, "a.docx")))["word/document.xml"].toString("utf8"))).toBe(
			"你好 甲",
		);
		expect(textFromXml((await readDocxEntries(join(stage, "b.docx")))["word/document.xml"].toString("utf8"))).toBe(
			"你好 乙",
		);
		expect(createHash("sha256").update(readFileSync(source)).digest("hex")).toBe(sourceSha);

		writeFileSync(join(stage, "a.docx"), "occupied");
		const error = await capture(
			renderDocxTemplates({
				python: PYTHON,
				engineDir: ENGINE_DIR,
				inputPath: source,
				stageDir: stage,
				names: ["a.docx"],
				rows: [{ index: 1, values: { name: "丙" } }],
			}),
		);
		expect(error.code).toBe("io-error");
		expect(error.message).toContain("已存在");
	});

	it("非 docx 包 / 缺少 document.xml 拒绝", async () => {
		const dir = tempDir();
		const stage = join(dir, "stage");
		mkdirSync(stage);
		const notZip = join(dir, "not.docx");
		writeFileSync(notZip, "plain text");
		const err1 = await capture(
			renderDocxTemplates({
				python: PYTHON,
				engineDir: ENGINE_DIR,
				inputPath: notZip,
				stageDir: stage,
				names: ["a.docx"],
				rows: [{ index: 1, values: {} }],
			}),
		);
		expect(err1.code).toBe("not-docx");
		const noDoc = await writeDocx(dir, "nodoc.docx", { "word/styles.xml": "<w:styles/>" });
		const err2 = await capture(
			renderDocxTemplates({
				python: PYTHON,
				engineDir: ENGINE_DIR,
				inputPath: noDoc,
				stageDir: stage,
				names: ["a.docx"],
				rows: [{ index: 1, values: {} }],
			}),
		);
		expect(err2.code).toBe("not-docx");
	});
});
