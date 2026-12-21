/**
 * 剧本存储（`src/main/daemon/playbooks.js`）的单测：临时目录读写删、坏文件隔离、
 * 工作区边界与符号链接防线、原子写失败清理、内置示例。
 *
 * 只使用系统临时目录夹具，不启动 Electron、不调用真实模型。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	PLAYBOOK_FILE_MAX_BYTES,
	deletePlaybook,
	listPlaybooks,
	playbooksDir,
	readPlaybook,
	samplePlaybooks,
	savePlaybook,
} from "../../src/main/daemon/playbooks.js";
import {
	PLAYBOOK_ID_RE,
	isValidPlaybookId,
	normalizePlaybook,
	parsePlaybook,
	serializePlaybook,
} from "../../src/main/daemon/playbook-core.js";

const roots = [];

function tempDir(prefix = "zerowork-playbooks-") {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

function makeWorkspace() {
	const dir = tempDir();
	mkdirSync(dir, { recursive: true });
	return dir;
}

/** 建符号链接；Windows 未开启开发者模式时可能失败，返回 false 让用例安全退回。 */
function trySymlink(target, link, type) {
	try {
		symlinkSync(target, link, type);
		return true;
	} catch {
		return false;
	}
}

function sampleFields(overrides = {}) {
	return {
		name: "测试剧本",
		description: "用于单测",
		quick: false,
		inputs: [
			{
				key: "source",
				label: "输入内容",
				placeholder: "请填写",
				required: true,
				default: "",
			},
		],
		body: "请处理 {{source}}",
		...overrides,
	};
}

afterEach(() => {
	for (const dir of roots) rmSync(dir, { recursive: true, force: true });
	roots.length = 0;
});

describe("samplePlaybooks —— 内置示例", () => {
	it("返回 3 个示例（周报汇总、会议纪要整理、合同要点审阅），均满足解析与 id 规则", () => {
		const samples = samplePlaybooks();
		expect(samples).toHaveLength(3);
		expect(samples.map((item) => item.name)).toEqual(["周报汇总", "会议纪要整理", "合同要点审阅"]);
		for (const sample of samples) {
			expect(isValidPlaybookId(sample.id)).toBe(true);
			expect(PLAYBOOK_ID_RE.test(sample.id)).toBe(true);
			const normalized = normalizePlaybook(sample);
			expect(normalized.ok, `${sample.id} 示例自身不合法：${normalized.message}`).toBe(true);
			const parsed = parsePlaybook(serializePlaybook(sample), `${sample.id}.md`);
			expect(parsed.ok, `${sample.id} 示例往返解析失败：${parsed.message}`).toBe(true);
			expect(parsed.playbook).toEqual(normalized.playbook);
		}
	});

	it("返回深拷贝：修改一次结果不影响下一次", () => {
		const first = samplePlaybooks();
		const originalName = first[0].name;
		const originalKey = first[0].inputs[0].key;
		first[0].name = "被改掉的名字";
		first[0].inputs[0].key = "changed";
		const second = samplePlaybooks();
		expect(second[0].name).toBe(originalName);
		expect(second[0].inputs[0].key).toBe(originalKey);
	});

	it("示例不写盘；字段可直接交给 savePlaybook 从示例创建", () => {
		const ws = makeWorkspace();
		expect(existsSync(join(ws, ".zerowork"))).toBe(false);
		const sample = samplePlaybooks()[0];
		expect(existsSync(join(ws, ".zerowork"))).toBe(false);
		const saved = savePlaybook({ cwd: ws, ...sample });
		expect(saved.ok, JSON.stringify(saved)).toBe(true);
		expect(saved.playbook.id).toBe(sample.id);
		expect(existsSync(join(playbooksDir(ws), `${sample.id}.md`))).toBe(true);
	});
});

