/**
 * 资料抽取台核心纯逻辑（`src/main/daemon/extract-core.js`）单元测试（#770）。
 *
 * 守五件事：
 *   1. 字段方案校验与上限（key 规则、类型闭集、字段 1–30、长度上限、重复 key）；
 *   2. 提示词组装（字段定义、类型要求、补充说明、截断标注、空文本拒绝）；
 *   3. 模型输出解析：围栏/前后说明取 JSON、四态（ok/unverified/invalid/missing）、
 *      类型归一（number/date/boolean/text）、引文空白压缩后核验、非法 JSON 拒绝；
 *   4. CSV（BOM、RFC 4180 转义、表头回落）与 XLSX（最小合法包、inlineStr、转义、样式）；
 *   5. 导出文件名（时间戳、清理、重名编号、扩展名校验）与 reason 闭集。
 */
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import {
	EXTRACT_FIELD_TYPES,
	EXTRACT_MAX_EVIDENCE_CHARS,
	EXTRACT_MAX_FIELDS,
	EXTRACT_MAX_FILE_NAME_CHARS,
	EXTRACT_MAX_LABEL,
	EXTRACT_MAX_SCHEMA_NAME,
	EXTRACT_MAX_VALUE_CHARS,
	EXTRACT_REASONS,
	buildExportFileName,
	buildExtractPrompt,
	fieldLabel,
	isValidFieldKey,
	normalizeExtractSchema,
	normalizeWhitespace,
	parseExtractOutput,
	renderExtractCsv,
	renderExtractXlsx,
} from "../../src/main/daemon/extract-core.js";


function expectFail(result, reason, includes = "") {
	expect(result.ok).toBe(false);
	expect(result.reason).toBe(reason);
	expect(EXTRACT_REASONS).toContain(result.reason);
	if (includes !== "") expect(result.message).toContain(includes);
}

const SCHEMA = normalizeExtractSchema({
	name: "合同关键信息",
	description: "从合同中抽取基本信息",
	instruction: "金额只取合同总金额",
	fields: [
		{ key: "party", label: "甲方", type: "text", description: "甲方公司全称" },
		{ key: "amount", label: "金额", type: "number", required: true },
		{ key: "sign_date", label: "签署日期", type: "date" },
		{ key: "is_renewal", label: "是否续签", type: "boolean", required: false },
	],
}).schema;

const SOURCE = "甲方：甲公司\n合同总金额：1,234.50 元\n签署日期：2026 年 1 月 5 日\n是否续签：否";

function parseRaw(value, overrides = {}) {
	return parseExtractOutput(typeof value === "string" ? value : JSON.stringify(value), {
		schema: SCHEMA,
		sourceText: SOURCE,
		...overrides,
	});
}

