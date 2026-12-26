/**
 * 资料抽取台抽取方案存储（`src/main/daemon/extract-schemas.js`，#771）单元测试。
 *
 * 守六件事：
 *   1. 目录不存在时列表返回空、不自动创建 `.zerowork`；
 *   2. 新建 / 重名自动编号 / 编辑 / 删除与 id 规则；
 *   3. 坏 JSON / 非法方案 / 非法文件名 / 符号链接进 `unloaded`，不拖垮列表；
 *   4. `.zerowork`、`extractors` 与目标文件逐层拒绝符号链接与越界；
 *   5. 内置两个示例只读返回深拷贝、不自动写盘；
 *   6. 审计只记文件名，不记补充说明与字段说明正文。
 */
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	EXTRACT_SCHEMA_STORE_REASONS,
	deleteExtractSchema,
	deriveExtractSchemaId,
	extractorsDir,
	isValidExtractSchemaId,
	listExtractSchemas,
	readExtractSchema,
	sampleExtractSchemas,
	saveExtractSchema,
} from "../../src/main/daemon/extract-schemas.js";
import { normalizeExtractSchema } from "../../src/main/daemon/extract-core.js";

const ROOT = mkdtempSync(join(tmpdir(), "zw-extract-schemas-"));
afterAll(() => {
	rmSync(ROOT, { recursive: true, force: true });
});

function makeWorkspace(name) {
	const dir = join(ROOT, name);
	mkdirSync(dir, { recursive: true });
	return dir;
}

const FIELDS = [
	{ key: "party", label: "甲方", type: "text", description: "甲方名称", required: true },
	{ key: "amount", label: "金额", type: "number", required: false },
];

function recordedAudit() {
	const records = [];
	return {
		records,
		audit: (record) => records.push(record),
	};
}

describe("id 规则与示例", () => {
	it("id 只允许 Unicode 字母 / 数字 / _ / -，长度 1–64", () => {
		expect(isValidExtractSchemaId("合同关键信息")).toBe(true);
		expect(isValidExtractSchemaId("contract_v1-2")).toBe(true);
		expect(isValidExtractSchemaId("")).toBe(false);
		expect(isValidExtractSchemaId("a/b")).toBe(false);
		expect(isValidExtractSchemaId("a.b")).toBe(false);
		expect(isValidExtractSchemaId("..")).toBe(false);
		expect(isValidExtractSchemaId("a".repeat(65))).toBe(false);
		expect(isValidExtractSchemaId("a".repeat(64))).toBe(true);
		expect(isValidExtractSchemaId(null)).toBe(false);
	});

	it("deriveExtractSchemaId 清理非法字符、截断、空回落、冲突编号", () => {
		expect(deriveExtractSchemaId("合同 / 关键:信息")).toBe("合同-关键信息");
		expect(deriveExtractSchemaId("  ")).toBe("抽取方案");
		expect(deriveExtractSchemaId("a".repeat(100)).length).toBeLessThanOrEqual(64);
		expect(deriveExtractSchemaId("合同", new Set(["合同"]))).toBe("合同-2");
		expect(deriveExtractSchemaId("合同", new Set(["合同", "合同-2", "合同-3"]))).toBe("合同-4");
	});

	it("内置示例：两个方案合法、只读返回深拷贝", () => {
		const samples = sampleExtractSchemas();
		expect(samples.map((item) => item.key)).toEqual(["contract", "actions"]);
		expect(samples.map((item) => item.name)).toEqual(["合同关键信息", "会议行动项"]);
		for (const sample of samples) {
			const normalized = normalizeExtractSchema(sample);
			expect(normalized.ok).toBe(true);
			expect(normalized.schema.fields.length).toBeGreaterThanOrEqual(3);
		}
		samples[0].name = "被改掉了";
		samples[0].fields.length = 0;
		const again = sampleExtractSchemas();
		expect(again[0].name).toBe("合同关键信息");
		expect(again[0].fields.length).toBeGreaterThanOrEqual(3);
	});
});

