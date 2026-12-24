/**
 * 文档模板工坊核心纯逻辑（`src/main/daemon/doc-template-core.js`）单元测试（#754）。
 *
 * 守六件事：
 *   1. 占位符规则与剧本同口径：`{{key}}`、ASCII 标识符、保留字、单趟替换不递归；
 *   2. 元数据规整与字段合并：以占位符顺序为准、多余元数据只给警告、默认值回填；
 *   3. 值校验：必填/默认值/长度上限/换行统一，错误消息带字段标签与 key；
 *   4. CSV：RFC 4180 引号与换行、BOM、空行、空/重复表头、缺列、逐行校验带行号、行数上限；
 *   5. 输出文件名：模式插值与内置键、非法字符清理、截断保留扩展名、重名编号不覆盖；
 *   6. 所有失败 reason 都在 `TEMPLATE_REASONS` 闭集内。
 */
import { describe, expect, it } from "vitest";
import {
	TEMPLATE_EXTENSIONS,
	TEMPLATE_MAX_CSV_BYTES,
	TEMPLATE_MAX_FIELDS,
	TEMPLATE_MAX_FILE_NAME,
	TEMPLATE_MAX_KEY_LENGTH,
	TEMPLATE_MAX_ROWS,
	TEMPLATE_MAX_VALUE_CHARS,
	TEMPLATE_REASONS,
	TEMPLATE_RESERVED_KEYS,
	buildOutputFileName,
	isTemplateExtension,
	isValidTemplateKey,
	mapCsvRows,
	normalizeTemplateMeta,
	parseCsv,
	renderTextTemplate,
	resolveTemplateFields,
	scanPlaceholders,
	validateOutputPattern,
	validateTemplateValues,
} from "../../src/main/daemon/doc-template-core.js";

function expectFail(result, reason, includes = "") {
	expect(result.ok).toBe(false);
	expect(result.reason).toBe(reason);
	expect(TEMPLATE_REASONS).toContain(result.reason);
	expect(typeof result.message).toBe("string");
	expect(result.message.length).toBeGreaterThan(0);
	if (includes !== "") expect(result.message).toContain(includes);
}

describe("常量与 key 规则", () => {
	it("扩展名白名单只认 .docx / .md / .markdown / .txt", () => {
		expect(TEMPLATE_EXTENSIONS).toEqual([".docx", ".md", ".markdown", ".txt"]);
		expect(isTemplateExtension(".docx")).toBe(true);
		expect(isTemplateExtension("MD")).toBe(true);
		expect(isTemplateExtension(" .markdown ")).toBe(true);
		expect(isTemplateExtension(".txt")).toBe(true);
		expect(isTemplateExtension(".xlsx")).toBe(false);
		expect(isTemplateExtension("")).toBe(false);
		expect(isTemplateExtension(null)).toBe(false);
	});

	it("key 合法与保留字规则", () => {
		expect(isValidTemplateKey("name")).toBe(true);
		expect(isValidTemplateKey("_field1")).toBe(true);
		expect(isValidTemplateKey("1name")).toBe(false);
		expect(isValidTemplateKey("bad-key")).toBe(false);
		expect(isValidTemplateKey("中文")).toBe(false);
		expect(isValidTemplateKey("a".repeat(TEMPLATE_MAX_KEY_LENGTH))).toBe(true);
		expect(isValidTemplateKey("a".repeat(TEMPLATE_MAX_KEY_LENGTH + 1))).toBe(false);
		expect(isValidTemplateKey("_index")).toBe(false);
		expect(isValidTemplateKey("_template")).toBe(false);
		expect(isValidTemplateKey("_index", { allowReserved: true })).toBe(true);
		expect(TEMPLATE_RESERVED_KEYS).toEqual(["_index", "_template"]);
	});
});