describe("savePlaybook / readPlaybook / listPlaybooks / deletePlaybook", () => {
	it("保存 → 读取 → 列表 往返一致，并自动派生中文 id", () => {
		const ws = makeWorkspace();
		const saved = savePlaybook({ cwd: ws, ...sampleFields({ name: "周报 汇总" }) });
		expect(saved.ok, JSON.stringify(saved)).toBe(true);
		expect(saved.playbook.id).toBe("周报-汇总");
		expect(saved.playbook.updatedAt).toBeGreaterThan(0);
		const file = join(playbooksDir(ws), "周报-汇总.md");
		expect(existsSync(file)).toBe(true);

		const read = readPlaybook({ cwd: ws, id: "周报-汇总" });
		expect(read.ok).toBe(true);
		expect(read.playbook).toMatchObject({
			id: "周报-汇总",
			name: "周报 汇总",
			description: "用于单测",
			quick: false,
			body: "请处理 {{source}}",
		});
		expect(read.playbook.inputs).toEqual([
			{ key: "source", label: "输入内容", placeholder: "请填写", required: true, default: "" },
		]);
		expect(typeof read.playbook.updatedAt).toBe("number");

		const list = listPlaybooks({ cwd: ws });
		expect(list.ok).toBe(true);
		expect(list.skipped).toEqual([]);
		expect(list.playbooks).toHaveLength(1);
		expect(list.playbooks[0]).toMatchObject({ id: "周报-汇总", name: "周报 汇总" });
	});

	it("重名自动追加 -2、-3", () => {
		const ws = makeWorkspace();
		const first = savePlaybook({ cwd: ws, ...sampleFields({ name: "会议纪要" }) });
		const second = savePlaybook({ cwd: ws, ...sampleFields({ name: "会议纪要" }) });
		const third = savePlaybook({ cwd: ws, ...sampleFields({ name: "会议纪要" }) });
		expect(first.playbook.id).toBe("会议纪要");
		expect(second.playbook.id).toBe("会议纪要-2");
		expect(third.playbook.id).toBe("会议纪要-3");
		const list = listPlaybooks({ cwd: ws });
		expect(list.playbooks.map((item) => item.id).sort()).toEqual(["会议纪要", "会议纪要-2", "会议纪要-3"]);
	});

	it("显式 id 覆盖保存同一个文件，不产生重复条目", () => {
		const ws = makeWorkspace();
		savePlaybook({ cwd: ws, id: "weekly", ...sampleFields({ name: "旧名称" }) });
		const updated = savePlaybook({ cwd: ws, id: "weekly", ...sampleFields({ name: "新名称" }) });
		expect(updated.ok).toBe(true);
		expect(updated.playbook.id).toBe("weekly");
		const list = listPlaybooks({ cwd: ws });
		expect(list.playbooks).toHaveLength(1);
		expect(list.playbooks[0].name).toBe("新名称");
		expect(readPlaybook({ cwd: ws, id: "weekly" }).playbook.name).toBe("新名称");
	});

	it("删除剧本：返回 ok，文件消失；再删或读取返回 not-found", () => {
		const ws = makeWorkspace();
		savePlaybook({ cwd: ws, id: "to-delete", ...sampleFields() });
		const file = join(playbooksDir(ws), "to-delete.md");
		expect(existsSync(file)).toBe(true);

		const removed = deletePlaybook({ cwd: ws, id: "to-delete" });
		expect(removed).toEqual({ ok: true, id: "to-delete" });
		expect(existsSync(file)).toBe(false);
		expect(readPlaybook({ cwd: ws, id: "to-delete" })).toMatchObject({ ok: false, reason: "not-found" });
		expect(deletePlaybook({ cwd: ws, id: "to-delete" })).toMatchObject({ ok: false, reason: "not-found" });
	});

	it("空工作区（没有 .zerowork）列表为空，读取/删除是 not-found", () => {
		const ws = makeWorkspace();
		expect(listPlaybooks({ cwd: ws })).toEqual({ ok: true, playbooks: [], skipped: [] });
		expect(readPlaybook({ cwd: ws, id: "missing" })).toMatchObject({ ok: false, reason: "not-found" });
		expect(deletePlaybook({ cwd: ws, id: "missing" })).toMatchObject({ ok: false, reason: "not-found" });
	});

	it("保存空 inputs 的剧本（inputs: []）也能往返", () => {
		const ws = makeWorkspace();
		const saved = savePlaybook({ cwd: ws, id: "plain", ...sampleFields({ name: "无输入", inputs: [], body: "直接生成" }) });
		expect(saved.ok).toBe(true);
		const read = readPlaybook({ cwd: ws, id: "plain" });
		expect(read.ok).toBe(true);
		expect(read.playbook.inputs).toEqual([]);
		const raw = readFileSync(join(playbooksDir(ws), "plain.md"), "utf8");
		expect(raw).toContain("inputs: []");
	});
});

