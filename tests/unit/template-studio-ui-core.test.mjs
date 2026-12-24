/**
 * 文档模板工坊界面侧纯逻辑（`src/renderer/src/template-studio-core.js`）单元测试（#756）。
 *
 * 守五件事：
 *   1. 模板类型标签与搜索过滤（名称 / 描述 / 字段标签）；
 *   2. 占位符检测与字段配置合并（保留旧配置、新增默认值、非法占位符提示）；
 *   3. 手动表单与草稿校验（必填、默认值、长度、输出文件名模式引用未知字段）；
 *   4. CSV 预览（引号与换行、BOM、空行、表头、缺列、逐行带行号、上限）；
 *   5. 输出文件名预览（模式插值、非法字符清理、截断、批内重名编号）与大小/摘要文案。
 */
import { describe, expect, it } from "vitest";
import {
	TEMPLATE_MAX_ROWS,
	TEMPLATE_STUDIO_SAMPLES,
	TEMPLATE_STUDIO_STEPS,
	alignDraftFields,
	detectPlaceholderKeys,
	fieldChips,
	filterTemplates,
	formatBytes,
	initialFieldValues,
	isValidFieldKey,
	mergeDetectedFields,
	newTemplateDraft,
	parseCsvPreview,
	predictOutputNames,
	previewCsvData,
	templateResultSummary,
	templateToDraft,
	templateTypeKind,
	templateTypeLabel,
	validateFieldForm,
	validateTemplateDraft,
} from "../../src/renderer/src/template-studio-core.js";

const TEMPLATES = [
	{
		id: "notice",
		name: "会议通知",
		description: "通知参会人",
		ext: ".md",
		fields: [
			{ key: "topic", label: "主题" },
			{ key: "time", label: "时间" },
		],
	},
	{ id: "contract", name: "劳动合同", description: "标准合同", ext: ".docx", fields: [{ key: "party", label: "甲方" }] },
	{ id: "memo", name: "备忘录", description: "", ext: ".txt", fields: [] },
];

describe("常量、类型与筛选", () => {
	it("三步与示例常量稳定", () => {
		expect(TEMPLATE_STUDIO_STEPS.map((item) => item.label)).toEqual(["选模板", "填数据", "预览与生成"]);
		expect(TEMPLATE_STUDIO_SAMPLES.length).toBe(2);
		for (const sample of TEMPLATE_STUDIO_SAMPLES) {
			expect(sample.name).toBeTruthy();
			expect(detectPlaceholderKeys(sample.body).ok).toBe(true);
			const keys = detectPlaceholderKeys(sample.body).keys;
			expect(sample.fields.map((field) => field.key)).toEqual(keys);
		}
	});

	it("扩展名 → 类型标签与 kind", () => {
		expect(templateTypeKind(".docx")).toBe("word");
		expect(templateTypeKind("MD")).toBe("markdown");
		expect(templateTypeKind(".markdown")).toBe("markdown");
		expect(templateTypeKind(".txt")).toBe("text");
		expect(templateTypeKind(".pdf")).toBe("other");
		expect(templateTypeLabel(".docx")).toBe("Word");
		expect(templateTypeLabel(".md")).toBe("Markdown");
		expect(templateTypeLabel(".txt")).toBe("文本");
		expect(templateTypeLabel("")).toBe("文档");
	});

	it("搜索过滤：名称、id、描述与字段标签都参与；空查询返回有效项", () => {
		expect(filterTemplates(TEMPLATES, "").map((item) => item.id)).toEqual(["notice", "contract", "memo"]);
		expect(filterTemplates(TEMPLATES, "合同").map((item) => item.id)).toEqual(["contract"]);
		expect(filterTemplates(TEMPLATES, "甲方").map((item) => item.id)).toEqual(["contract"]);
		expect(filterTemplates(TEMPLATES, "NOTICE").map((item) => item.id)).toEqual(["notice"]);
		expect(filterTemplates(TEMPLATES, "时间").map((item) => item.id)).toEqual(["notice"]);
		expect(filterTemplates(TEMPLATES, "不存在")).toEqual([]);
		expect(filterTemplates(null, "x")).toEqual([]);
		expect(filterTemplates([null, "x", ...TEMPLATES], "")).toEqual(TEMPLATES);
	});

	it("字段芯片最多 4 个，多余给 +N；无标签回落 key", () => {
		const fields = Array.from({ length: 6 }, (_, i) => ({ key: `k${i}`, label: i === 1 ? "" : `标签${i}` }));
		expect(fieldChips(fields)).toEqual({ labels: ["标签0", "k1", "标签2", "标签3"], extra: 2 });
		expect(fieldChips(fields, 2)).toEqual({ labels: ["标签0", "k1"], extra: 4 });
		expect(fieldChips(null)).toEqual({ labels: [], extra: 0 });
		expect(fieldChips([null, { key: "a" }])).toEqual({ labels: ["a"], extra: 0 });
	});
});