describe("scanPlaceholders", () => {
	it("按首见顺序去重，允许两侧空白", () => {
		const result = scanPlaceholders("甲方：{{ party }}，乙方：{{other}}，重复：{{party}}。");
		expect(result).toEqual({ ok: true, keys: ["party", "other"] });
	});

	it("空模板 / 无占位符返回空列表", () => {
		expect(scanPlaceholders("")).toEqual({ ok: true, keys: [] });
		expect(scanPlaceholders("纯文本，没有占位符")).toEqual({ ok: true, keys: [] });
	});

	it("空占位符、非法字段名、超长字段名分别拒绝并可诊断", () => {
		expectFail(scanPlaceholders("{{}}"), "invalid-placeholder", "缺少字段名");
		expectFail(scanPlaceholders("{{   }}"), "invalid-placeholder", "缺少字段名");
		expectFail(scanPlaceholders("{{bad-key}}"), "invalid-placeholder", "英文字母、数字与下划线");
		expectFail(scanPlaceholders("{{1abc}}"), "invalid-placeholder", "不能以数字开头");
		expectFail(scanPlaceholders("{{名字}}"), "invalid-placeholder", "英文字母、数字与下划线");
		const tooLong = "a".repeat(TEMPLATE_MAX_KEY_LENGTH + 1);
		expectFail(scanPlaceholders(`{{${tooLong}}}`), "invalid-placeholder", "太长");
	});

	it("保留字不能作为模板字段，但内置键扫描允许", () => {
		expectFail(scanPlaceholders("{{_index}}"), "invalid-placeholder", "保留字段名");
		expectFail(scanPlaceholders("{{ _template }}"), "invalid-placeholder", "保留字段名");
	});

	it("字段数超过上限拒绝；非字符串拒绝", () => {
		const many = Array.from({ length: TEMPLATE_MAX_FIELDS + 1 }, (_, i) => `{{f${i}}}`).join(" ");
		expectFail(scanPlaceholders(many), "invalid-placeholder", "字段过多");
		expectFail(scanPlaceholders(null), "invalid-placeholder");
	});
});

describe("normalizeTemplateMeta", () => {
	it("空输入给默认值", () => {
		expect(normalizeTemplateMeta()).toEqual({
			ok: true,
			meta: { name: "", description: "", fields: [], outputPattern: "" },
		});
	});

	it("规整名称、描述、字段与输出模式", () => {
		const result = normalizeTemplateMeta({
			name: "  劳动合同  ",
			description: " 标准模板 ",
			outputPattern: "{{_template}}-{{name}}",
			fields: [
				{ key: "name", label: " 姓名 " },
				{ key: "note", label: "备注", required: false, default: "无", placeholder: "可选" },
			],
		});
		expect(result).toEqual({
			ok: true,
			meta: {
				name: "劳动合同",
				description: "标准模板",
				outputPattern: "{{_template}}-{{name}}",
				fields: [
					{ key: "name", label: "姓名", required: true, default: "", placeholder: "" },
					{ key: "note", label: "备注", required: false, default: "无", placeholder: "可选" },
				],
			},
		});
	});

	it("名称 / 描述 / 类型错误分别拒绝", () => {
		expectFail(normalizeTemplateMeta({ name: 1 }), "invalid-meta", "名称");
		expectFail(normalizeTemplateMeta({ name: "x".repeat(61) }), "invalid-meta", "名称");
		expectFail(normalizeTemplateMeta({ description: {} }), "invalid-meta", "描述");
		expectFail(normalizeTemplateMeta({ description: "x".repeat(201) }), "invalid-meta", "描述");
	});

	it("字段字段校验与重复", () => {
		expectFail(normalizeTemplateMeta({ fields: "x" }), "invalid-field", "数组");
		expectFail(normalizeTemplateMeta({ fields: [null] }), "invalid-field", "对象");
		expectFail(normalizeTemplateMeta({ fields: [{ key: "bad-key" }] }), "invalid-field", "key 不合法");
		expectFail(normalizeTemplateMeta({ fields: [{ key: "_index" }] }), "invalid-field", "key 不合法");
		expectFail(normalizeTemplateMeta({ fields: [{ key: "a" }, { key: "a" }] }), "duplicate-field", "重复");
		expectFail(normalizeTemplateMeta({ fields: [{ key: "a", label: 1 }] }), "invalid-field", "label");
		expectFail(normalizeTemplateMeta({ fields: [{ key: "a", label: "x".repeat(41) }] }), "invalid-field", "label");
		expectFail(normalizeTemplateMeta({ fields: [{ key: "a", required: "yes" }] }), "invalid-field", "required");
		expectFail(normalizeTemplateMeta({ fields: [{ key: "a", default: 1 }] }), "invalid-field", "default");
		expectFail(
			normalizeTemplateMeta({ fields: [{ key: "a", default: "x".repeat(TEMPLATE_MAX_VALUE_CHARS + 1) }] }),
			"invalid-field",
			"default",
		);
		expectFail(normalizeTemplateMeta({ fields: [{ key: "a", placeholder: 1 }] }), "invalid-field", "placeholder");
		expectFail(
			normalizeTemplateMeta({ fields: [{ key: "a", placeholder: "x".repeat(121) }] }),
			"invalid-field",
			"placeholder",
		);
		const tooMany = Array.from({ length: TEMPLATE_MAX_FIELDS + 1 }, (_, i) => ({ key: `f${i}` }));
		expectFail(normalizeTemplateMeta({ fields: tooMany }), "invalid-field", "上限");
	});

	it("输出文件名模式校验：路径分隔符 / 换行 / 非法占位符 / 类型与长度", () => {
		expectFail(normalizeTemplateMeta({ outputPattern: "a/b" }), "invalid-pattern", "路径分隔符");
		expectFail(normalizeTemplateMeta({ outputPattern: "a\\b" }), "invalid-pattern", "路径分隔符");
		expectFail(normalizeTemplateMeta({ outputPattern: "a\nb" }), "invalid-pattern", "路径分隔符");
		expectFail(normalizeTemplateMeta({ outputPattern: "{{}}" }), "invalid-pattern", "缺少字段名");
		expectFail(normalizeTemplateMeta({ outputPattern: "{{ bad-key }}" }), "invalid-pattern", "不合法");
		expectFail(normalizeTemplateMeta({ outputPattern: 5 }), "invalid-pattern", "字符串");
		expectFail(normalizeTemplateMeta({ outputPattern: "x".repeat(201) }), "invalid-pattern", "超过");
		// 字段占位符此时不要求存在，留给 validateOutputPattern 校验
		expect(normalizeTemplateMeta({ outputPattern: "{{anything}}-{{_index}}" }).ok).toBe(true);
	});
});