describe("工作区校验与 id 校验", () => {
	it("cwd 为空、不存在、不是目录时统一 invalid-workspace", () => {
		const filePath = join(tempDir(), "not-dir.txt");
		writeFileSync(filePath, "x", "utf8");
		const missing = join(tempDir(), "missing");
		for (const cwd of ["", "   ", missing, filePath]) {
			expect(listPlaybooks({ cwd })).toMatchObject({ ok: false, reason: "invalid-workspace" });
			expect(readPlaybook({ cwd, id: "x" })).toMatchObject({ ok: false, reason: "invalid-workspace" });
			expect(savePlaybook({ cwd, ...sampleFields() })).toMatchObject({ ok: false, reason: "invalid-workspace" });
			expect(deletePlaybook({ cwd, id: "x" })).toMatchObject({ ok: false, reason: "invalid-workspace" });
		}
	});

	it("非法 id（路径穿越、分隔符、点号、超长、空格）一律 invalid-id，且不在工作区外写文件", () => {
		const base = tempDir();
		const ws = join(base, "ws");
		mkdirSync(ws);
		const badIds = ["../evil", "a/b", "a\\b", "a.b", ".", "x".repeat(65), "有 空格"];
		for (const id of badIds) {
			expect(readPlaybook({ cwd: ws, id })).toMatchObject({ ok: false, reason: "invalid-id" });
			expect(deletePlaybook({ cwd: ws, id })).toMatchObject({ ok: false, reason: "invalid-id" });
			expect(savePlaybook({ cwd: ws, id, ...sampleFields() })).toMatchObject({ ok: false, reason: "invalid-id" });
		}
		expect(existsSync(join(base, "evil.md"))).toBe(false);
		// 非法 id 的保存不应创建 .zerowork 目录
		expect(existsSync(join(ws, ".zerowork"))).toBe(false);
	});

	it("空字符串 id 在保存时按缺省处理（由 name 派生）", () => {
		const ws = makeWorkspace();
		const saved = savePlaybook({ cwd: ws, id: "", ...sampleFields({ name: "派生名称" }) });
		expect(saved.ok).toBe(true);
		expect(saved.playbook.id).toBe("派生名称");
	});

	it("64 字符以内的合法 id 可以保存与读取", () => {
		const ws = makeWorkspace();
		const id = "a".repeat(64);
		expect(isValidPlaybookId(id)).toBe(true);
		const saved = savePlaybook({ cwd: ws, id, ...sampleFields() });
		expect(saved.ok).toBe(true);
		expect(readPlaybook({ cwd: ws, id }).ok).toBe(true);
	});
});

describe("解析与校验失败不落盘、不创建目录", () => {
	it("内容非法时返回具体 reason，且不在工作区创建 .zerowork", () => {
		const ws = makeWorkspace();
		const missingName = savePlaybook({ cwd: ws, name: "   ", body: "正文" });
		expect(missingName).toMatchObject({ ok: false, reason: "missing-name" });

		const quickRequired = savePlaybook({
			cwd: ws,
			name: "quick 剧本",
			quick: true,
			inputs: [{ key: "source", label: "来源", required: true }],
			body: "{{source}}",
		});
		expect(quickRequired).toMatchObject({ ok: false, reason: "quick-with-required-inputs" });

		const unknownPlaceholder = savePlaybook({ cwd: ws, name: "占位符", body: "{{ghost}}" });
		expect(unknownPlaceholder).toMatchObject({ ok: false, reason: "unknown-placeholder" });

		expect(existsSync(join(ws, ".zerowork"))).toBe(false);
		expect(listPlaybooks({ cwd: ws })).toEqual({ ok: true, playbooks: [], skipped: [] });
	});
});