describe("字段键、占位符与合并", () => {
	it("字段 key 规则", () => {
		expect(isValidFieldKey("topic")).toBe(true);
		expect(isValidFieldKey("_x")).toBe(true);
		expect(isValidFieldKey("1x")).toBe(false);
		expect(isValidFieldKey("bad-key")).toBe(false);
		expect(isValidFieldKey("_index")).toBe(false);
		expect(isValidFieldKey("_index", { allowReserved: true })).toBe(true);
		expect(isValidFieldKey("a".repeat(25))).toBe(false);
	});

	it("检测占位符：去重、允许两侧空格；空/非法/保留/超长/过多报可读错误", () => {
		expect(detectPlaceholderKeys("{{ a }} {{b}} {{a}}")).toEqual({ ok: true, keys: ["a", "b"] });
		expect(detectPlaceholderKeys("纯文本")).toEqual({ ok: true, keys: [] });
		expect(detectPlaceholderKeys("{{}}").message).toContain("缺少字段名");
		expect(detectPlaceholderKeys("{{bad-key}}").message).toContain("英文字母、数字与下划线");
		expect(detectPlaceholderKeys("{{1a}}").message).toContain("不能以数字开头");
		expect(detectPlaceholderKeys("{{_index}}").message).toContain("保留字段名");
		expect(detectPlaceholderKeys(`{{${"a".repeat(25)}}}`).message).toContain("太长");
		const many = Array.from({ length: 41 }, (_, i) => `{{f${i}}}`).join(" ");
		expect(detectPlaceholderKeys(many).message).toContain("字段过多");
		expect(detectPlaceholderKeys(null).ok).toBe(false);
	});

	it("按检测 key 顺序合并字段配置：保留旧配置，新 key 取默认", () => {
		const existing = [
			{ key: "old", label: "旧", required: false, default: "d", placeholder: "p" },
			{ key: "a", label: "甲", required: false, default: "默认甲", placeholder: "填甲" },
		];
		expect(mergeDetectedFields(["b", "a"], existing)).toEqual([
			{ key: "b", label: "b", required: true, default: "", placeholder: "" },
			{ key: "a", label: "甲", required: false, default: "默认甲", placeholder: "填甲" },
		]);
		expect(mergeDetectedFields(null, null)).toEqual([]);
	});

	it("initialFieldValues 回填默认值并保留上次输入", () => {
		const fields = [
			{ key: "a", default: "甲" },
			{ key: "b", default: "乙", required: false },
		];
		expect(initialFieldValues(fields)).toEqual({ a: "甲", b: "乙" });
		expect(initialFieldValues(fields, { a: "新值" })).toEqual({ a: "新值", b: "乙" });
		expect(initialFieldValues(null, null)).toEqual({});
	});
});

