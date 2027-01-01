/**
 * 双语对照翻译台核心纯逻辑（`src/main/daemon/translation-core.js`，#816）单元测试。
 *
 * 守六件事：
 *   1. 语言校验（目标 7 种 / 源语言 allowAuto / 标签回落）；
 *   2. 术语表校验（名称 / 描述 / 1–100 条 / 词长 / 控制字符 / 重复大小写不敏感带 entryIndex）；
 *   3. 段落拆分（Markdown 按空行、文本按非空行、CRLF 归一）；
 *   4. 提示词（语言 / 术语映射 / 补充要求 / 编号段落 / 截断标注 / 空段落拒绝）；
 *   5. 解析（围栏与前后说明取 JSON / 未知 id 与非对象跳过 / 空文本与缺段 missing / 重复 id 取首个 / 非法输出拒绝）；
 *   6. 双语渲染与文件名清理（.docx 保持、其余落 .md、重名编号、长度、保留名）。
 */
import { describe, expect, it } from "vitest";
import {
	TRANSLATION_MAX_FILE_NAME_CHARS,
	TRANSLATION_MAX_FILES,
	TRANSLATION_MAX_GLOSSARY_ENTRIES,
	TRANSLATION_MAX_INSTRUCTION,
	TRANSLATION_MAX_PARAGRAPHS,
	TRANSLATION_MAX_TEXT_CHARS,
	TRANSLATION_REASONS,
	TRANSLATION_SOURCE_LANGUAGES,
	TRANSLATION_TARGET_LANGUAGES,
	buildTranslationFileName,
	buildTranslationPrompt,
	normalizeTranslationGlossary,
	normalizeTranslationLanguage,
	parseTranslationOutput,
	renderBilingualMarkdown,
	splitTextParagraphs,
	translationLanguageLabel,
} from "../../src/main/daemon/translation-core.js";

const sampleGlossary = {
	name: "中英产品术语",
	description: "产品文档常用词",
	entries: [
		{ source: "用户", target: "User" },
		{ source: "缺陷", target: "Defect" },
	],
};

describe("语言", () => {
	it("目标语言固定 7 种，源语言含 auto", () => {
		expect(TRANSLATION_TARGET_LANGUAGES.map((item) => item.code)).toEqual([
			"zh-CN",
			"en",
			"ja",
			"ko",
			"fr",
			"de",
			"es",
		]);
		expect(TRANSLATION_SOURCE_LANGUAGES[0]).toEqual({ code: "auto", label: "自动识别" });
		expect(TRANSLATION_SOURCE_LANGUAGES).toHaveLength(8);
	});

	it("校验目标 / 源语言与 allowAuto", () => {
		expect(normalizeTranslationLanguage("en")).toEqual({ ok: true, code: "en" });
		expect(normalizeTranslationLanguage("auto")).toMatchObject({ ok: false, reason: "invalid-language" });
		expect(normalizeTranslationLanguage("auto", { allowAuto: true })).toEqual({ ok: true, code: "auto" });
		expect(normalizeTranslationLanguage("ja", { allowAuto: true })).toEqual({ ok: true, code: "ja" });
		expect(normalizeTranslationLanguage("xx")).toMatchObject({ ok: false, reason: "invalid-language" });
		expect(normalizeTranslationLanguage(123)).toMatchObject({ ok: false, reason: "invalid-language" });
	});

	it("标签：已知代码映射，未知原样返回", () => {
		expect(translationLanguageLabel("zh-CN")).toBe("简体中文");
		expect(translationLanguageLabel("de")).toBe("Deutsch");
		expect(translationLanguageLabel("auto")).toBe("自动识别");
		expect(translationLanguageLabel("xx")).toBe("xx");
		expect(translationLanguageLabel(undefined)).toBe("");
	});
});