describe("字段方案校验", () => {
	it("合法方案：默认值补全（type=text、required=true、空标签回退 key）", () => {
		const result = normalizeExtractSchema({
			name: "  简易方案 ",
			fields: [{ key: "a" }, { key: "b", label: " 乙 ", type: "number", required: false, description: " 数字 " }],
		});
		expect(result).toEqual({
			ok: true,
			schema: {
				name: "简易方案",
				description: "",
				instruction: "",
				fields: [
					{ key: "a", label: "", type: "text", description: "", required: true },
					{ key: "b", label: "乙", type: "number", description: "数字", required: false },
				],
			},
		});
		expect(EXTRACT_FIELD_TYPES).toEqual(["text", "number", "date", "boolean"]);
		expect(fieldLabel({ key: "a", label: "" })).toBe("a");
		expect(fieldLabel({ key: "a", label: "甲" })).toBe("甲");
	});

	it("方案级字段校验：名称/描述/补充说明/字段数量", () => {
		expectFail(normalizeExtractSchema(null), "invalid-schema");
		expectFail(normalizeExtractSchema({ fields: [{ key: "a" }] }), "invalid-schema", "名称");
		expectFail(normalizeExtractSchema({ name: "  ", fields: [{ key: "a" }] }), "invalid-schema", "名称");
		expectFail(
			normalizeExtractSchema({ name: "x".repeat(EXTRACT_MAX_SCHEMA_NAME + 1), fields: [{ key: "a" }] }),
			"invalid-schema",
			"名称",
		);
		expectFail(normalizeExtractSchema({ name: "n", description: 1, fields: [{ key: "a" }] }), "invalid-schema", "描述");
		expectFail(normalizeExtractSchema({ name: "n", description: "x".repeat(201), fields: [{ key: "a" }] }), "invalid-schema", "描述");
		expectFail(normalizeExtractSchema({ name: "n", instruction: {}, fields: [{ key: "a" }] }), "invalid-schema", "补充说明");
		expectFail(normalizeExtractSchema({ name: "n", instruction: "x".repeat(2001), fields: [{ key: "a" }] }), "invalid-schema", "补充说明");
		expectFail(normalizeExtractSchema({ name: "n", fields: [] }), "too-few-fields", "至少");
		expectFail(normalizeExtractSchema({ name: "n", fields: "x" }), "invalid-field", "数组");
		const many = Array.from({ length: EXTRACT_MAX_FIELDS + 1 }, (_, i) => ({ key: `f${i}` }));
		expectFail(normalizeExtractSchema({ name: "n", fields: many }), "too-many-fields", String(EXTRACT_MAX_FIELDS));
	});

	it("字段校验：key / type / label / description / required / 重复", () => {
		const base = { name: "n" };
		expectFail(normalizeExtractSchema({ ...base, fields: [null] }), "invalid-field", "对象");
		expectFail(normalizeExtractSchema({ ...base, fields: [{ key: "bad-key" }] }), "invalid-field", "key 不合法");
		expectFail(normalizeExtractSchema({ ...base, fields: [{ key: "1a" }] }), "invalid-field", "key 不合法");
		expectFail(normalizeExtractSchema({ ...base, fields: [{ key: "" }] }), "invalid-field", "key 不合法");
		expectFail(normalizeExtractSchema({ ...base, fields: [{ key: "a".repeat(25) }] }), "invalid-field", "key 不合法");
		expect(isValidFieldKey("a".repeat(24))).toBe(true);
		expect(isValidFieldKey("_x1")).toBe(true);
		expect(isValidFieldKey("bad-key")).toBe(false);
		expectFail(normalizeExtractSchema({ ...base, fields: [{ key: "a", type: "money" }] }), "invalid-field", "类型不支持");
		expectFail(normalizeExtractSchema({ ...base, fields: [{ key: "a", type: 1 }] }), "invalid-field", "type");
		expectFail(normalizeExtractSchema({ ...base, fields: [{ key: "a", label: 1 }] }), "invalid-field", "label");
		expectFail(normalizeExtractSchema({ ...base, fields: [{ key: "a", label: "x".repeat(EXTRACT_MAX_LABEL + 1) }] }), "invalid-field", "label");
		expectFail(normalizeExtractSchema({ ...base, fields: [{ key: "a", description: 1 }] }), "invalid-field", "description");
		expectFail(normalizeExtractSchema({ ...base, fields: [{ key: "a", description: "x".repeat(121) }] }), "invalid-field", "description");
		expectFail(normalizeExtractSchema({ ...base, fields: [{ key: "a", required: "yes" }] }), "invalid-field", "required");
		expectFail(normalizeExtractSchema({ ...base, fields: [{ key: "a" }, { key: "a" }] }), "duplicate-field", "重复");
	});
});

