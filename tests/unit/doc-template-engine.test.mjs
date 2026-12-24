/**
 * 文档模板工坊的存储与生成层（`doc-templates.js` / `template-runner.js`）单元测试（#755）。
 *
 * 覆盖：模板目录边界与符号链接、列表/未加载/坏元数据警告、文本模板新建与编辑
 * （编辑前存旧版）、docx 模板元数据编辑、从工作区导入、删除、文本预览、手动/
 * CSV 生成、缺行/缺列整批拒绝、不覆盖已有文件、输出目录边界、docx 真实生成
 * （走 `render_template.py`）、运行时未就绪、审计不含字段值。
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 30_000 });
import {
	deleteTemplate,
	importTemplate,
	listTemplates,
	previewTemplate,
	readTemplate,
	saveTemplate,
	templateSourcePath,
} from "../../src/main/daemon/doc-templates.js";
import { generateTemplates } from "../../src/main/daemon/template-runner.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const ENGINE_DIR = join(ROOT, "resources", "docx-engine");

let dirs = [];

function tempWorkspace() {
	const dir = mkdtempSync(join(tmpdir(), "zerowork-template-ws-"));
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

async function makeDocxBuffer(entries) {
	const zip = new JSZip();
	for (const [name, content] of Object.entries(entries)) {
		zip.file(name, content, { createFolders: false });
	}
	return zip.generateAsync({ type: "nodebuffer" });
}

async function writeWorkspaceDocx(cwd, relPath, entries) {
	const path = join(cwd, relPath);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, await makeDocxBuffer(entries));
	return path;
}

function sha(buffer) {
	return createHash("sha256").update(buffer).digest("hex");
}

function makeDeps() {
	const audits = [];
	const recorded = [];
	const deps = {
		audit: (record) => audits.push(record),
		recordVersion: async (input) => {
			recorded.push(input);
			return { recorded: true, skipped: false, id: `v${recorded.length}`, at: input.at, count: 1, dropped: 0 };
		},
	};
	return { deps, audits, recorded };
}

async function expectFail(result, reason, includes = "") {
	expect(result.ok).toBe(false);
	expect(result.reason).toBe(reason);
	if (includes !== "") expect(result.message).toContain(includes);
}

const SAMPLE_BODY = "通知主题：{{topic}}\n时间：{{time}}\n备注：{{note}}";

describe("listTemplates 与模板目录边界", () => {
	it("没有模板目录时返回空列表，且不创建目录", async () => {
		const cwd = tempWorkspace();
		const listed = await listTemplates({ cwd });
		expect(listed).toEqual({ ok: true, templates: [], unloaded: [], warnings: [] });
		expect(existsSync(join(cwd, ".zerowork"))).toBe(false);
		await expectFail(await listTemplates({ cwd: "" }), "invalid-workspace");
		await expectFail(await listTemplates(null), "invalid-request");
	});

	it("列出文本与 docx 模板，合并元数据与字段默认值，坏元数据只给警告", async () => {
		const cwd = tempWorkspace();
		const tplDir = join(cwd, ".zerowork", "templates");
		mkdirSync(tplDir, { recursive: true });
		writeFileSync(join(tplDir, "notice.md"), "主题：{{topic}}\n", "utf8");
		writeFileSync(
			join(tplDir, "notice.meta.json"),
			JSON.stringify({ name: "会议通知", description: "周会", fields: [{ key: "topic", label: "主题" }, { key: "ghost", label: "幽灵" }] }),
			"utf8",
		);
		writeFileSync(join(tplDir, "broken.meta.json"), "{bad json", "utf8");
		writeFileSync(join(tplDir, "plain.txt"), "纯文本 {{title}}", "utf8");
		writeFileSync(
			join(tplDir, "plain.meta.json"),
			JSON.stringify({ name: "纯文本模板", outputPattern: "{{_template}}-{{title}}" }),
			"utf8",
		);
		await writeWorkspaceDocx(cwd, ".zerowork/templates/letter.docx", {
			"word/document.xml": docXml(`<w:p><w:r><w:t>亲爱的 {{name}}：{{body}}</w:t></w:r></w:p>`),
		});
		const listed = await listTemplates({ cwd });
		expect(listed.ok).toBe(true);
		expect(listed.unloaded).toEqual([]);
		expect(listed.templates.map((item) => item.id)).toEqual(["letter", "notice", "plain"]);
		const notice = listed.templates.find((item) => item.id === "notice");
		expect(notice.name).toBe("会议通知");
		expect(notice.fields).toEqual([
			{ key: "topic", label: "主题", required: true, default: "", placeholder: "" },
		]);
		expect(notice.warnings.some((item) => item.includes("ghost"))).toBe(true);
		expect(listed.warnings.some((item) => item.includes("ghost"))).toBe(true);
		const plain = listed.templates.find((item) => item.id === "plain");
		expect(plain.name).toBe("纯文本模板");
		expect(plain.outputPattern).toBe("{{_template}}-{{title}}");
		expect(plain.fields[0]).toMatchObject({ key: "title", label: "title", required: true });
		const letter = listed.templates.find((item) => item.id === "letter");
		expect(letter.ext).toBe(".docx");
		expect(letter.fields.map((item) => item.key)).toEqual(["name", "body"]);
		expect(letter.warnings).toEqual([]);
	});

	it("坏模板进 unloaded：非法占位符 / 非法 id / 坏 docx / 符号链接 / 重复 id", async () => {
		const cwd = tempWorkspace();
		const tplDir = join(cwd, ".zerowork", "templates");
		mkdirSync(tplDir, { recursive: true });
		writeFileSync(join(tplDir, "bad-placeholder.md"), "{{bad-key}}", "utf8");
		writeFileSync(join(tplDir, "bad-name.md"), "ok", "utf8");
		writeFileSync(join(tplDir, "bad name.md"), "ok", "utf8");
		writeFileSync(join(tplDir, "broken.docx"), "not a zip", "utf8");
		writeFileSync(join(tplDir, "dup.md"), "{{a}}", "utf8");
		writeFileSync(join(tplDir, "dup.txt"), "{{a}}", "utf8");
		const outside = join(tempWorkspace(), "outside.md");
		writeFileSync(outside, "{{x}}", "utf8");
		symlinkSync(outside, join(tplDir, "linked.md"));
		writeFileSync(join(tplDir, "gate.meta.json"), "{bad", "utf8");
		writeFileSync(join(tplDir, "gate.md"), "{{ok}}", "utf8");
		const listed = await listTemplates({ cwd });
		expect(listed.ok).toBe(true);
		expect(listed.templates.map((item) => item.id)).toEqual(["bad-name", "dup", "gate"]);
		const unloaded = new Map(listed.unloaded.map((item) => [item.fileName, item]));
		expect(unloaded.get("bad-placeholder.md").reason).toBe("invalid-placeholder");
		expect(unloaded.get("bad name.md").reason).toBe("invalid-id");
		expect(unloaded.get("broken.docx").reason).toBe("invalid-docx");
		expect(unloaded.get("linked.md").reason).toBe("symlink");
		// 重复 id：保留先排序到的一个，另一个进 unloaded
		expect(unloaded.get("dup.txt").reason).toBe("invalid-id");
		expect(existsSync(join(tplDir, "dup.md"))).toBe(true);
		// 坏元数据只给 warning，模板照常列出
		const gate = listed.templates.find((item) => item.id === "gate");
		expect(gate.name).toBe("gate");
		expect(listed.warnings.some((item) => item.includes("gate.meta.json"))).toBe(true);
	});

	it(".zerowork 或 templates 是符号链接或越界时拒绝读取", async () => {
		const cwd = tempWorkspace();
		const outside = tempWorkspace();
		symlinkSync(outside, join(cwd, ".zerowork"));
		await expectFail(await listTemplates({ cwd }), "symlink", ".zerowork");
		const cwd2 = tempWorkspace();
		mkdirSync(join(cwd2, ".zerowork"));
		symlinkSync(outside, join(cwd2, ".zerowork", "templates"));
		await expectFail(await listTemplates({ cwd: cwd2 }), "symlink", "templates");
	});
});

describe("saveTemplate / readTemplate / previewTemplate", () => {
	it("新建文本模板：派生 id、写正文与侧车、字段与预览可用、审计不记正文", async () => {
		const cwd = tempWorkspace();
		const { deps, audits } = makeDeps();
		const saved = await saveTemplate(
			{ cwd, name: "会议通知", description: "周会通知", body: SAMPLE_BODY },
			deps,
		);
		expect(saved.ok).toBe(true);
		expect(saved.updated).toBe(false);
		expect(saved.template.id).toBe("会议通知");
		expect(saved.template.fileName).toBe("会议通知.md");
		expect(saved.template.fields.map((item) => item.key)).toEqual(["topic", "time", "note"]);
		expect(existsSync(join(cwd, ".zerowork", "templates", "会议通知.md"))).toBe(true);
		const meta = JSON.parse(readFileSync(join(cwd, ".zerowork", "templates", "会议通知.meta.json"), "utf8"));
		expect(meta.name).toBe("会议通知");
		expect(meta.description).toBe("周会通知");
		expect(audits).toHaveLength(1);
		expect(audits[0].detail).toContain("会议通知.md");
		expect(audits[0].detail).not.toContain("通知主题");

		const read = await readTemplate({ cwd, id: "会议通知" });
		expect(read.ok).toBe(true);
		expect(read.template.body).toBe(SAMPLE_BODY);
		expect(read.template.text).toBe(SAMPLE_BODY);
		expect(read.template).not.toHaveProperty("absPath");

		const preview = await previewTemplate({
			cwd,
			id: "会议通知",
			values: { topic: "周会", time: "周四 10:00", note: "带资料" },
		});
		expect(preview).toEqual({
			ok: true,
			text: "通知主题：周会\n时间：周四 10:00\n备注：带资料",
			fields: saved.template.fields,
			templateId: "会议通知",
		});
		await expectFail(
			await previewTemplate({ cwd, id: "会议通知", values: { time: "周四" } }),
			"missing-value",
			"topic",
		);
	});

	it("字段元数据与输出文件名模式生效；引用未知字段的模式被拒绝", async () => {
		const cwd = tempWorkspace();
		const { deps } = makeDeps();
		const saved = await saveTemplate(
			{
				cwd,
				name: "合同",
				body: "甲方 {{party}}\n金额 {{amount}}",
				fields: [
					{ key: "party", label: "甲方" },
					{ key: "amount", label: "金额", required: false, default: "待定" },
				],
				outputPattern: "{{_template}}-{{party}}",
			},
			deps,
		);
		expect(saved.ok).toBe(true);
		expect(saved.template.fields).toEqual([
			{ key: "party", label: "甲方", required: true, default: "", placeholder: "" },
			{ key: "amount", label: "金额", required: false, default: "待定", placeholder: "" },
		]);
		expect(saved.template.outputPattern).toBe("{{_template}}-{{party}}");
		await expectFail(
			await saveTemplate({ cwd, name: "错模式", body: "{{a}}", outputPattern: "{{missing}}" }, deps),
			"invalid-pattern",
			"{{missing}}",
		);
	});

	it("新建时的校验：空正文 / 非法占位符 / 不支持的扩展名 / 显式 id 冲突 / 重名自动编号", async () => {
		const cwd = tempWorkspace();
		const { deps } = makeDeps();
		await expectFail(await saveTemplate({ cwd, name: "空", body: "   " }, deps), "invalid-body");
		await expectFail(await saveTemplate({ cwd, name: "坏", body: "{{bad-key}}" }, deps), "invalid-placeholder");
		await expectFail(
			await saveTemplate({ cwd, name: "错", body: "hi", ext: ".pdf" }, deps),
			"unsupported-ext",
		);
		await expectFail(
			await saveTemplate({ cwd, name: "错", body: "hi", ext: ".docx" }, deps),
			"unsupported-ext",
			"导入",
		);
		const first = await saveTemplate({ cwd, name: "同名", body: "{{a}}" }, deps);
		const second = await saveTemplate({ cwd, name: "同名", body: "{{b}}", ext: ".txt" }, deps);
		expect(first.template.id).toBe("同名");
		expect(second.template.id).toBe("同名-2");
		expect(second.template.fileName).toBe("同名-2.txt");
		await expectFail(
			await saveTemplate({ cwd, name: "坏 id", id: "bad/id", body: "{{a}}" }, deps),
			"invalid-id",
		);
	});

	it("编辑文本模板：先记录旧版内容再写回；记录失败则原模板不动", async () => {
		const cwd = tempWorkspace();
		const { deps, audits, recorded } = makeDeps();
		const created = await saveTemplate({ cwd, name: "通知", body: "旧主题：{{topic}}" }, deps);
		const updated = await saveTemplate(
			{ cwd, id: created.template.id, name: "通知（新）", description: "更新", body: "新主题：{{topic}}\n{{extra}}" },
			deps,
		);
		expect(updated.ok).toBe(true);
		expect(updated.updated).toBe(true);
		expect(recorded).toHaveLength(1);
		expect(recorded[0].content).toBe("旧主题：{{topic}}");
		expect(recorded[0].path.endsWith("通知.md")).toBe(true);
		expect(readFileSync(join(cwd, ".zerowork", "templates", "通知.md"), "utf8")).toBe(
			"新主题：{{topic}}\n{{extra}}",
		);
		const read = await readTemplate({ cwd, id: "通知" });
		expect(read.template.name).toBe("通知（新）");
		expect(read.template.description).toBe("更新");
		expect(read.template.fields.map((item) => item.key)).toEqual(["topic", "extra"]);
		expect(audits).toHaveLength(2);

		// 版本记录失败：拒绝写回，正文保持旧内容
		const before = readFileSync(join(cwd, ".zerowork", "templates", "通知.md"), "utf8");
		const failDeps = { ...deps, recordVersion: async () => ({ recorded: false, reason: "too-many" }) };
		await expectFail(
			await saveTemplate({ cwd, id: "通知", body: "不应该写入 {{topic}}" }, failDeps),
			"version-failed",
			"too-many",
		);
		expect(readFileSync(join(cwd, ".zerowork", "templates", "通知.md"), "utf8")).toBe(before);

		const throwDeps = {
			...deps,
			recordVersion: async () => {
				throw new Error("disk full");
			},
		};
		await expectFail(
			await saveTemplate({ cwd, id: "通知", body: "也不应该写入 {{topic}}" }, throwDeps),
			"version-failed",
			"disk full",
		);
		expect(readFileSync(join(cwd, ".zerowork", "templates", "通知.md"), "utf8")).toBe(before);
	});

	it("编辑已有模板时省略的元数据字段沿用旧值；只改描述不改正文不记版本", async () => {
		const cwd = tempWorkspace();
		const { deps, recorded } = makeDeps();
		await saveTemplate(
			{
				cwd,
				name: "通知",
				description: "旧描述",
				body: "{{topic}}",
				fields: [{ key: "topic", label: "主题" }],
				outputPattern: "{{topic}}",
			},
			deps,
		);
		const updated = await saveTemplate({ cwd, id: "通知", description: "新描述" }, deps);
		expect(updated.ok).toBe(true);
		expect(recorded).toHaveLength(0);
		expect(updated.template.name).toBe("通知");
		expect(updated.template.description).toBe("新描述");
		expect(updated.template.outputPattern).toBe("{{topic}}");
		expect(updated.template.fields[0].label).toBe("主题");
	});

	it("docx 模板只允许更新元数据，正文不能在这里编辑", async () => {
		const cwd = tempWorkspace();
		const source = await writeWorkspaceDocx(cwd, "合同.docx", {
			"word/document.xml": docXml(`<w:p><w:r><w:t>甲方：{{party}}</w:t></w:r></w:p>`),
		});
		const { deps, recorded } = makeDeps();
		const imported = await importTemplate({ cwd, sourcePath: "合同.docx", description: "原描述" }, deps);
		expect(imported.ok).toBe(true);
		const id = imported.template.id;
		const before = readFileSync(join(cwd, ".zerowork", "templates", "合同.docx"));
		await expectFail(
			await saveTemplate({ cwd, id, body: "改正文" }, deps),
			"unsupported-ext",
			"不能在这里编辑",
		);
		const updated = await saveTemplate(
			{ cwd, id, description: "新描述", outputPattern: "{{party}}-合同" },
			deps,
		);
		expect(updated.ok).toBe(true);
		expect(updated.template.description).toBe("新描述");
		expect(updated.template.outputPattern).toBe("{{party}}-合同");
		expect(readFileSync(join(cwd, ".zerowork", "templates", "合同.docx")).equals(before)).toBe(true);
		expect(recorded).toHaveLength(0);
		await expectFail(
			await saveTemplate({ cwd, id, outputPattern: "{{missing}}" }, deps),
			"invalid-pattern",
		);
		// 源文件也不变
		expect(readFileSync(source).equals(before)).toBe(true);
	});
});

describe("importTemplate / deleteTemplate / templateSourcePath", () => {
	it("从工作区导入 docx 与 markdown：复制正文、保留源文件、派生唯一 id、审计", async () => {
		const cwd = tempWorkspace();
		const { deps, audits } = makeDeps();
		const srcDocx = await writeWorkspaceDocx(cwd, "来源/劳动合同.docx", {
			"word/document.xml": docXml(`<w:p><w:r><w:t>{{employee}} 与 {{company}}</w:t></w:r></w:p>`),
			"word/extra.xml": "<x/>",
		});
		const originalSha = sha(readFileSync(srcDocx));
		const imported = await importTemplate({ cwd, sourcePath: "来源/劳动合同.docx" }, deps);
		expect(imported.ok).toBe(true);
		expect(imported.template.id).toBe("劳动合同");
		expect(imported.template.ext).toBe(".docx");
		expect(imported.template.fields.map((item) => item.key)).toEqual(["employee", "company"]);
		const copied = readFileSync(join(cwd, ".zerowork", "templates", "劳动合同.docx"));
		expect(sha(copied)).toBe(originalSha);
		expect(sha(readFileSync(srcDocx))).toBe(originalSha);
		expect(audits[0].detail).toContain("模板导入");

		const srcMd = join(cwd, "甲方模板.md");
		writeFileSync(srcMd, "# {{title}}\n\n{{content}}", "utf8");
		const imported2 = await importTemplate(
			{ cwd, sourcePath: "甲方模板.md", name: "劳动合同", description: "第二份" },
			deps,
		);
		expect(imported2.ok).toBe(true);
		expect(imported2.template.id).toBe("劳动合同-2");
		expect(imported2.template.description).toBe("第二份");
		const sourcePath = templateSourcePath({ cwd, id: "劳动合同" });
		expect(sourcePath.ok).toBe(true);
		expect(sourcePath.absPath.endsWith(join("templates", "劳动合同.docx"))).toBe(true);
	});

	it("导入拒绝：越界 / 符号链接（含中间目录）/ 不存在 / 不支持扩展名 / 坏 docx / 非法占位符", async () => {
		const cwd = tempWorkspace();
		const outside = tempWorkspace();
		const outsideFile = join(outside, "x.md");
		writeFileSync(outsideFile, "{{a}}", "utf8");
		const { deps } = makeDeps();
		await expectFail(await importTemplate({ cwd, sourcePath: outsideFile }, deps), "outside-workspace");
		await expectFail(await importTemplate({ cwd, sourcePath: "../x.md" }, deps), "outside-workspace");
		await expectFail(await importTemplate({ cwd, sourcePath: "nope.md" }, deps), "missing");
		writeFileSync(join(cwd, "a.pdf"), "x", "utf8");
		await expectFail(await importTemplate({ cwd, sourcePath: "a.pdf" }, deps), "unsupported-ext");
		writeFileSync(join(cwd, "broken.docx"), "not zip", "utf8");
		await expectFail(await importTemplate({ cwd, sourcePath: "broken.docx" }, deps), "invalid-docx");
		writeFileSync(join(cwd, "bad.md"), "{{bad-key}}", "utf8");
		await expectFail(await importTemplate({ cwd, sourcePath: "bad.md" }, deps), "invalid-placeholder", "bad.md");
		symlinkSync(outsideFile, join(cwd, "link.md"));
		await expectFail(await importTemplate({ cwd, sourcePath: "link.md" }, deps), "symlink");
		mkdirSync(join(cwd, "dir"));
		const nested = join(cwd, "dir", "ok.md");
		writeFileSync(nested, "{{ok}}", "utf8");
		const dirLink = join(cwd, "linkdir");
		symlinkSync(join(cwd, "dir"), dirLink);
		await expectFail(await importTemplate({ cwd, sourcePath: "linkdir/ok.md" }, deps), "symlink");
	});

	it("删除模板移除正文与侧车、审计，不影响已生成文件；不存在与符号链接拒绝", async () => {
		const cwd = tempWorkspace();
		const { deps, audits } = makeDeps();
		const created = await saveTemplate({ cwd, name: "待删", body: "{{a}}" }, deps);
		const generatedFile = join(cwd, "生成", "已有.md");
		mkdirSync(join(cwd, "生成"), { recursive: true });
		writeFileSync(generatedFile, "keep", "utf8");
		const deleted = await deleteTemplate({ cwd, id: created.template.id }, deps);
		expect(deleted).toEqual({ ok: true, id: "待删" });
		expect(existsSync(join(cwd, ".zerowork", "templates", "待删.md"))).toBe(false);
		expect(existsSync(join(cwd, ".zerowork", "templates", "待删.meta.json"))).toBe(false);
		expect(existsSync(generatedFile)).toBe(true);
		expect(audits.some((item) => item.detail.includes("模板删除：待删.md"))).toBe(true);
		await expectFail(await deleteTemplate({ cwd, id: "待删" }, deps), "not-found");
		await expectFail(await deleteTemplate({ cwd, id: "bad/id" }, deps), "invalid-id");

		const outside = join(tempWorkspace(), "outside.md");
		writeFileSync(outside, "{{a}}", "utf8");
		symlinkSync(outside, join(cwd, ".zerowork", "templates", "linked.md"));
		await expectFail(await deleteTemplate({ cwd, id: "linked" }, deps), "symlink");
		expect(existsSync(outside)).toBe(true);
	});
});

describe("generateTemplates：文本模板", () => {
	it("手动填写生成到默认 生成 目录；审计不含字段值；再次生成不覆盖而追加编号", async () => {
		const cwd = tempWorkspace();
		const { deps, audits } = makeDeps();
		await saveTemplate(
			{
				cwd,
				name: "会议通知",
				body: "主题：{{topic}}\n时间：{{time}}",
				fields: [
					{ key: "topic", label: "主题" },
					{ key: "time", label: "时间" },
				],
			},
			deps,
		);
		const secret = "秘密值不应进审计";
		const first = await generateTemplates(
			{ cwd, id: "会议通知", values: { topic: secret, time: "周四" } },
			deps,
		);
		expect(first.ok).toBe(true);
		expect(first.outputDir).toBe("生成");
		expect(first.count).toBe(1);
		expect(first.files).toEqual([
			{ name: "会议通知.md", relPath: "生成/会议通知.md", bytes: Buffer.byteLength(`主题：${secret}\n时间：周四`, "utf8") },
		]);
		expect(readFileSync(join(cwd, "生成", "会议通知.md"), "utf8")).toBe(`主题：${secret}\n时间：周四`);
		expect(audits.at(-1).detail).toContain("模板生成：会议通知 → 生成/，1 份");
		expect(audits.at(-1).detail).not.toContain(secret);

		const second = await generateTemplates(
			{ cwd, id: "会议通知", values: { topic: "第二份", time: "周五" } },
			deps,
		);
		expect(second.ok).toBe(true);
		expect(second.files[0].name).toBe("会议通知（2）.md");
		expect(readFileSync(join(cwd, "生成", "会议通知.md"), "utf8")).toBe(`主题：${secret}\n时间：周四`);
		expect(readFileSync(join(cwd, "生成", "会议通知（2）.md"), "utf8")).toBe("主题：第二份\n时间：周五");
	});

	it("自定义输出目录与文件名模式；无字段模板也可生成", async () => {
		const cwd = tempWorkspace();
		const { deps } = makeDeps();
		await saveTemplate(
			{
				cwd,
				name: "合同",
				body: "{{party}} / {{amount}}",
				fields: [{ key: "party" }, { key: "amount", required: false, default: "0" }],
			},
			deps,
		);
		const result = await generateTemplates(
			{
				cwd,
				id: "合同",
				values: { party: "甲公司" },
				outputDir: "输出/合同",
				pattern: "{{party}}-{{_template}}-{{_index}}",
			},
			deps,
		);
		expect(result.ok).toBe(true);
		expect(result.files[0].relPath).toBe("输出/合同/甲公司-合同-1.md");
		expect(readFileSync(join(cwd, "输出", "合同", "甲公司-合同-1.md"), "utf8")).toBe("甲公司 / 0");

		await saveTemplate({ cwd, name: "空白模板", body: "固定内容" }, deps);
		const simple = await generateTemplates({ cwd, id: "空白模板", values: {} }, deps);
		expect(simple.ok).toBe(true);
		expect(readFileSync(join(cwd, "生成", "空白模板.md"), "utf8")).toBe("固定内容");
	});

	it("校验失败时不创建输出目录：缺少必填 / 模式引用未知字段 / 输出目录越界或为符号链接", async () => {
		const cwd = tempWorkspace();
		const { deps } = makeDeps();
		await saveTemplate({ cwd, name: "通知", body: "{{topic}}" }, deps);
		await expectFail(
			await generateTemplates({ cwd, id: "通知", values: {} }, deps),
			"missing-value",
			"topic",
		);
		expect(existsSync(join(cwd, "生成"))).toBe(false);
		await expectFail(
			await generateTemplates({ cwd, id: "通知", values: { topic: "x" }, pattern: "{{nope}}" }, deps),
			"invalid-pattern",
		);
		await expectFail(
			await generateTemplates({ cwd, id: "通知", values: { topic: "x" }, outputDir: "../外面" }, deps),
			"outside-workspace",
		);
		await expectFail(
			await generateTemplates({ cwd, id: "通知", values: { topic: "x" }, outputDir: "/tmp/abs" }, deps),
			"outside-workspace",
		);
		await expectFail(
			await generateTemplates({ cwd, id: "通知", values: { topic: "x" }, outputDir: "." }, deps),
			"outside-workspace",
		);
		writeFileSync(join(cwd, "afile"), "x", "utf8");
		await expectFail(
			await generateTemplates({ cwd, id: "通知", values: { topic: "x" }, outputDir: "afile" }, deps),
			"invalid-output-dir",
		);
		const outside = tempWorkspace();
		symlinkSync(outside, join(cwd, "生成"));
		await expectFail(
			await generateTemplates({ cwd, id: "通知", values: { topic: "x" } }, deps),
			"symlink",
		);
		await expectFail(await generateTemplates({ cwd, id: "不存在", values: {} }, deps), "not-found");
	});
});

describe("generateTemplates：CSV 批量", () => {
	it("一行一份、按模式命名、引号内逗号与换行正确；额外列忽略", async () => {
		const cwd = tempWorkspace();
		const { deps, audits } = makeDeps();
		await saveTemplate(
			{
				cwd,
				name: "合同",
				body: "甲方：{{party}}\n备注：{{note}}",
				fields: [
					{ key: "party", label: "甲方" },
					{ key: "note", label: "备注", required: false, default: "无" },
				],
				outputPattern: "{{party}}-{{_index}}",
			},
			deps,
		);
		const csv = 'party,extra,note\r\n"甲,公司",x,"第一行\r\n第二行"\r\n乙公司,y,\r\n';
		const result = await generateTemplates({ cwd, id: "合同", source: "csv", csvText: csv }, deps);
		expect(result.ok).toBe(true);
		expect(result.outputDir).toBe("生成");
		expect(result.count).toBe(2);
		expect(result.files.map((item) => item.name)).toEqual(["甲,公司-1.md", "乙公司-2.md"]);
		expect(readFileSync(join(cwd, "生成", "甲,公司-1.md"), "utf8")).toBe("甲方：甲,公司\n备注：第一行\n第二行");
		expect(readFileSync(join(cwd, "生成", "乙公司-2.md"), "utf8")).toBe("甲方：乙公司\n备注：无");
		expect(audits.at(-1).detail).toContain("2 份");
		expect(audits.at(-1).detail).not.toContain("甲,公司");
	});

	it("CSV 缺列 / 任一行缺少必填 / 空 CSV / 超行数 / 模式错误整批拒绝且不产文件", async () => {
		const cwd = tempWorkspace();
		const { deps } = makeDeps();
		await saveTemplate(
			{
				cwd,
				name: "通知",
				body: "{{party}} / {{note}}",
				fields: [{ key: "party" }, { key: "note", required: false }],
			},
			deps,
		);
		await expectFail(
			await generateTemplates({ cwd, id: "通知", source: "csv", csvText: "party\n甲\n" }, deps),
			"csv-missing-column",
			"note",
		);
		await expectFail(
			await generateTemplates({ cwd, id: "通知", source: "csv", csvText: "party,note\n甲,a\n,b\n" }, deps),
			"missing-value",
			"第 2 行",
		);
		expect(existsSync(join(cwd, "生成"))).toBe(false);
		await expectFail(
			await generateTemplates({ cwd, id: "通知", source: "csv", csvText: "party,note\n" }, deps),
			"csv-empty",
		);
		const many = ["party,note", ...Array.from({ length: 101 }, (_, i) => `p${i},n`)].join("\n");
		await expectFail(
			await generateTemplates({ cwd, id: "通知", source: "csv", csvText: many }, deps),
			"csv-rows-limit",
			"100",
		);
		await expectFail(
			await generateTemplates({ cwd, id: "通知", source: "csv", csvText: "party,note\n甲,a", pattern: "{{party}}/x" }, deps),
			"invalid-pattern",
		);
		// 已有生成目录时：失败批次不新增文件
		mkdirSync(join(cwd, "生成"), { recursive: true });
		writeFileSync(join(cwd, "生成", "旧文件.md"), "old", "utf8");
		await expectFail(
			await generateTemplates({ cwd, id: "通知", source: "csv", csvText: "party,note\n甲,a\n,b\n" }, deps),
			"missing-value",
		);
		expect(readdirSync(join(cwd, "生成"))).toEqual(["旧文件.md"]);
	});
});

const describeDocx = PYTHON === null ? describe.skip : describe;

describeDocx("generateTemplates：docx 模板（真跑引擎）", () => {
	function docxDeps(cwd, extra = {}) {
		const { deps, audits } = makeDeps();
		return {
			...deps,
			engineDir: ENGINE_DIR,
			defaultRuntimeOptions: () => ({ engineDir: ENGINE_DIR }),
			ensureRuntime: async () => ({ status: "ready", python: PYTHON }),
			spawn: async () => ({ code: 0, stdout: "", stderr: "" }),
			...extra,
			audits,
		};
	}

	it("导入 docx 模板并生成多份：内容正确、其余条目不变、模板不变、不覆盖重名", async () => {
		const cwd = tempWorkspace();
		const deps = docxDeps(cwd);
		await writeWorkspaceDocx(cwd, "合同模板.docx", {
			"word/document.xml": docXml(`<w:p><w:r><w:t>甲方：{{party}}（{{party}}）</w:t></w:r></w:p>`),
			"word/extra.xml": "<keep>原样保留</keep>",
		});
		const imported = await importTemplate({ cwd, sourcePath: "合同模板.docx" }, deps);
		expect(imported.ok).toBe(true);
		const templatePath = join(cwd, ".zerowork", "templates", "合同模板.docx");
		const templateSha = sha(readFileSync(templatePath));
		const csv = "party\n甲\n乙\n";
		const first = await generateTemplates(
			{ cwd, id: "合同模板", source: "csv", csvText: csv, outputDir: "输出", pattern: "{{party}}-合同" },
			deps,
		);
		expect(first.ok).toBe(true);
		expect(first.files.map((item) => item.relPath)).toEqual(["输出/甲-合同.docx", "输出/乙-合同.docx"]);
		const outputA = readFileSync(join(cwd, "输出", "甲-合同.docx"));
		const zip = await JSZip.loadAsync(outputA);
		expect(await zip.file("word/extra.xml").async("string")).toBe("<keep>原样保留</keep>");
		const xml = await zip.file("word/document.xml").async("string");
		expect(xml).toContain("甲方：甲（甲）");
		expect(sha(readFileSync(templatePath))).toBe(templateSha);
		expect(deps.audits.at(-1).detail).toContain("模板生成：合同模板 → 输出/，2 份");
		expect(deps.audits.at(-1).detail).not.toContain("甲");

		// 再生成一次：不覆盖，追加编号
		const second = await generateTemplates(
			{ cwd, id: "合同模板", values: { party: "甲" }, outputDir: "输出", pattern: "{{party}}-合同" },
			deps,
		);
		expect(second.ok).toBe(true);
		expect(second.files[0].name).toBe("甲-合同（2）.docx");
		expect(sha(readFileSync(join(cwd, "输出", "甲-合同.docx")))).toBe(sha(outputA));
	});

	it("docx 运行时未就绪：可读原因与设置指引，不创建输出目录", async () => {
		const cwd = tempWorkspace();
		const deps = docxDeps(cwd, {
			ensureRuntime: async () => ({ status: "failed", phase: "install-deps", error: "网络不可用" }),
		});
		await writeWorkspaceDocx(cwd, "t.docx", {
			"word/document.xml": docXml(`<w:p><w:r><w:t>{{name}}：{{name}}</w:t></w:r></w:p>`),
		});
		const imported = await importTemplate({ cwd, sourcePath: "t.docx" }, deps);
		expect(imported.ok).toBe(true);
		const failed = await generateTemplates({ cwd, id: "t", values: { name: "张三" } }, deps);
		await expectFail(failed, "runtime-not-ready", "设置 → 内置运行时");
		expect(failed.message).toContain("网络不可用");
		expect(existsSync(join(cwd, "生成"))).toBe(false);
	});

	it("docx 模板跨格式 run 拒绝且不产出文件", async () => {
		const cwd = tempWorkspace();
		const deps = docxDeps(cwd);
		await writeWorkspaceDocx(cwd, "坏模板.docx", {
			"word/document.xml": docXml(
				`<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>{{na</w:t></w:r><w:r><w:rPr><w:i/></w:rPr><w:t>me}}</w:t></w:r></w:p>`,
			),
		});
		const imported = await importTemplate({ cwd, sourcePath: "坏模板.docx" }, deps);
		expect(imported.ok).toBe(true);
		const failed = await generateTemplates({ cwd, id: "坏模板", values: { name: "张三" } }, deps);
		await expectFail(failed, "cross-run", "字段「name」");
		expect(existsSync(join(cwd, "生成"))).toBe(false);
	});
});