describe("resolveTemplateFields", () => {
	it("以占位符顺序为准，合并元数据并给缺省值", () => {
		const result = resolveTemplateFields({
			placeholderKeys: ["b", "a"],
			metaFields: [
				{ key: "a", label: "甲方", required: false, default: "默认甲", placeholder: "填甲方" },
				{ key: "b" },
			],
		});
		expect(result.ok).toBe(true);
		expect(result.warnings).toEqual([]);
		expect(result.fields).toEqual([
			{ key: "b", label: "b", required: true, default: "", placeholder: "" },
			{ key: "a", label: "甲方", required: false, default: "默认甲", placeholder: "填甲方" },
		]);
	});

	it("元数据多出的字段只给警告不致命；空标签回落 key", () => {
		const result = resolveTemplateFields({
			placeholderKeys: ["a"],
			metaFields: [
				{ key: "a", label: "  " },
				{ key: "ghost", label: "幽灵" },
			],
		});
		expect(result.ok).toBe(true);
		expect(result.fields).toEqual([{ key: "a", label: "a", required: true, default: "", placeholder: "" }]);
		expect(result.warnings).toHaveLength(1);
		expect(result.warnings[0]).toContain("ghost");
		expect(result.warnings[0]).toContain("幽灵");
	});

	it("非法入参不抛错", () => {
		expect(resolveTemplateFields(null)).toEqual({ ok: true, fields: [], warnings: [] });
		expect(resolveTemplateFields({ placeholderKeys: ["a", "a"], metaFields: [null, "x"] }).fields).toHaveLength(1);
	});
});