describe("提示词组装", () => {
	it("包含说明、字段定义（标签/类型/必填/描述）、输出规则与文档信息", () => {
		const result = buildExtractPrompt({
			schema: SCHEMA,
			docName: "合同.docx",
			ext: ".docx",
			text: SOURCE,
			totalPages: 3,
		});
		expect(result.ok).toBe(true);
		const prompt = result.prompt;
		expect(prompt).toContain("金额只取合同总金额");
		expect(prompt).toContain("- party（甲方）[text，必填]：甲方公司全称");
		expect(prompt).toContain("- is_renewal（是否续签）[boolean，可选]");
		expect(prompt).toContain("YYYY-MM-DD");
		expect(prompt).toContain("不要编造");
		expect(prompt).toContain("- 名称：合同.docx");
		expect(prompt).toContain("- 格式：.docx");
		expect(prompt).toContain("- 页数：共 3 页");
		expect(prompt).toContain(SOURCE);
		expect(prompt).not.toContain("原文过长");
	});

	it("无补充说明给占位；截断（传入或超限）前后标注", () => {
		const noInstruction = buildExtractPrompt({
			schema: { ...SCHEMA, instruction: "" },
			docName: "a.md",
			ext: ".md",
			text: "内容",
		});
		expect(noInstruction.prompt).toContain("（无额外说明）");
		const truncated = buildExtractPrompt({
			schema: SCHEMA,
			docName: "a.md",
			ext: ".md",
			text: "x".repeat(20),
			maxChars: 10,
		});
		expect(truncated.prompt).toContain("仅提供前 10 字");
		expect(truncated.prompt).toContain("（以下仅为原文的前 10 字，原文过长已截断）");
		expect(truncated.prompt).toContain("（以上仅为原文的前 10 字，原文过长已截断）");
	});

	it("空文本 / 非法方案拒绝", () => {
		expectFail(buildExtractPrompt({ schema: SCHEMA, text: "   " }), "invalid-output", "文本内容");
		expectFail(buildExtractPrompt({ schema: { fields: [] }, text: "x" }), "invalid-schema");
	});
});