describe("列出时的坏文件隔离（skipped）", () => {
	it("合法剧本照常返回，坏 YAML / 缺 name / 未知占位符 / 超限 / 坏文件名 / 符号链接进 skipped", () => {
		const base = tempDir();
		const ws = join(base, "ws");
		mkdirSync(ws);
		const outside = join(base, "outside");
		mkdirSync(outside);
		const outsidePlaybook = join(outside, "secret.md");
		writeFileSync(outsidePlaybook, serializePlaybook(sampleFields({ name: "外部剧本" })), "utf8");

		savePlaybook({ cwd: ws, id: "good", ...sampleFields({ name: "好剧本" }) });
		const dir = playbooksDir(ws);
		writeFileSync(join(dir, "bad-yaml.md"), `---\nname: [unclosed\n---\n正文`, "utf8");
		writeFileSync(join(dir, "no-name.md"), `---\ndescription: "x"\n---\n正文`, "utf8");
		writeFileSync(
			join(dir, "unknown-var.md"),
			`---\nname: "未知变量"\n---\n正文 {{ghost}}`,
			"utf8",
		);
		writeFileSync(join(dir, "huge.md"), "x".repeat(PLAYBOOK_FILE_MAX_BYTES + 10), "utf8");
		writeFileSync(join(dir, "bad name.md"), serializePlaybook(sampleFields()), "utf8");
		writeFileSync(join(dir, "notes.txt"), "不是剧本", "utf8");
		const linked = trySymlink(outsidePlaybook, join(dir, "linked.md"), "file");
		// 如果建不了符号链接，就明确不把 linked.md 放进 skipped 断言
		if (!linked) writeFileSync(join(dir, "linked.md"), "placeholder", "utf8");

		const result = listPlaybooks({ cwd: ws });
		expect(result.ok).toBe(true);
		expect(result.playbooks.map((item) => item.id)).toEqual(["good"]);
		expect(result.playbooks[0].name).toBe("好剧本");
		const skippedFiles = result.skipped.map((entry) => entry.file).sort();
		const expectedSkipped = ["bad name.md", "bad-yaml.md", "huge.md", "no-name.md", "unknown-var.md"];
		if (linked) expectedSkipped.push("linked.md");
		expect(skippedFiles).toEqual(expectedSkipped.sort());
		for (const entry of result.skipped) {
			expect(typeof entry.message).toBe("string");
			expect(entry.message.length).toBeGreaterThan(0);
		}
		const byFile = new Map(result.skipped.map((entry) => [entry.file, entry.message]));
		expect(byFile.get("unknown-var.md")).toContain("ghost");
		expect(byFile.get("huge.md")).toContain(String(PLAYBOOK_FILE_MAX_BYTES));
		expect(byFile.get("no-name.md")).toContain("name");
		if (linked) expect(byFile.get("linked.md")).toContain("符号链接");
	});
});

describe("读取失败路径", () => {
	it("解析失败的剧本按原 reason 返回，不抛错", () => {
		const ws = makeWorkspace();
		mkdirSync(playbooksDir(ws), { recursive: true });
		writeFileSync(join(playbooksDir(ws), "broken.md"), `---\nname: "x"\n---\n{{ghost}}`, "utf8");
		const result = readPlaybook({ cwd: ws, id: "broken" });
		expect(result.ok).toBe(false);
		expect(result.reason).toBe("unknown-placeholder");
		expect(result.message).toContain("ghost");
	});

	it("超过 64 KiB 的剧本文件拒绝读取（too-long）", () => {
		const ws = makeWorkspace();
		mkdirSync(playbooksDir(ws), { recursive: true });
		writeFileSync(
			join(playbooksDir(ws), "huge.md"),
			serializePlaybook(sampleFields()).padEnd(PLAYBOOK_FILE_MAX_BYTES + 16, "x"),
			"utf8",
		);
		const result = readPlaybook({ cwd: ws, id: "huge" });
		expect(result.ok).toBe(false);
		expect(result.reason).toBe("too-long");
		expect(result.message).toContain("字节上限");
	});

	it("目标是目录时读取/删除返回 io-error 而不是崩溃", () => {
		const ws = makeWorkspace();
		mkdirSync(join(playbooksDir(ws), "dir.md"), { recursive: true });
		expect(readPlaybook({ cwd: ws, id: "dir" })).toMatchObject({ ok: false, reason: "io-error" });
		expect(deletePlaybook({ cwd: ws, id: "dir" })).toMatchObject({ ok: false, reason: "io-error" });
	});
});