describe("列表、读取与空目录", () => {
	it("目录不存在时列表为空且不创建 .zerowork；读取 / 删除回 not-found", () => {
		const ws = makeWorkspace("empty");
		const listed = listExtractSchemas({ cwd: ws });
		expect(listed).toEqual({ ok: true, schemas: [], unloaded: [] });
		expect(existsSync(join(ws, ".zerowork"))).toBe(false);
		expect(readExtractSchema({ cwd: ws, id: "nope" })).toMatchObject({
			ok: false,
			reason: EXTRACT_SCHEMA_STORE_REASONS.NOT_FOUND,
		});
		expect(deleteExtractSchema({ cwd: ws, id: "nope" })).toMatchObject({
			ok: false,
			reason: EXTRACT_SCHEMA_STORE_REASONS.NOT_FOUND,
		});
		expect(existsSync(join(ws, ".zerowork"))).toBe(false);
	});

	it("工作区不存在 / 非目录 / 缺参数给可读失败", () => {
		expect(listExtractSchemas({ cwd: join(ROOT, "missing-ws") })).toMatchObject({
			ok: false,
			reason: EXTRACT_SCHEMA_STORE_REASONS.INVALID_WORKSPACE,
		});
		const file = join(ROOT, "not-a-dir");
		writeFileSync(file, "x");
		expect(listExtractSchemas({ cwd: file })).toMatchObject({
			ok: false,
			reason: EXTRACT_SCHEMA_STORE_REASONS.INVALID_WORKSPACE,
		});
		expect(listExtractSchemas(null)).toMatchObject({
			ok: false,
			reason: EXTRACT_SCHEMA_STORE_REASONS.INVALID_REQUEST,
		});
		expect(listExtractSchemas({ cwd: "" })).toMatchObject({ ok: false });
	});
});