describe("解析模型输出与引文核验", () => {
	it("四种类型归一 + 引文命中 → ok", () => {
		const result = parseRaw({
			party: { value: "甲公司", evidence: "甲方：甲公司" },
			amount: { value: "1,234.50元", evidence: "合同总金额：1,234.50 元" },
			sign_date: { value: "2026/1/5", evidence: "签署日期：2026 年 1 月 5 日" },
			is_renewal: { value: "false", evidence: "是否续签：否" },
		});
		expect(result.ok).toBe(true);
		expect(result.cells).toEqual({
			party: { value: "甲公司", status: "ok", evidence: "甲方：甲公司" },
			amount: { value: "1234.5", status: "ok", evidence: "合同总金额：1,234.50 元" },
			sign_date: { value: "2026-01-05", status: "ok", evidence: "签署日期：2026 年 1 月 5 日" },
			is_renewal: { value: "否", status: "ok", evidence: "是否续签：否" },
		});
		expect(result.counts).toEqual({ ok: 4, unverified: 0, invalid: 0, missing: 0 });
	});

	it("日期与布尔接受多种写法；数字保留有限值", () => {
		const values = [
			["2026年1月5日", "2026-01-05"],
			["2026.12.31", "2026-12-31"],
			["2026-1-5", "2026-01-05"],
		];
		for (const [input, expected] of values) {
			const result = parseRaw({ sign_date: { value: input, evidence: "签署日期：2026 年 1 月 5 日" } });
			expect(result.cells.sign_date.value).toBe(expected);
			expect(result.cells.sign_date.status).toBe("ok");
		}
		for (const [input, expected] of [
			[true, "是"],
			[false, "否"],
			["yes", "是"],
			["0", "否"],
			["1", "是"],
		]) {
			const result = parseRaw({ is_renewal: { value: input, evidence: "是否续签：否" } });
			expect(result.cells.is_renewal.value).toBe(expected);
		}
		const numeric = parseRaw({ amount: { value: 12.5, evidence: "合同总金额：1,234.50 元" } });
		expect(numeric.cells.amount).toMatchObject({ value: "12.5", status: "ok" });
	});

	it("从代码围栏与前后说明中取出 JSON 对象", () => {
		const fenced = parseExtractOutput(
			'```json\n{"party":{"value":"甲公司","evidence":"甲方：甲公司"}}\n```',
			{ schema: SCHEMA, sourceText: SOURCE },
		);
		expect(fenced.ok).toBe(true);
		expect(fenced.cells.party.status).toBe("ok");
		const chatter = parseExtractOutput(
			'以下是抽取结果：\n{"party":{"value":"甲公司","evidence":"甲方：甲公司"}}\n希望有帮助。',
			{ schema: SCHEMA, sourceText: SOURCE },
		);
		expect(chatter.ok).toBe(true);
		expect(chatter.cells.party.value).toBe("甲公司");
	});

	it("引文空白压缩后仍能命中；缺少引文或引文未命中 → unverified（保留值）", () => {
		const whitespace = parseRaw({ amount: { value: "1234.5", evidence: "合同总金额：1,234.50\n   元" } });
		expect(whitespace.cells.amount.status).toBe("ok");
		const noEvidence = parseRaw({ party: { value: "甲公司", evidence: "" } });
		expect(noEvidence.cells.party).toEqual({
			value: "甲公司",
			status: "unverified",
			evidence: "",
			message: "缺少原文引文，未能核对",
		});
		const wrongEvidence = parseRaw({ party: { value: "乙公司", evidence: "甲方：乙公司" } });
		expect(wrongEvidence.cells.party.status).toBe("unverified");
		expect(wrongEvidence.cells.party.value).toBe("乙公司");
		expect(wrongEvidence.cells.party.message).toContain("未在原文中找到");
		expect(wrongEvidence.counts.unverified).toBe(1);
	});

	it("缺失的几种形态 → missing", () => {
		const result = parseRaw({ amount: null });
		expect(result.cells.party.status).toBe("missing");
		expect(result.cells.amount.status).toBe("missing");
		expect(result.cells.sign_date.status).toBe("missing");
		expect(result.cells.party.value).toBe("");
		const empty = parseRaw({ party: { value: "   ", evidence: "甲方：甲公司" }, amount: { value: null } });
		expect(empty.cells.party.status).toBe("missing");
		expect(empty.cells.party.evidence).toBe("甲方：甲公司");
		expect(empty.cells.amount.status).toBe("missing");
	});

	it("类型不符 → invalid 并保留原值；文本超长截断也标 invalid", () => {
		const number = parseRaw({ amount: { value: "约一万元", evidence: "合同总金额：1,234.50 元" } });
		expect(number.cells.amount).toMatchObject({ value: "约一万元", status: "invalid" });
		expect(number.cells.amount.message).toContain("不是有效数字");
		const date = parseRaw({ sign_date: { value: "2026-02-30", evidence: "签署日期：2026 年 1 月 5 日" } });
		expect(date.cells.sign_date).toMatchObject({ value: "2026-02-30", status: "invalid" });
		const bool = parseRaw({ is_renewal: { value: "也许", evidence: "是否续签：否" } });
		expect(bool.cells.is_renewal).toMatchObject({ value: "也许", status: "invalid" });
		const longText = "字".repeat(EXTRACT_MAX_VALUE_CHARS + 5);
		const text = parseRaw({ party: { value: longText, evidence: "甲方：甲公司" } });
		expect(text.cells.party.status).toBe("invalid");
		expect(text.cells.party.value.length).toBe(EXTRACT_MAX_VALUE_CHARS);
		expect(text.cells.party.message).toContain("已截断");
	});

	it("引文超长截断后核对并给出说明；对象格式不对标 invalid", () => {
		const longEvidence = `甲方：甲公司 ${"x".repeat(EXTRACT_MAX_EVIDENCE_CHARS + 20)}`;
		const source = longEvidence;
		const result = parseExtractOutput(
			JSON.stringify({ party: { value: "甲公司", evidence: longEvidence } }),
			{ schema: SCHEMA, sourceText: source },
		);
		expect(result.cells.party.status).toBe("ok");
		expect(Array.from(result.cells.party.evidence).length).toBe(EXTRACT_MAX_EVIDENCE_CHARS);
		expect(result.cells.party.message).toContain("引文超过");
		const badShape = parseRaw({ party: { foo: "bar" } });
		expect(badShape.cells.party.status).toBe("invalid");
		expect(badShape.cells.party.message).toContain("字段值格式不正确");
	});

	it("非法输出：空 / 非字符串 / 非 JSON / JSON 数组", () => {
		expectFail(parseRaw(""), "invalid-output", "没有返回任何内容");
		expectFail(parseRaw(null), "invalid-output");
		expectFail(parseRaw("not json at all"), "invalid-output", "不是合法的 JSON");
		expectFail(parseRaw("[1,2,3]"), "invalid-output");
		expectFail(parseExtractOutput("{}", { schema: { fields: [] } }), "invalid-schema");
	});

	it("非对象字段值按空串值处理：直接给字符串值视为无引文", () => {
		const result = parseRaw({ party: "甲公司" });
		expect(result.cells.party.value).toBe("甲公司");
		expect(result.cells.party.status).toBe("unverified");
	});

	it("normalizeWhitespace 压缩空白", () => {
		expect(normalizeWhitespace("  a \n\t b  ")).toBe("a b");
	});
});