describe("手动表单与草稿校验", () => {
	const fields = [
		{ key: "topic", label: "主题", required: true },
		{ key: "note", label: "备注", required: false, default: "无" },
	];

	it("validateFieldForm：必填 / 默认值 / 换行 / 超长", () => {
		expect(validateFieldForm(fields, { topic: "  周会  " })).toEqual({
			ok: true,
			values: { topic: "周会", note: "无" },
		});
		const missing = validateFieldForm(fields, {});
		expect(missing).toMatchObject({ ok: false, fieldKey: "topic" });
		expect(missing.message).toContain("「主题」（topic）");
		expect(validateFieldForm(fields, { topic: "第一行\r\n第二行" }).values.topic).toBe("第一行\n第二行");
		expect(validateFieldForm(fields, { topic: "x".repeat(4001) }).message).toContain("4000");
		expect(validateFieldForm(null, null)).toEqual({ ok: true, values: {} });
	});

	it("alignDraftFields：只保留正文里实际存在的字段并按顺序", () => {
		expect(
			alignDraftFields(["b", "a"], [
				{ key: "a", label: " 甲 ", required: false, default: "x" },
				{ key: "ghost", label: "幽灵" },
			]),
		).toEqual([
			{ key: "b", label: "b", required: true, default: "", placeholder: "" },
			{ key: "a", label: "甲", required: false, default: "x", placeholder: "" },
		]);
	});

	it("validateTemplateDraft：文本模板生成可直接保存的 payload", () => {
		const draft = {
			name: "  会议通知 ",
			description: " 描述 ",
			ext: ".md",
			body: "主题：{{topic}} {{topic}}",
			outputPattern: "{{topic}}-{{_index}}",
			fields: [{ key: "topic", label: " 主题 ", required: false, default: "默认" }],
		};
		const result = validateTemplateDraft(draft);
		expect(result.ok).toBe(true);
		expect(result.payload).toEqual({
			name: "会议通知",
			description: "描述",
			outputPattern: "{{topic}}-{{_index}}",
			fields: [{ key: "topic", label: "主题", required: false, default: "默认", placeholder: "" }],
			ext: ".md",
			body: "主题：{{topic}} {{topic}}",
		});
	});

	it("validateTemplateDraft：各校验失败给出可读消息", () => {
		const base = newTemplateDraft();
		expect(validateTemplateDraft({ ...base, name: "  ", body: "x" }).message).toContain("名称");
		expect(validateTemplateDraft({ ...base, name: "x".repeat(61), body: "x" }).message).toContain("60");
		expect(validateTemplateDraft({ ...base, name: "t", body: "  " }).message).toContain("正文不能为空");
		expect(validateTemplateDraft({ ...base, name: "t", body: "{{bad-key}}" }).message).toContain("不合法");
		expect(
			validateTemplateDraft({ ...base, name: "t", body: "{{a}}", outputPattern: "{{missing}}" }).message,
		).toContain("不存在的字段");
		expect(
			validateTemplateDraft({ ...base, name: "t", body: "{{a}}", outputPattern: "a/b" }).message,
		).toContain("路径分隔符");
		expect(
			validateTemplateDraft({ ...base, name: "t", body: "{{a}}", outputPattern: "{{}}" }).message,
		).toContain("不合法");
		expect(
			validateTemplateDraft({ ...base, name: "t", body: "{{a}}", fields: [{ key: "a", label: "x".repeat(41) }] }).message,
		).toContain("标签");
		expect(
			validateTemplateDraft({ ...base, name: "t", body: "{{a}}", description: "x".repeat(201) }).message,
		).toContain("描述");
	});

	it("validateTemplateDraft：docx 模板不携带 body，字段取既有字段", () => {
		const result = validateTemplateDraft({
			mode: "edit",
			id: "contract",
			ext: ".docx",
			name: "合同",
			description: "",
			outputPattern: "{{party}}-合同",
			fields: [{ key: "party", label: "甲方", required: true }],
		});
		expect(result.ok).toBe(true);
		expect(result.payload).toEqual({
			id: "contract",
			name: "合同",
			description: "",
			outputPattern: "{{party}}-合同",
			fields: [{ key: "party", label: "甲方", required: true, default: "", placeholder: "" }],
		});
		expect(result.payload).not.toHaveProperty("body");
		expect(result.payload).not.toHaveProperty("ext");
	});

	it("templateToDraft 与 newTemplateDraft", () => {
		expect(newTemplateDraft()).toEqual({
			mode: "new",
			ext: ".md",
			name: "",
			description: "",
			body: "",
			outputPattern: "",
			fields: [],
		});
		const draft = templateToDraft({
			id: "notice",
			ext: ".md",
			name: "通知",
			description: "d",
			body: "{{a}}",
			outputPattern: "",
			fields: [{ key: "a", label: "甲" }],
		});
		expect(draft).toMatchObject({ mode: "edit", id: "notice", ext: ".md", body: "{{a}}" });
		expect(draft.fields).toEqual([{ key: "a", label: "甲", required: true, default: "", placeholder: "" }]);
	});
});