describe("术语表校验", () => {
	it("正常术语表规整并 trim", () => {
		const result = normalizeTranslationGlossary({
			name: "  商务  ",
			description: "  说明 ",
			entries: [{ source: " 甲方 ", target: " Party A " }],
		});
		expect(result).toEqual({
			ok: true,
			glossary: {
				name: "商务",
				description: "说明",
				entries: [{ source: "甲方", target: "Party A" }],
			},
		});
	});

	it("名称必填、长度上限与条目数量边界", () => {
		expect(normalizeTranslationGlossary(null)).toMatchObject({ ok: false, reason: "invalid-glossary" });
		expect(normalizeTranslationGlossary({ name: " ", entries: [{ source: "a", target: "b" }] })).toMatchObject({
			ok: false,
			reason: "invalid-glossary",
		});
		expect(
			normalizeTranslationGlossary({ name: "x".repeat(61), entries: [{ source: "a", target: "b" }] }),
		).toMatchObject({ ok: false, reason: "invalid-glossary" });
		expect(
			normalizeTranslationGlossary({
				name: "表",
				description: "d".repeat(201),
				entries: [{ source: "a", target: "b" }],
			}),
		).toMatchObject({ ok: false, reason: "invalid-glossary" });
		expect(normalizeTranslationGlossary({ name: "空", entries: [] })).toMatchObject({
			ok: false,
			reason: "too-few-terms",
		});
		const many = Array.from({ length: TRANSLATION_MAX_GLOSSARY_ENTRIES + 1 }, (_, i) => ({
			source: `词${i}`,
			target: `w${i}`,
		}));
		expect(normalizeTranslationGlossary({ name: "多", entries: many })).toMatchObject({
			ok: false,
			reason: "too-many-terms",
		});
	});

	it("条目逐项校验：缺词、超长、控制字符，带 entryIndex", () => {
		expect(normalizeTranslationGlossary({ name: "a", entries: ["x"] })).toMatchObject({
			ok: false,
			reason: "invalid-term",
			entryIndex: 0,
		});
		expect(
			normalizeTranslationGlossary({
				name: "a",
				entries: [
					{ source: "ok", target: "ok" },
					{ source: "", target: "x" },
				],
			}),
		).toMatchObject({ ok: false, reason: "invalid-term", entryIndex: 1 });
		expect(
			normalizeTranslationGlossary({ name: "a", entries: [{ source: "a", target: "y".repeat(61) }] }),
		).toMatchObject({ ok: false, reason: "invalid-term", entryIndex: 0 });
		expect(
			normalizeTranslationGlossary({ name: "a", entries: [{ source: "a\nb", target: "c" }] }),
		).toMatchObject({ ok: false, reason: "invalid-term", entryIndex: 0 });
	});

	it("重复原文（大小写不敏感）拒绝并带 entryIndex", () => {
		const result = normalizeTranslationGlossary({
			name: "a",
			entries: [
				{ source: "API", target: "接口" },
				{ source: "api", target: "API" },
			],
		});
		expect(result).toMatchObject({ ok: false, reason: "duplicate-term", entryIndex: 1 });
		expect(TRANSLATION_REASONS).toContain(result.reason);
	});
});

describe("段落拆分", () => {
	it("Markdown 按空行分块，trim 并过滤空段", () => {
		const text = "# 标题\r\n\r\n第一段\n续行\n\n\n第二段\n   \n第三段";
		expect(splitTextParagraphs(text, ".md")).toEqual(["# 标题", "第一段\n续行", "第二段", "第三段"]);
		expect(splitTextParagraphs("a\n\nb", ".markdown")).toEqual(["a", "b"]);
	});

	it("文本按非空行拆分", () => {
		expect(splitTextParagraphs(" 第一行 \r\n\n第二行\n   \n第三行\n", ".txt")).toEqual(["第一行", "第二行", "第三行"]);
		expect(splitTextParagraphs("a\n\nb", ".txt")).toEqual(["a", "b"]);
		expect(splitTextParagraphs("", ".txt")).toEqual([]);
		expect(splitTextParagraphs(null, ".txt")).toEqual([]);
	});
});