describe("保存、编辑、删除与审计", () => {
	it("新建保存原子写、文件形状正确、审计只记文件名不记说明正文", () => {
		const ws = makeWorkspace("crud");
		const { records, audit } = recordedAudit();
		const secretInstruction = "只有我们知道的补充说明-九一";
		const secretFieldDescription = "字段说明正文不该进审计-九二";
		const saved = saveExtractSchema(
			{
				cwd: ws,
				name: "合同关键信息",
				description: "合同抽取",
				instruction: secretInstruction,
				fields: [
					{ key: "party", label: "甲方", type: "text", description: secretFieldDescription },
					{ key: "amount", label: "金额", type: "number", required: false },
				],
			},
			{ audit },
		);
		expect(saved.ok).toBe(true);
		expect(saved.updated).toBe(false);
		expect(saved.schema.id).toBe("合同关键信息");
		expect(saved.schema.name).toBe("合同关键信息");
		expect(saved.schema.fields.map((field) => field.key)).toEqual(["party", "amount"]);
		expect(typeof saved.schema.updatedAt).toBe("number");

		const filePath = join(extractorsDir(ws), "合同关键信息.json");
		expect(existsSync(filePath)).toBe(true);
		const onDisk = JSON.parse(readFileSync(filePath, "utf8"));
		expect(onDisk).toMatchObject({
			version: 1,
			name: "合同关键信息",
			description: "合同抽取",
			instruction: secretInstruction,
		});
		expect(onDisk.fields[0]).toMatchObject({ key: "party", type: "text", required: true });
		expect(onDisk.fields[1]).toMatchObject({ key: "amount", required: false });

		expect(records).toHaveLength(1);
		expect(records[0]).toMatchObject({ category: "file", outcome: "allowed" });
		expect(records[0].detail).toContain("抽取方案保存：合同关键信息.json");
		expect(records[0].detail).not.toContain(secretInstruction);
		expect(records[0].detail).not.toContain(secretFieldDescription);

		const listed = listExtractSchemas({ cwd: ws });
		expect(listed.ok).toBe(true);
		expect(listed.unloaded).toEqual([]);
		expect(listed.schemas).toHaveLength(1);
		expect(listed.schemas[0]).toMatchObject({ id: "合同关键信息", name: "合同关键信息" });
		expect(listed.schemas[0].instruction).toBe(secretInstruction);
		expect(typeof listed.schemas[0].updatedAt).toBe("number");
	});

	it("重名新建自动编号；显式 id 编辑覆盖同文件并标 updated；读取单个", () => {
		const ws = makeWorkspace("edit");
		const { records, audit } = recordedAudit();
		const first = saveExtractSchema({ cwd: ws, name: "方案", fields: FIELDS }, { audit });
		const second = saveExtractSchema({ cwd: ws, name: "方案", fields: FIELDS }, { audit });
		expect(first.ok).toBe(true);
		expect(second.ok).toBe(true);
		expect(first.schema.id).toBe("方案");
		expect(second.schema.id).toBe("方案-2");

		const edited = saveExtractSchema(
			{ cwd: ws, id: first.schema.id, name: "方案新版", fields: [{ key: "x", type: "boolean" }] },
			{ audit },
		);
		expect(edited.ok).toBe(true);
		expect(edited.updated).toBe(true);
		expect(edited.schema.id).toBe("方案");
		expect(edited.schema.name).toBe("方案新版");
		expect(listExtractSchemas({ cwd: ws }).schemas.map((item) => item.id).sort()).toEqual(["方案", "方案-2"].sort());
		const read = readExtractSchema({ cwd: ws, id: "方案-2" });
		expect(read.ok).toBe(true);
		expect(read.schema.fields.map((field) => field.key)).toEqual(["party", "amount"]);
		expect(records.filter((record) => record.detail.includes("（更新）"))).toHaveLength(1);
	});

	it("校验失败不写盘：非法方案 / 非法 id", () => {
		const ws = makeWorkspace("invalid");
		expect(saveExtractSchema({ cwd: ws, name: "", fields: FIELDS })).toMatchObject({
			ok: false,
			reason: "invalid-schema",
		});
		expect(saveExtractSchema({ cwd: ws, name: "n", fields: [] })).toMatchObject({
			ok: false,
			reason: "too-few-fields",
		});
		expect(saveExtractSchema({ cwd: ws, id: "../evil", name: "n", fields: FIELDS })).toMatchObject({
			ok: false,
			reason: EXTRACT_SCHEMA_STORE_REASONS.INVALID_ID,
		});
		expect(saveExtractSchema({ cwd: ws, id: "a.b", name: "n", fields: FIELDS })).toMatchObject({
			ok: false,
			reason: EXTRACT_SCHEMA_STORE_REASONS.INVALID_ID,
		});
		expect(saveExtractSchema(null)).toMatchObject({ ok: false, reason: "invalid-request" });
		expect(existsSync(join(ws, ".zerowork"))).toBe(false);
	});

	it("删除只删 JSON 并写审计；不存在的 id 回 not-found", () => {
		const ws = makeWorkspace("delete");
		const { records, audit } = recordedAudit();
		const saved = saveExtractSchema({ cwd: ws, name: "待删除", fields: FIELDS }, { audit });
		expect(saved.ok).toBe(true);
		const removed = deleteExtractSchema({ cwd: ws, id: saved.schema.id }, { audit });
		expect(removed).toEqual({ ok: true, id: "待删除" });
		expect(existsSync(join(extractorsDir(ws), "待删除.json"))).toBe(false);
		expect(records.map((record) => record.detail)).toEqual([
			"抽取方案保存：待删除.json",
			"抽取方案删除：待删除.json",
		]);
		expect(deleteExtractSchema({ cwd: ws, id: "待删除" }, { audit })).toMatchObject({
			ok: false,
			reason: EXTRACT_SCHEMA_STORE_REASONS.NOT_FOUND,
		});
		expect(deleteExtractSchema({ cwd: ws, id: "../x" }, { audit })).toMatchObject({
			ok: false,
			reason: EXTRACT_SCHEMA_STORE_REASONS.INVALID_ID,
		});
	});
});