describe("CSV 渲染", () => {
	it("带 BOM、表头标签回落 key、RFC 4180 转义与缺失值", () => {
		const csv = renderExtractCsv({
			schema: { ...SCHEMA, fields: [...SCHEMA.fields, { key: "raw", label: "", type: "text", required: false }] },
			rows: [
				{ fileName: "合同.docx", values: { party: '甲,公司 "A"', amount: "100", sign_date: "2026-01-05\n第二行" } },
				{ fileName: "第二份.md", values: { party: "乙" } },
			],
		});
		expect(csv.startsWith("﻿")).toBe(true);
		const lines = csv.slice(1).split("\n");
		expect(lines[0]).toBe("文档,甲方,金额,签署日期,是否续签,raw");
		expect(csv).toContain('"甲,公司 ""A"""');
		expect(csv).toContain('"2026-01-05\n第二行"');
		expect(csv.endsWith("\n")).toBe(true);
		expect(csv).toContain("第二份.md,乙,,,,");
	});

	it("空行与非法入参不抛错", () => {
		expect(renderExtractCsv({ schema: SCHEMA, rows: [] })).toBe(
			"﻿文档,甲方,金额,签署日期,是否续签\n",
		);
		expect(renderExtractCsv(null)).toBe("﻿文档\n");
	});
});