describe("validateTemplateValues", () => {
	const fields = [
		{ key: "name", label: "姓名", required: true, default: "" },
		{ key: "note", label: "备注", required: false, default: "无" },
		{ key: "opt", label: "", required: false, default: "" },
	];

	it("必填提供值、选填默认值回填、空标签回落 key", () => {
		const result = validateTemplateValues(fields, { name: "  张三  ", note: "" });
		expect(result).toEqual({ ok: true, values: { name: "张三", note: "无", opt: "" } });
	});

	it("必填缺失或全空白拒绝，消息带标签与 key", () => {
		expectFail(validateTemplateValues(fields, {}), "missing-value", "「姓名」（name）");
		expectFail(validateTemplateValues(fields, { name: "   " }), "missing-value", "不能为空");
		const result = validateTemplateValues(
			[{ key: "opt", label: "  ", required: true }],
			{},
		);
		expectFail(result, "missing-value", "「opt」（opt）");
	});

	it("默认值可满足必填；统一换行且只 trim 两端", () => {
		const result = validateTemplateValues(
			[{ key: "body", label: "正文", required: true, default: " 默认\n内容 " }],
			{ body: "  第一行\r\n第二行  " },
		);
		expect(result).toEqual({ ok: true, values: { body: "第一行\n第二行" } });
		const fallback = validateTemplateValues(
			[{ key: "body", label: "正文", required: true, default: " 默认\n内容 " }],
			{},
		);
		expect(fallback.values.body).toBe("默认\n内容");
	});

	it("超过字符上限拒绝并给出长度", () => {
		const long = "字".repeat(TEMPLATE_MAX_VALUE_CHARS + 1);
		expectFail(
			validateTemplateValues([{ key: "body", label: "正文", required: true }], { body: long }),
			"value-too-long",
			String(TEMPLATE_MAX_VALUE_CHARS),
		);
	});

	it("非字符串按空处理；非法入参不抛错", () => {
		expectFail(validateTemplateValues(fields, { name: 123 }), "missing-value");
		expect(validateTemplateValues(null, null)).toEqual({ ok: true, values: {} });
	});
});

describe("renderTextTemplate", () => {
	it("替换全部占位符，允许空格，缺失字段按空串", () => {
		const result = renderTextTemplate("# {{ title }}\n\n{{body}}\n\n{{unknown}}", {
			title: "通知",
			body: "第一行\n第二行",
		});
		expect(result).toEqual({ ok: true, text: "# 通知\n\n第一行\n第二行\n\n" });
	});

	it("单趟替换：值里自带的 {{...}} 不会被再次展开", () => {
		const result = renderTextTemplate("甲方：{{a}}，乙方：{{b}}", {
			a: "{{b}}",
			b: "不该出现",
		});
		expect(result).toEqual({ ok: true, text: "甲方：{{b}}，乙方：不该出现" });
	});

	it("非字符串模板拒绝", () => {
		expectFail(renderTextTemplate(null, {}), "invalid-placeholder");
	});
});

describe("parseCsv", () => {
	it("解析表头与行，去表头两侧空白、去 BOM", () => {
		const result = parseCsv("﻿ name , age \n张三,30\n李四,25\n");
		expect(result).toEqual({
			ok: true,
			headers: ["name", "age"],
			rows: [
				["张三", "30"],
				["李四", "25"],
			],
		});
	});

	it("支持引号内逗号、转义引号与引号内换行", () => {
		const csv = 'name,note\r\n"张,三","他说 ""你好""\r\n第二行"\r\n';
		const result = parseCsv(csv);
		expect(result.ok).toBe(true);
		expect(result.rows).toEqual([["张,三", '他说 "你好"\r\n第二行']]);
	});

	it("忽略全空行 / 尾部换行，不制造空行记录", () => {
		const result = parseCsv("a,b\n\n1,2\n , \n\n3,4");
		expect(result.ok).toBe(true);
		expect(result.rows).toEqual([
			["1", "2"],
			["3", "4"],
		]);
	});

	it("只有表头时返回空 rows", () => {
		expect(parseCsv("a,b\n")).toEqual({ ok: true, headers: ["a", "b"], rows: [] });
	});

	it("空 / 非字符串 / 超大小拒绝", () => {
		expectFail(parseCsv(""), "csv-empty");
		expectFail(parseCsv("  \n \n"), "csv-empty");
		expectFail(parseCsv(null), "csv-empty");
		expectFail(parseCsv("a\n1", { maxBytes: 2 }), "csv-too-large");
		expectFail(parseCsv(`a\n${"x".repeat(TEMPLATE_MAX_CSV_BYTES + 1)}`), "csv-too-large");
	});

	it("未闭合引号拒绝", () => {
		expectFail(parseCsv('a,b\n"未闭合,2\n'), "csv-unterminated-quote", "引号");
	});

	it("空表头 / 非法表头 / 重复表头拒绝", () => {
		expectFail(parseCsv("a,\n1,2\n"), "csv-empty-header", "表头为空");
		expectFail(parseCsv(",b\n1,2\n"), "csv-empty-header", "表头为空");
		expectFail(parseCsv("bad-key,b\n1,2\n"), "csv-empty-header", "不是合法字段名");
		expectFail(parseCsv("a,a\n1,2\n"), "csv-duplicate-header", "重复");
	});
});