describe("坏文件与符号链接边界", () => {
	it("坏 JSON / 非法方案 / 非法文件名 / 符号链接文件都进 unloaded，其余照常列出", () => {
		const ws = makeWorkspace("unloaded");
		const dir = extractorsDir(ws);
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "good.json"),
			JSON.stringify({ version: 1, name: "正常", fields: [{ key: "a" }] }),
		);
		writeFileSync(join(dir, "bad-json.json"), "{ not json");
		writeFileSync(join(dir, "bad-schema.json"), JSON.stringify({ version: 1, name: "x", fields: [] }));
		writeFileSync(join(dir, "bad.id.json"), JSON.stringify({ version: 1, name: "x", fields: [{ key: "a" }] }));
		const outside = join(ROOT, "outside-schema.json");
		writeFileSync(outside, JSON.stringify({ version: 1, name: "外部", fields: [{ key: "a" }] }));
		symlinkSync(outside, join(dir, "link.json"));
		writeFileSync(join(dir, "notes.txt"), "忽略");

		const listed = listExtractSchemas({ cwd: ws });
		expect(listed.ok).toBe(true);
		expect(listed.schemas.map((item) => item.id)).toEqual(["good"]);
		const reasons = Object.fromEntries(listed.unloaded.map((item) => [item.fileName, item.reason]));
		expect(reasons).toEqual({
			"bad-json.json": "invalid-schema",
			"bad-schema.json": "too-few-fields",
			"bad.id.json": EXTRACT_SCHEMA_STORE_REASONS.INVALID_ID,
			"link.json": EXTRACT_SCHEMA_STORE_REASONS.SYMLINK,
		});
		expect(readExtractSchema({ cwd: ws, id: "link" })).toMatchObject({
			ok: false,
			reason: EXTRACT_SCHEMA_STORE_REASONS.SYMLINK,
		});
		expect(readExtractSchema({ cwd: ws, id: "bad-json" })).toMatchObject({ ok: false, reason: "invalid-schema" });
	});

	it(".zerowork / extractors 目录是符号链接时拒绝（不跟随）", () => {
		const outsideDir = join(ROOT, "outside-extractors");
		mkdirSync(outsideDir, { recursive: true });
		const ws1 = makeWorkspace("symlink-dir1");
		symlinkSync(outsideDir, join(ws1, ".zerowork"));
		expect(listExtractSchemas({ cwd: ws1 })).toMatchObject({
			ok: false,
			reason: EXTRACT_SCHEMA_STORE_REASONS.SYMLINK,
		});
		expect(saveExtractSchema({ cwd: ws1, name: "n", fields: FIELDS })).toMatchObject({
			ok: false,
			reason: EXTRACT_SCHEMA_STORE_REASONS.SYMLINK,
		});

		const ws2 = makeWorkspace("symlink-dir2");
		mkdirSync(join(ws2, ".zerowork"), { recursive: true });
		symlinkSync(outsideDir, join(ws2, ".zerowork", "extractors"));
		expect(listExtractSchemas({ cwd: ws2 })).toMatchObject({
			ok: false,
			reason: EXTRACT_SCHEMA_STORE_REASONS.SYMLINK,
		});
	});

	it("保存时目标文件是符号链接则拒绝写入（不覆盖链接目标）", () => {
		const ws = makeWorkspace("symlink-target");
		const dir = extractorsDir(ws);
		mkdirSync(dir, { recursive: true });
		const outside = join(ROOT, "outside-target.json");
		writeFileSync(outside, "原内容");
		symlinkSync(outside, join(dir, "evil.json"));
		const saved = saveExtractSchema({ cwd: ws, id: "evil", name: "恶意", fields: FIELDS });
		expect(saved).toMatchObject({ ok: false, reason: EXTRACT_SCHEMA_STORE_REASONS.SYMLINK });
		expect(readFileSync(outside, "utf8")).toBe("原内容");
		expect(lstatSync(join(dir, "evil.json")).isSymbolicLink()).toBe(true);
	});
});