describe("XLSX 渲染", () => {
	it("生成最小合法包：关键条目齐全、inlineStr、转义、表头加粗、冻结首行", async () => {
		const buffer = await renderExtractXlsx({
			schema: SCHEMA,
			rows: [{ fileName: "合同.docx", values: { party: '甲<&>"公司', amount: "100", sign_date: "2026-01-05", is_renewal: "否" } }],
		});
		expect(Buffer.isBuffer(buffer)).toBe(true);
		const zip = await JSZip.loadAsync(buffer);
		const names = Object.keys(zip.files);
		for (const expected of [
			"[Content_Types].xml",
			"_rels/.rels",
			"xl/workbook.xml",
			"xl/_rels/workbook.xml.rels",
			"xl/worksheets/sheet1.xml",
			"xl/styles.xml",
		]) {
			expect(names).toContain(expected);
		}
		const sheet = await zip.file("xl/worksheets/sheet1.xml").async("string");
		expect(sheet).toContain('r="A1" t="inlineStr" s="1"');
		expect(sheet).toContain("合同.docx");
		expect(sheet).toContain("甲&lt;&amp;&gt;&quot;公司");
		expect(sheet).toContain("2026-01-05");
		expect(sheet).toContain('state="frozen"');
		expect(sheet).toContain("<row r=\"2\">");
		const workbook = await zip.file("xl/workbook.xml").async("string");
		expect(workbook).toContain('name="合同关键信息"');
		const styles = await zip.file("xl/styles.xml").async("string");
		expect(styles).toContain("<b/>");
	});

	it("工作表名清理非法字符与长度；空行仍生成合法表头", async () => {
		const buffer = await renderExtractXlsx({
			schema: { name: "a/b:c*?[d]".repeat(5), fields: [{ key: "a", label: "A", type: "text" }] },
			rows: [],
		});
		const zip = await JSZip.loadAsync(buffer);
		const workbook = await zip.file("xl/workbook.xml").async("string");
		const match = /<sheet name="([^"]*)"/.exec(workbook);
		expect(match).not.toBeNull();
		expect(match[1]).not.toMatch(/[\\/?*[\]:]/);
		expect(match[1].length).toBeLessThanOrEqual(31);
		const sheet = await zip.file("xl/worksheets/sheet1.xml").async("string");
		expect(sheet).toContain("<row r=\"1\">");
		expect(sheet).not.toContain("<row r=\"2\">");
	});
});

describe("导出文件名", () => {
	it("默认格式含方案名与时间戳、扩展名", () => {
		const now = new Date(2026, 0, 5, 9, 7, 0);
		expect(buildExportFileName({ schemaName: "合同关键信息", ext: "csv", now })).toBe(
			"抽取-合同关键信息-20260105-0907.csv",
		);
		expect(buildExportFileName({ schemaName: "合同关键信息", ext: ".xlsx", now })).toBe(
			"抽取-合同关键信息-20260105-0907.xlsx",
		);
	});

	it("清理非法字符与 Windows 保留名；空方案名回落", () => {
		const now = new Date(2026, 0, 5, 9, 7, 0);
		expect(buildExportFileName({ schemaName: "a/b:c*d? 方案", ext: "csv", now })).toBe(
			"抽取-abcd 方案-20260105-0907.csv",
		);
		expect(buildExportFileName({ schemaName: "CON", ext: "csv", now })).toBe("抽取-_CON-20260105-0907.csv");
		expect(buildExportFileName({ schemaName: "  ", ext: "csv", now })).toBe("抽取-结果-20260105-0907.csv");
	});

	it("重名大小写不敏感追加 （2）（3）；支持 Set / 数组 / 函数；超长截断保留扩展名", () => {
		const now = new Date(2026, 0, 5, 9, 7, 0);
		const first = buildExportFileName({ schemaName: "结果", ext: "csv", now });
		expect(buildExportFileName({ schemaName: "结果", ext: "csv", now, taken: new Set([first]) })).toBe(
			"抽取-结果-20260105-0907（2）.csv",
		);
		expect(
			buildExportFileName({
				schemaName: "结果",
				ext: "csv",
				now,
				taken: [first.toUpperCase(), "抽取-结果-20260105-0907（2）.csv"],
			}),
		).toBe("抽取-结果-20260105-0907（3）.csv");
		expect(
			buildExportFileName({
				schemaName: "结果",
				ext: "xlsx",
				now,
				taken: (candidate) => candidate === "抽取-结果-20260105-0907.xlsx",
			}),
		).toBe("抽取-结果-20260105-0907（2）.xlsx");
		const longName = buildExportFileName({ schemaName: "字".repeat(200), ext: ".xlsx", now });
		expect(longName.endsWith(".xlsx")).toBe(true);
		expect(Array.from(longName).length).toBeLessThanOrEqual(EXTRACT_MAX_FILE_NAME_CHARS);
	});

	it("不支持的扩展名抛错", () => {
		expect(() => buildExportFileName({ schemaName: "a", ext: ".docx" })).toThrow();
	});
});