describe("提示词", () => {
	it("包含语言、术语映射、补充要求、编号段落与输出形状", () => {
		const result = buildTranslationPrompt({
			docName: "合同.md",
			ext: ".md",
			paragraphs: ["甲方应当履行义务。", "缺陷需在迭代内修复。"],
			targetLanguage: "en",
			sourceLanguage: "zh-CN",
			glossary: sampleGlossary,
			instruction: "保持正式语气",
		});
		expect(result.ok).toBe(true);
		expect(result.prompt).toContain("English");
		expect(result.prompt).toContain("简体中文");
		expect(result.prompt).toContain("- 用户 → User");
		expect(result.prompt).toContain("- 缺陷 → Defect");
		expect(result.prompt).toContain("保持正式语气");
		expect(result.prompt).toContain("[1] 甲方应当履行义务。");
		expect(result.prompt).toContain("[2] 缺陷需在迭代内修复。");
		expect(result.prompt).toContain('{ "translations": [ { "id": 1, "text": "<翻译后的段落>" } ] }');
		expect(result.prompt).toContain("合同.md");
		expect(result.truncated).toBe(false);
	});

	it("无术语表与无补充要求写占位；源语言默认自动识别", () => {
		const result = buildTranslationPrompt({ paragraphs: ["hello"], targetLanguage: "zh-CN" });
		expect(result.ok).toBe(true);
		expect(result.prompt).toContain("（未使用术语表）");
		expect(result.prompt).toContain("（无额外要求）");
		expect(result.prompt).toContain("自动识别");
	});

	it("超出 maxChars 截断并前后标注", () => {
		const result = buildTranslationPrompt({
			paragraphs: ["a".repeat(60), "b".repeat(60)],
			targetLanguage: "en",
			maxChars: 20,
		});
		expect(result.ok).toBe(true);
		expect(result.truncated).toBe(true);
		expect(result.prompt).toContain("（以下仅为待翻译段落的前 20 字符，内容过长已截断）");
		expect(result.prompt).toContain("（以上仅为待翻译段落的前 20 字符，内容过长已截断）");
		expect(result.prompt).not.toContain("b".repeat(60));
		expect(TRANSLATION_MAX_TEXT_CHARS).toBe(24000);
	});

	it("空段落 / 非法语言 / 超长补充要求拒绝", () => {
		expect(buildTranslationPrompt({ paragraphs: [], targetLanguage: "en" })).toMatchObject({
			ok: false,
			reason: "empty-paragraphs",
		});
		expect(buildTranslationPrompt({ paragraphs: ["  "], targetLanguage: "en" })).toMatchObject({
			ok: false,
			reason: "empty-paragraphs",
		});
		expect(buildTranslationPrompt({ paragraphs: ["x"], targetLanguage: "auto" })).toMatchObject({
			ok: false,
			reason: "invalid-language",
		});
		expect(
			buildTranslationPrompt({
				paragraphs: ["x"],
				targetLanguage: "en",
				instruction: "i".repeat(TRANSLATION_MAX_INSTRUCTION + 1),
			}),
		).toMatchObject({ ok: false, reason: "invalid-request" });
	});
});

describe("译文解析", () => {
	it("正常解析并保留顺序", () => {
		const raw = JSON.stringify({
			translations: [
				{ id: 2, text: " Second " },
				{ id: 1, text: "First" },
			],
		});
		const result = parseTranslationOutput(raw, { paragraphs: ["一", "二"] });
		expect(result).toEqual({
			ok: true,
			paragraphs: [
				{ id: 1, source: "一", translation: "First", status: "done" },
				{ id: 2, source: "二", translation: "Second", status: "done" },
			],
			counts: { total: 2, translated: 2, missing: 0 },
		});
	});

	it("围栏与前后说明能提取 JSON", () => {
		const raw = '好的，结果如下：\n```json\n{"translations":[{"id":1,"text":"Hi"}]}\n```\n希望有帮助';
		const result = parseTranslationOutput(raw, { paragraphs: ["你好"] });
		expect(result.ok).toBe(true);
		expect(result.paragraphs[0]).toMatchObject({ translation: "Hi", status: "done" });
	});

	it("缺失段落不伪造：漏段、空文本、未知 id、非对象与越界 id 跳过", () => {
		const raw = JSON.stringify({
			translations: [
				null,
				{ id: 0, text: "zero" },
				{ id: 99, text: "out" },
				{ id: 1.5, text: "float" },
				{ id: "2", text: "string-id" },
				{ id: 2, text: "   " },
				{ id: 3, text: "" },
			],
		});
		const result = parseTranslationOutput(raw, { paragraphs: ["a", "b", "c"] });
		expect(result.ok).toBe(true);
		expect(result.paragraphs).toEqual([
			{ id: 1, source: "a", translation: "", status: "missing" },
			{ id: 2, source: "b", translation: "", status: "missing" },
			{ id: 3, source: "c", translation: "", status: "missing" },
		]);
		expect(result.counts).toEqual({ total: 3, translated: 0, missing: 3 });
	});

	it("重复 id 取首个", () => {
		const raw = JSON.stringify({
			translations: [
				{ id: 1, text: "first" },
				{ id: 1, text: "second" },
			],
		});
		const result = parseTranslationOutput(raw, { paragraphs: ["a"] });
		expect(result.paragraphs[0].translation).toBe("first");
	});

	it("非法输出拒绝：空、非 JSON、缺 translations、非数组", () => {
		expect(parseTranslationOutput("  ", { paragraphs: ["a"] })).toMatchObject({
			ok: false,
			reason: "invalid-output",
		});
		expect(parseTranslationOutput("not json", { paragraphs: ["a"] })).toMatchObject({
			ok: false,
			reason: "invalid-output",
		});
		expect(parseTranslationOutput("{}", { paragraphs: ["a"] })).toMatchObject({
			ok: false,
			reason: "invalid-output",
		});
		expect(parseTranslationOutput('{"translations":{}}', { paragraphs: ["a"] })).toMatchObject({
			ok: false,
			reason: "invalid-output",
		});
	});

	it("空段落数组返回 ok 空结果", () => {
		expect(parseTranslationOutput("{}", { paragraphs: [] })).toEqual({
			ok: true,
			paragraphs: [],
			counts: { total: 0, translated: 0, missing: 0 },
		});
	});
});