describe("mapCsvRows", () => {
	const fields = [
		{ key: "name", label: "姓名", required: true, default: "" },
		{ key: "city", label: "城市", required: false, default: "未填写" },
	];

	it("表头映射字段，多余列忽略，默认值回填，带行号", () => {
		const result = mapCsvRows({
			csvText: "name,extra,city\n张三,x,北京\n李四,y,\n",
			fields,
		});
		expect(result.ok).toBe(true);
		expect(result.rows).toEqual([
			{ rowNumber: 1, values: { name: "张三", city: "北京" } },
			{ rowNumber: 2, values: { name: "李四", city: "未填写" } },
		]);
		expect(result.headers).toEqual(["name", "extra", "city"]);
	});

	it("缺列指出字段标签与 key", () => {
		expectFail(mapCsvRows({ csvText: "name\n张三\n", fields }), "csv-missing-column", "「城市」（city）");
	});

	it("任一行缺失必填整批拒绝并指明第几行与字段", () => {
		expectFail(
			mapCsvRows({ csvText: "name,city\n张三,北京\n   ,上海\n", fields }),
			"missing-value",
			"第 2 行：",
		);
		expectFail(
			mapCsvRows({ csvText: "name,city\n张三,北京\n李四,上海\n", fields: [{ key: "name" }, { key: "city", required: false }, { key: "name2", label: "测试", required: true }] }),
			"csv-missing-column",
		);
	});

	it("单值超长按行号报告", () => {
		const long = "字".repeat(TEMPLATE_MAX_VALUE_CHARS + 1);
		expectFail(mapCsvRows({ csvText: `name,city\n张三,北京\n${long},上海\n`, fields }), "value-too-long", "第 2 行：");
	});

	it("只有表头或空行拒绝；超过行数上限拒绝", () => {
		expectFail(mapCsvRows({ csvText: "name,city\n", fields }), "csv-empty");
		const many = ["name", ...Array.from({ length: TEMPLATE_MAX_ROWS + 1 }, (_, i) => `人${i}`)].join("\n");
		expectFail(mapCsvRows({ csvText: many, fields: [{ key: "name" }] }), "csv-rows-limit", String(TEMPLATE_MAX_ROWS));
		expect(
			mapCsvRows({ csvText: "name\n甲\n乙\n丙\n", fields: [{ key: "name" }], maxRows: 2 }).ok,
		).toBe(false);
		const ok = mapCsvRows({ csvText: "name\n甲\n乙\n", fields: [{ key: "name" }], maxRows: 2 });
		expect(ok.ok).toBe(true);
		expect(ok.rows).toHaveLength(2);
	});
});

describe("validateOutputPattern", () => {
	it("空模式、内置键与已知字段通过", () => {
		expect(validateOutputPattern("")).toEqual({ ok: true, keys: [] });
		expect(validateOutputPattern(undefined)).toEqual({ ok: true, keys: [] });
		expect(validateOutputPattern("{{_template}}-{{name}}-{{_index}}", ["name"])).toEqual({
			ok: true,
			keys: ["_template", "name", "_index"],
		});
	});

	it("引用未知字段、路径分隔符、非法占位符分别拒绝", () => {
		expectFail(validateOutputPattern("{{nope}}", ["name"]), "invalid-pattern", "{{nope}}");
		expectFail(validateOutputPattern("a/b", []), "invalid-pattern", "路径分隔符");
		expectFail(validateOutputPattern("{{}}", []), "invalid-pattern", "缺少字段名");
		expectFail(validateOutputPattern(5, []), "invalid-pattern", "字符串");
		expectFail(validateOutputPattern("x".repeat(201), []), "invalid-pattern", "超过");
	});
});