describe("工作区边界与符号链接防线", () => {
	it(".zerowork 是指向工作区外的符号链接时，四个入口都拒绝 outside-workspace", () => {
		const base = tempDir();
		const ws = join(base, "ws");
		mkdirSync(ws);
		const outside = join(base, "outside");
		mkdirSync(join(outside, "playbooks"), { recursive: true });
		const outsideScript = join(outside, "playbooks", "evil.md");
		writeFileSync(outsideScript, serializePlaybook(sampleFields({ name: "外部" })), "utf8");
		if (!trySymlink(outside, join(ws, ".zerowork"), "dir")) return;

		for (const result of [
			listPlaybooks({ cwd: ws }),
			readPlaybook({ cwd: ws, id: "evil" }),
			deletePlaybook({ cwd: ws, id: "evil" }),
			savePlaybook({ cwd: ws, id: "new", ...sampleFields() }),
		]) {
			expect(result).toMatchObject({ ok: false, reason: "outside-workspace" });
			expect(result.message).toMatch(/\.zerowork/);
		}
		expect(existsSync(join(outside, "playbooks", "new.md"))).toBe(false);
		expect(existsSync(outsideScript)).toBe(true);
	});

	it("playbooks 目录是指向工作区外的符号链接时，四个入口都拒绝 outside-workspace", () => {
		const base = tempDir();
		const ws = join(base, "ws");
		mkdirSync(join(ws, ".zerowork"), { recursive: true });
		const outsidePlaybooks = join(base, "outside-playbooks");
		mkdirSync(outsidePlaybooks, { recursive: true });
		const outsideScript = join(outsidePlaybooks, "outside.md");
		writeFileSync(outsideScript, serializePlaybook(sampleFields({ name: "外部" })), "utf8");
		if (!trySymlink(outsidePlaybooks, join(ws, ".zerowork", "playbooks"), "dir")) return;

		for (const result of [
			listPlaybooks({ cwd: ws }),
			readPlaybook({ cwd: ws, id: "outside" }),
			deletePlaybook({ cwd: ws, id: "outside" }),
			savePlaybook({ cwd: ws, id: "new", ...sampleFields() }),
		]) {
			expect(result).toMatchObject({ ok: false, reason: "outside-workspace" });
			expect(result.message).toMatch(/playbooks/);
		}
		expect(existsSync(join(outsidePlaybooks, "new.md"))).toBe(false);
		expect(existsSync(outsideScript)).toBe(true);
	});

	it("目标文件本身是符号链接时拒绝读写删（不跟随、不覆盖）", () => {
		const base = tempDir();
		const ws = join(base, "ws");
		mkdirSync(join(ws, ".zerowork", "playbooks"), { recursive: true });
		const outside = join(base, "secret.md");
		const secret = serializePlaybook(sampleFields({ name: "机密剧本" }));
		writeFileSync(outside, secret, "utf8");
		const linkPath = join(ws, ".zerowork", "playbooks", "linked.md");
		if (!trySymlink(outside, linkPath, "file")) return;

		const read = readPlaybook({ cwd: ws, id: "linked" });
		expect(read).toMatchObject({ ok: false, reason: "symlink" });
		expect(read.message).toContain("符号链接");

		const save = savePlaybook({ cwd: ws, id: "linked", ...sampleFields({ name: "覆盖尝试" }) });
		expect(save).toMatchObject({ ok: false, reason: "symlink" });
		expect(readFileSync(outside, "utf8")).toBe(secret);

		const removed = deletePlaybook({ cwd: ws, id: "linked" });
		expect(removed).toMatchObject({ ok: false, reason: "symlink" });
		expect(existsSync(linkPath)).toBe(true);
		expect(existsSync(outside)).toBe(true);
		expect(readdirSync(join(ws, ".zerowork", "playbooks")).filter((name) => name.endsWith(".tmp"))).toEqual([]);
	});

	it("指向工作区内的目标文件符号链接同样拒绝（语义是「目标文件不能是链接」）", () => {
		const base = tempDir();
		const ws = join(base, "ws");
		const dir = join(ws, ".zerowork", "playbooks");
		mkdirSync(dir, { recursive: true });
		const realFile = join(dir, "real.md");
		writeFileSync(realFile, serializePlaybook(sampleFields({ name: "真实文件" })), "utf8");
		if (!trySymlink(realFile, join(dir, "alias.md"), "file")) return;

		expect(readPlaybook({ cwd: ws, id: "alias" })).toMatchObject({ ok: false, reason: "symlink" });
		expect(deletePlaybook({ cwd: ws, id: "alias" })).toMatchObject({ ok: false, reason: "symlink" });
		expect(existsSync(realFile)).toBe(true);
	});
});

describe("原子写与失败清理", () => {
	it("rename 失败时返回 io-error 并清理临时文件", () => {
		const ws = makeWorkspace();
		const dir = playbooksDir(ws);
		// 用同名目录占住目标路径，让 rename(tmp, target) 必然失败
		mkdirSync(join(dir, "blocked.md"), { recursive: true });
		const result = savePlaybook({ cwd: ws, id: "blocked", ...sampleFields({ name: "阻塞" }) });
		expect(result.ok).toBe(false);
		expect(result.reason).toBe("io-error");
		expect(result.message).toContain("blocked.md");
		const left = readdirSync(dir).filter((name) => name.endsWith(".tmp"));
		expect(left).toEqual([]);
		expect(readdirSync(dir)).toContain("blocked.md");
	});

	it("保存成功后目录里只剩目标 .md，不残留 .tmp", () => {
		const ws = makeWorkspace();
		savePlaybook({ cwd: ws, id: "clean", ...sampleFields() });
		const names = readdirSync(playbooksDir(ws));
		expect(names).toEqual(["clean.md"]);
	});
});