describe("双语渲染", () => {
	it("包含标题、时间、计数与逐段原文 / 译文，缺失写未翻译", () => {
		const now = new Date(2027, 0, 2, 9, 5).getTime();
		const markdown = renderBilingualMarkdown({
			documentName: "合同.md",
			targetLanguage: "en",
			now,
			paragraphs: [
				{ id: 1, source: "甲方", translation: "Party A", status: "done" },
				{ id: 2, source: "乙方", translation: "", status: "missing" },
			],
		});
		expect(markdown).toContain("# 双语对照 · 合同.md（English）");
		expect(markdown).toContain("- 生成时间：2027-01-02 09:05");
		expect(markdown).toContain("- 段落：共 2 · 已翻译 1 · 未翻译 1");
		expect(markdown).toContain("## 1\n\n**原文**\n\n甲方\n\n**译文**\n\nParty A");
		expect(markdown).toContain("## 2\n\n**原文**\n\n乙方\n\n**译文**\n\n（未翻译）");
		expect(markdown.endsWith("\n")).toBe(true);
	});

	it("空输入也能渲染且不省略段落", () => {
		const markdown = renderBilingualMarkdown({ paragraphs: [{ id: 1, source: "x", translation: "y" }] });
		expect(markdown).toContain("# 双语对照 · 未命名文档（未指定语言）");
		expect(markdown).toContain("**译文**\n\ny");
	});
});

describe("双语文档文件名", () => {
	const now = new Date(2027, 0, 2, 9, 5).getTime();

	it("docx 保持 docx，其余落 md", () => {
		expect(buildTranslationFileName({ originalName: "合同.docx", now })).toBe("双语-合同-20270102-0905.docx");
		expect(buildTranslationFileName({ originalName: "说明.txt", now })).toBe("双语-说明-20270102-0905.md");
		expect(buildTranslationFileName({ originalName: "README.markdown", now })).toBe(
			"双语-README-20270102-0905.md",
		);
		expect(buildTranslationFileName({ originalName: "noext", now })).toBe("双语-noext-20270102-0905.md");
	});

	it("清理非法字符、空主名回落、Windows 保留名加下划线", () => {
		expect(buildTranslationFileName({ originalName: 'a:b*c?d"e<f>g|h.md', now })).toBe(
			"双语-abcdefgh-20270102-0905.md",
		);
		expect(buildTranslationFileName({ originalName: "目录/合同.md", now })).toBe("双语-合同-20270102-0905.md");
		expect(buildTranslationFileName({ originalName: "   ", now })).toBe("双语-文件-20270102-0905.md");
		expect(buildTranslationFileName({ originalName: "CON.txt", now })).toBe("双语-_CON-20270102-0905.md");
	});

	it("重名大小写不敏感追加编号并向总长收敛", () => {
		const first = buildTranslationFileName({ originalName: "合同.md", now });
		expect(buildTranslationFileName({ originalName: "合同.md", now, taken: [first.toUpperCase()] })).toBe(
			"双语-合同-20270102-0905（2）.md",
		);
		const longName = `${"长".repeat(80)}.docx`;
		const name = buildTranslationFileName({ originalName: longName, now });
		expect(Array.from(name).length).toBeLessThanOrEqual(TRANSLATION_MAX_FILE_NAME_CHARS);
		expect(name.endsWith(".docx")).toBe(true);
		expect(
			Array.from(
				buildTranslationFileName({ originalName: longName, now, taken: new Set([name]) }),
			).length,
		).toBeLessThanOrEqual(TRANSLATION_MAX_FILE_NAME_CHARS);
	});

	it("常量上限与文档一致", () => {
		expect(TRANSLATION_MAX_FILES).toBe(10);
		expect(TRANSLATION_MAX_PARAGRAPHS).toBe(300);
	});
});