describe("buildOutputFileName", () => {
	it("默认命名：手动用模板名，批量用模板名-序号", () => {
		expect(buildOutputFileName({ templateName: "会议通知", ext: ".md", index: 1 })).toBe("会议通知.md");
		expect(buildOutputFileName({ templateName: "会议通知", ext: ".md", index: 2, batch: true })).toBe(
			"会议通知-2.md",
		);
		expect(buildOutputFileName({ templateName: "", ext: "txt" })).toBe("文档.txt");
	});

	it("模式插值字段与内置键；未知键为空串", () => {
		expect(
			buildOutputFileName({
				pattern: "{{_template}}-{{name}}-{{_index}}{{nope}}",
				templateName: "合同",
				ext: ".docx",
				values: { name: "张三" },
				index: 3,
				batch: true,
			}),
		).toBe("合同-张三-3.docx");
	});

	it("清理非法字符、路径分隔符、控制字符与首尾点空格", () => {
		expect(
			buildOutputFileName({
				pattern: " ../a/b:c*d?e\"f<g>h|i\u0001  ",
				templateName: "t",
				ext: ".md",
				values: {},
			}),
		).toBe("abcdefghi.md");
		expect(buildOutputFileName({ pattern: "  .  ", templateName: "t", ext: ".md" })).toBe("文档.md");
	});

	it("避开 Windows 保留名", () => {
		expect(buildOutputFileName({ pattern: "CON", templateName: "t", ext: ".txt" })).toBe("_CON.txt");
		expect(buildOutputFileName({ pattern: "lpt1", templateName: "t", ext: ".txt" })).toBe("_lpt1.txt");
	});

	it("扩展名不重复追加", () => {
		expect(buildOutputFileName({ pattern: "{{name}}.md", templateName: "t", ext: ".md", values: { name: "a" } })).toBe(
			"a.md",
		);
		expect(buildOutputFileName({ pattern: "{{name}}.MD", templateName: "t", ext: ".md", values: { name: "a" } })).toBe(
			"a.md",
		);
	});

	it("超长截断并保留扩展名，文件名字符数不超过上限", () => {
		const name = buildOutputFileName({
			pattern: "{{long}}",
			templateName: "t",
			ext: ".docx",
			values: { long: "字".repeat(300) },
		});
		expect(name.endsWith(".docx")).toBe(true);
		expect(Array.from(name).length).toBeLessThanOrEqual(TEMPLATE_MAX_FILE_NAME);
		expect(Array.from(name).length).toBe(TEMPLATE_MAX_FILE_NAME);
	});

	it("重名追加 （2）（3）…，不依赖大小写；支持 Set / 数组 / 函数", () => {
		expect(
			buildOutputFileName({
				pattern: "{{name}}",
				templateName: "t",
				ext: ".md",
				values: { name: "张三" },
				taken: new Set(["张三.md", "张三（2）.md"]),
			}),
		).toBe("张三（3）.md");
		expect(
			buildOutputFileName({
				pattern: "{{name}}",
				templateName: "t",
				ext: ".md",
				values: { name: "Report" },
				taken: ["report.md"],
			}),
		).toBe("Report（2）.md");
		expect(
			buildOutputFileName({
				pattern: "{{name}}",
				templateName: "t",
				ext: ".md",
				values: { name: "a" },
				taken: (candidate) => candidate === "a.md" || candidate === "a（2）.md",
			}),
		).toBe("a（3）.md");
	});

	it("重名编号后仍满足长度上限并保留扩展名", () => {
		const long = "字".repeat(300);
		const taken = new Set([buildOutputFileName({ pattern: "{{long}}", templateName: "t", ext: ".md", values: { long } })]);
		const second = buildOutputFileName({ pattern: "{{long}}", templateName: "t", ext: ".md", values: { long }, taken });
		expect(second.endsWith("（2）.md")).toBe(true);
		expect(Array.from(second).length).toBeLessThanOrEqual(TEMPLATE_MAX_FILE_NAME);
	});
});
