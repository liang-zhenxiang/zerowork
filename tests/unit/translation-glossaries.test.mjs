/**
 * 双语对照翻译台术语表存储（`src/main/daemon/translation-glossaries.js`，#817）单元测试。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { normalizeTranslationGlossary } from "../../src/main/daemon/translation-core.js";
import {
	TRANSLATION_GLOSSARY_STORE_REASONS,
	deleteTranslationGlossary,
	deriveTranslationGlossaryId,
	inspectTranslationStore,
	isValidTranslationGlossaryId,
	listTranslationGlossaries,
	readTranslationGlossary,
	sampleTranslationGlossaries,
	saveTranslationGlossary,
	translationGlossariesDir,
} from "../../src/main/daemon/translation-glossaries.js";

const ROOT = mkdtempSync(join(tmpdir(), "zw-translation-glossaries-"));
afterAll(() => {
	rmSync(ROOT, { recursive: true, force: true });
});

function makeWorkspace(name) {
	const dir = join(ROOT, name);
	mkdirSync(dir, { recursive: true });
	return dir;
}

function recordedAudit() {
	const records = [];
	return { records, audit: (record) => records.push(record) };
}

const GLOSSARY = {
	name: "商务术语",
	description: "测试术语表",
	entries: [
		{ source: "甲方", target: "Party A" },
		{ source: "合同", target: "Contract" },
	],
};

describe("id 规则与内置示例", () => {
	it("id 只允许 Unicode 字母 / 数字 / _ / -，长度 1–64", () => {
		expect(isValidTranslationGlossaryId("商务术语")).toBe(true);
		expect(isValidTranslationGlossaryId("glossary_v1-2")).toBe(true);
		expect(isValidTranslationGlossaryId("")).toBe(false);
		expect(isValidTranslationGlossaryId("a/b")).toBe(false);
		expect(isValidTranslationGlossaryId("a.b")).toBe(false);
		expect(isValidTranslationGlossaryId("a".repeat(65))).toBe(false);
		expect(isValidTranslationGlossaryId(null)).toBe(false);
	});

	it("deriveTranslationGlossaryId 清理非法字符、截断、空回落、冲突编号", () => {
		expect(deriveTranslationGlossaryId("商务 / 术语:表")).toBe("商务-术语表");
		expect(deriveTranslationGlossaryId("  ")).toBe("术语表");
		expect(deriveTranslationGlossaryId("a".repeat(100)).length).toBeLessThanOrEqual(64);
		expect(deriveTranslationGlossaryId("商务", new Set(["商务"]))).toBe("商务-2");
		expect(deriveTranslationGlossaryId("商务", new Set(["商务", "商务-2", "商务-3"]))).toBe("商务-4");
	});

	it("内置两个示例合法、只读深拷贝且不写盘", () => {
		const samples = sampleTranslationGlossaries();
		expect(samples.map((item) => item.key)).toEqual(["business_zh_en", "product_zh_en"]);
		expect(samples.map((item) => item.name)).toEqual(["中英商务术语", "中英产品术语"]);
		for (const sample of samples) {
			const normalized = normalizeTranslationGlossary(sample);
			expect(normalized.ok, JSON.stringify(normalized)).toBe(true);
			expect(normalized.glossary.entries.length).toBe(6);
		}
		expect(samples[0].entries[0]).toEqual({ source: "甲方", target: "Party A" });
		samples[0].entries.length = 0;
		expect(sampleTranslationGlossaries()[0].entries.length).toBe(6);
	});

	it("存储 reason 闭集包含预期值", () => {
		for (const reason of ["invalid-id", "not-found", "symlink", "outside-workspace", "io-error"]) {
			expect(Object.values(TRANSLATION_GLOSSARY_STORE_REASONS)).toContain(reason);
		}
	});
});

describe("列表、读取、保存与删除", () => {
	it("目录不存在时列表为空且不创建 .zerowork；读取 / 删除回 not-found", () => {
		const ws = makeWorkspace("empty");
		expect(listTranslationGlossaries({ cwd: ws })).toEqual({ ok: true, glossaries: [], unloaded: [] });
		expect(existsSync(join(ws, ".zerowork"))).toBe(false);
		expect(readTranslationGlossary({ cwd: ws, id: "x" })).toMatchObject({ ok: false, reason: "not-found" });
		expect(deleteTranslationGlossary({ cwd: ws, id: "x" })).toMatchObject({ ok: false, reason: "not-found" });
	});

	it("新建、重名自动编号、读取、编辑与删除", () => {
		const ws = makeWorkspace("crud");
		const audit = recordedAudit();
		const first = saveTranslationGlossary({ cwd: ws, ...GLOSSARY }, { audit: audit.audit });
		expect(first).toMatchObject({ ok: true, updated: false });
		expect(first.glossary.id).toBe("商务术语");
		expect(first.glossary.entries).toEqual(GLOSSARY.entries);
		const savedFile = JSON.parse(readFileSync(join(translationGlossariesDir(ws), "商务术语.json"), "utf8"));
		expect(savedFile).toMatchObject({ version: 1, name: "商务术语", description: "测试术语表" });
		expect(audit.records.at(-1).detail).toBe("术语表保存：商务术语.json");
		expect(JSON.stringify(audit.records)).not.toContain("甲方");

		const second = saveTranslationGlossary({ cwd: ws, ...GLOSSARY, description: "第二份" }, { audit: audit.audit });
		expect(second.glossary.id).toBe("商务术语-2");

		const read = readTranslationGlossary({ cwd: ws, id: "商务术语" });
		expect(read.ok).toBe(true);
		expect(read.glossary.entries).toEqual(GLOSSARY.entries);

		const edited = saveTranslationGlossary(
			{ cwd: ws, id: "商务术语", ...GLOSSARY, description: "编辑后的描述" },
			{ audit: audit.audit },
		);
		expect(edited).toMatchObject({ ok: true, updated: true });
		expect(edited.glossary.description).toBe("编辑后的描述");
		expect(audit.records.at(-1).detail).toBe("术语表保存：商务术语.json（更新）");

		const listed = listTranslationGlossaries({ cwd: ws });
		expect(listed.glossaries.map((item) => item.id).sort()).toEqual(["商务术语", "商务术语-2"].sort());
		expect(listed.unloaded).toEqual([]);

		const deleted = deleteTranslationGlossary({ cwd: ws, id: "商务术语" }, { audit: audit.audit });
		expect(deleted).toEqual({ ok: true, id: "商务术语" });
		expect(audit.records.at(-1).detail).toBe("术语表删除：商务术语.json");
		expect(existsSync(join(translationGlossariesDir(ws), "商务术语.json"))).toBe(false);
		expect(deleteTranslationGlossary({ cwd: ws, id: "商务术语" })).toMatchObject({ ok: false, reason: "not-found" });
	});

	it("非法术语表 / 重复原文 / 非法 id 被拒绝且不写盘", () => {
		const ws = makeWorkspace("invalid");
		expect(saveTranslationGlossary({ cwd: ws, name: "", entries: GLOSSARY.entries })).toMatchObject({
			ok: false,
			reason: "invalid-glossary",
		});
		expect(
			saveTranslationGlossary({
				cwd: ws,
				name: "重复",
				entries: [
					{ source: "API", target: "接口" },
					{ source: "api", target: "API" },
				],
			}),
		).toMatchObject({ ok: false, reason: "duplicate-term", entryIndex: 1 });
		expect(saveTranslationGlossary({ cwd: ws, id: "../evil", ...GLOSSARY })).toMatchObject({
			ok: false,
			reason: "invalid-id",
		});
		expect(existsSync(join(ws, ".zerowork"))).toBe(false);
	});

	it("坏文件进 unloaded 不拖垮列表；符号链接与越界目录被拒绝", () => {
		const ws = makeWorkspace("unloaded");
		saveTranslationGlossary({ cwd: ws, ...GLOSSARY });
		const dir = join(ws, ".zerowork", "glossaries");
		writeFileSync(join(dir, "坏文件.json"), "{ nope");
		writeFileSync(
			join(dir, "重复词.json"),
			JSON.stringify({ name: "重复词", entries: [{ source: "a", target: "b" }, { source: "A", target: "c" }] }),
		);
		writeFileSync(join(dir, "bad.name.json"), JSON.stringify({ name: "x", entries: [] }));
		const listed = listTranslationGlossaries({ cwd: ws });
		expect(listed.glossaries.map((item) => item.id)).toEqual(["商务术语"]);
		expect(listed.unloaded).toHaveLength(3);
		expect(listed.unloaded.some((item) => item.reason === "invalid-id")).toBe(true);
		expect(listed.unloaded.some((item) => item.reason === "duplicate-term")).toBe(true);

		const wsLink = makeWorkspace("symlinked");
		const outside = makeWorkspace("outside-gloss");
		symlinkSync(outside, join(wsLink, ".zerowork"));
		const linked = inspectTranslationStore(wsLink);
		expect(linked.ok).toBe(false);
		expect(linked.reason).toBe("symlink");
		expect(listTranslationGlossaries({ cwd: wsLink })).toMatchObject({ ok: false, reason: "symlink" });

		const wsFileLink = makeWorkspace("filelink");
		saveTranslationGlossary({ cwd: wsFileLink, ...GLOSSARY });
		const target = join(wsFileLink, ".zerowork", "glossaries", "商务术语.json");
		rmSync(target);
		const secret = join(ROOT, "secret.json");
		writeFileSync(secret, JSON.stringify(GLOSSARY));
		symlinkSync(secret, target);
		const read = readTranslationGlossary({ cwd: wsFileLink, id: "商务术语" });
		expect(read).toMatchObject({ ok: false, reason: "symlink" });
	});

	it("工作区无效 / 请求非法返回可读失败", () => {
		expect(listTranslationGlossaries(null)).toMatchObject({ ok: false, reason: "invalid-request" });
		expect(listTranslationGlossaries({ cwd: "" })).toMatchObject({ ok: false, reason: "invalid-workspace" });
		expect(listTranslationGlossaries({ cwd: join(ROOT, "no-such-dir") })).toMatchObject({
			ok: false,
			reason: "invalid-workspace",
		});
		expect(translationGlossariesDir("/tmp/ws").split(sep).slice(-2)).toEqual([".zerowork", "glossaries"]);
	});
});