describe("CSV 预览", () => {
	const fields = [
		{ key: "party", label: "甲方", required: true },
		{ key: "note", label: "备注", required: false, default: "无" },
	];

	it("解析引号、换行、BOM 与空行", () => {
		const parsed = parseCsvPreview('﻿ party , note \r\n"甲,公司","第一行\r\n第二行"\r\n\r\n乙,\r\n');
		expect(parsed).toEqual({
			ok: true,
			headers: ["party", "note"],
			rows: [
				["甲,公司", "第一行\r\n第二行"],
				["乙", ""],
			],
		});
		expect(parseCsvPreview("a,b\n")).toEqual({ ok: true, headers: ["a", "b"], rows: [] });
	});

	it("解析错误：空 / 未闭合引号 / 空表头 / 非法表头 / 重复表头 / 超大小", () => {
		expect(parseCsvPreview("")).toMatchObject({ ok: false });
		expect(parseCsvPreview('a,b\n"未闭合,2').message).toContain("未闭合");
		expect(parseCsvPreview("a,\n1,2").message).toContain("表头为空");
		expect(parseCsvPreview("bad-key,b\n1,2").message).toContain("不是合法字段名");
		expect(parseCsvPreview("a,a\n1,2").message).toContain("重复");
		expect(parseCsvPreview("a\n" + "x".repeat(2 * 1024 * 1024 + 1)).message).toContain("上限");
		expect(parseCsvPreview(null).ok).toBe(false);
	});

	it("previewCsvData：列映射、默认值、前 5 行预览与行数", () => {
		const csv = "party,extra,note\n甲,x,北京\n乙,y,\n丙,z,上海\n丁,w,\n戊,v,\n己,u,\n";
		const result = previewCsvData({ csvText: csv, fields });
		expect(result.ok).toBe(true);
		expect(result.headers).toEqual(["party", "extra", "note"]);
		expect(result.rowCount).toBe(6);
		expect(result.rows[1]).toEqual({ rowNumber: 2, values: { party: "乙", note: "无" } });
		expect(result.previewRows).toHaveLength(5);
		expect(result.previewRows[0]).toEqual(["甲", "x", "北京"]);
	});

	it("previewCsvData：缺列 / 缺必填带行号 / 只有表头 / 超行数", () => {
		expect(previewCsvData({ csvText: "party\n甲\n", fields }).message).toContain("「备注」（note）");
		expect(previewCsvData({ csvText: "party,note\n甲,a\n,b\n", fields }).message).toContain("第 2 行：");
		expect(previewCsvData({ csvText: "party,note\n", fields }).message).toContain("没有数据行");
		const many = ["party,note", ...Array.from({ length: TEMPLATE_MAX_ROWS + 1 }, (_, i) => `p${i},n`)].join("\n");
		expect(previewCsvData({ csvText: many, fields }).message).toContain(String(TEMPLATE_MAX_ROWS));
		expect(previewCsvData({ csvText: "", fields }).ok).toBe(false);
	});
});

describe("输出文件名预览与摘要", () => {
	it("默认命名、模式插值与内置键、非法字符清理", () => {
		expect(
			predictOutputNames({
				templateName: "会议通知",
				ext: ".md",
				rows: [{ rowNumber: 1, values: {} }],
				batch: false,
			}),
		).toEqual(["会议通知.md"]);
		expect(
			predictOutputNames({
				templateName: "会议通知",
				ext: ".md",
				rows: [
					{ rowNumber: 1, values: { topic: "周会" } },
					{ rowNumber: 2, values: { topic: "周会" } },
				],
				batch: true,
			}),
		).toEqual(["会议通知-1.md", "会议通知-2.md"]);
		expect(
			predictOutputNames({
				templateName: "合同",
				ext: ".docx",
				rows: [
					{ rowNumber: 1, values: { party: "甲/公司" } },
					{ rowNumber: 2, values: { party: "甲/公司" } },
				],
				pattern: "{{party}}-{{_template}}",
				batch: true,
			}),
		).toEqual(["甲公司-合同.docx", "甲公司-合同（2）.docx"]);
	});

	it("超长截断保留扩展名；扩展名不重复；Windows 保留名", () => {
		const names = predictOutputNames({
			templateName: "t",
			ext: ".docx",
			rows: [{ rowNumber: 1, values: { a: "字".repeat(300) } }],
			pattern: "{{a}}.docx",
		});
		expect(names[0].endsWith(".docx")).toBe(true);
		expect(Array.from(names[0]).length).toBeLessThanOrEqual(100);
		expect(
			predictOutputNames({ templateName: "t", ext: ".txt", rows: [{ rowNumber: 1, values: {} }], pattern: "CON" }),
		).toEqual(["_CON.txt"]);
		expect(
			predictOutputNames({ templateName: "t", ext: ".md", rows: [{ rowNumber: 1, values: {} }], pattern: "  .  " }),
		).toEqual(["文档.md"]);
	});

	it("formatBytes 与 templateResultSummary", () => {
		expect(formatBytes(0)).toBe("0 B");
		expect(formatBytes(1536)).toBe("1.5 KB");
		expect(formatBytes(2 * 1024 * 1024)).toBe("2.0 MB");
		expect(formatBytes(-1)).toBe("—");
		expect(formatBytes(undefined)).toBe("—");
		expect(templateResultSummary({ ok: true, count: 2, totalBytes: 2048, outputDir: "输出" })).toBe(
			"已生成 2 份文档（共 2.0 KB）到 输出/",
		);
		expect(templateResultSummary({ ok: true, count: 1, totalBytes: 10 })).toContain("到 生成/");
		expect(templateResultSummary({ ok: false })).toBe("");
		expect(templateResultSummary(null)).toBe("");
	});
});
