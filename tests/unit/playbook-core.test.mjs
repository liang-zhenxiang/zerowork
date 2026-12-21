/**
 * 剧本纯逻辑（`src/main/daemon/playbook-core.js`）的单测。
 *
 * 这层是整个 Playbook 的唯一口径：解析、校验、插值、序列化与 id 派生都在这里。
 * 错一条就会以「保存成功、读不回来」「变量没替换」「非法内容悄悄落盘」的形态
 * 传到界面与自动化里，所以每个失败分支都连 reason 与文案一起钉住。
 *
 * 不启动 Electron、不读磁盘、不调用模型。
 */
import { describe, expect, it } from "vitest";
import {
	PLAYBOOK_BODY_MAX_CHARS,
	PLAYBOOK_DESCRIPTION_MAX,
	PLAYBOOK_ID_MAX,
	PLAYBOOK_ID_RE,
	PLAYBOOK_INPUT_KEY_MAX,
	PLAYBOOK_INPUT_LABEL_MAX,
	PLAYBOOK_INPUT_MAX,
	PLAYBOOK_INPUT_PLACEHOLDER_MAX,
	PLAYBOOK_INPUT_VALUE_MAX,
	PLAYBOOK_NAME_MAX,
	PLAYBOOK_REASONS,
	composePlaybookPrompt,
	derivePlaybookId,
	interpolatePlaybook,
	isValidPlaybookId,
	normalizePlaybook,
	parsePlaybook,
	serializePlaybook,
	validatePlaybookInputs,
} from "../../src/main/daemon/playbook-core.js";

function input(key, overrides = {}) {
	return { key, label: `标签-${key}`, required: true, ...overrides };
}

function makePlaybook(overrides = {}) {
	return {
		name: "示例剧本",
		description: "一句描述",
		quick: false,
		inputs: [input("source")],
		body: "请处理 {{source}} 的内容",
		...overrides,
	};
}

describe("parsePlaybook —— 合法输入与默认值", () => {
	it("解析手写的 YAML frontmatter，补全缺省字段", () => {
		const raw = `---
name: "周报汇总"
description: "把本周记录整理成周报"
inputs:
  - key: "source"
    label: "本周记录"
    placeholder: "粘贴本周完成的工作"
    required: true
    default: "无"
  - key: "note"
    label: "补充说明"
---
正文使用 {{source}} 与 {{note}}。
`;
		const result = parsePlaybook(raw, "weekly.md");
		expect(result.ok).toBe(true);
		expect(result.playbook).toEqual({
			name: "周报汇总",
			description: "把本周记录整理成周报",
			quick: false,
			inputs: [
				{
					key: "source",
					label: "本周记录",
					placeholder: "粘贴本周完成的工作",
					required: true,
					default: "无",
				},
				{
					key: "note",
					label: "补充说明",
					placeholder: "",
					required: true,
					default: "",
				},
			],
			body: "正文使用 {{source}} 与 {{note}}。",
		});
	});

	it("description / quick / inputs 缺省时按空字符串、false、空数组处理", () => {
		const raw = `---
name: "最简剧本"
---
只有正文。
`;
		const result = parsePlaybook(raw);
		expect(result.ok).toBe(true);
		expect(result.playbook).toEqual({
			name: "最简剧本",
			description: "",
			quick: false,
			inputs: [],
			body: "只有正文。",
		});
	});

	it("去除 BOM 与 CRLF 后仍能解析", () => {
		const raw = "\uFEFF---\r\nname: \"CRLF 剧本\"\r\n---\r\n正文\r\n第二行\r\n";
		const result = parsePlaybook(raw);
		expect(result.ok).toBe(true);
		expect(result.playbook.name).toBe("CRLF 剧本");
		expect(result.playbook.body).toContain("正文");
	});

	it("quick: true 且没有必填输入时合法", () => {
		const raw = serializePlaybook(
			makePlaybook({
				quick: true,
				inputs: [input("source", { required: false })],
				body: "一次性生成 {{source}}",
			}),
		);
		const result = parsePlaybook(raw);
		expect(result.ok).toBe(true);
		expect(result.playbook.quick).toBe(true);
		expect(result.playbook.inputs[0].required).toBe(false);
	});

	it("输入项 key 允许下划线与数字（首字符不能是数字）", () => {
		const raw = serializePlaybook(
			makePlaybook({
				inputs: [input("_private"), input("item2")],
				body: "{{_private}} {{item2}}",
			}),
		);
		expect(parsePlaybook(raw).ok).toBe(true);
	});
});

describe("parsePlaybook —— frontmatter 与字段校验", () => {
	it("不是文本或缺少 frontmatter 是 invalid-frontmatter", () => {
		expect(parsePlaybook(null).reason).toBe(PLAYBOOK_REASONS.INVALID_FRONTMATTER);
		const noFence = parsePlaybook("# 只有标题\n正文");
		expect(noFence.reason).toBe(PLAYBOOK_REASONS.INVALID_FRONTMATTER);
		expect(noFence.message).toContain("frontmatter");
	});

	it("frontmatter 缺少结束分隔线是 invalid-frontmatter 并带文件名", () => {
		const result = parsePlaybook(`---\nname: "x"\n正文`, "broken.md");
		expect(result.ok).toBe(false);
		expect(result.reason).toBe(PLAYBOOK_REASONS.INVALID_FRONTMATTER);
		expect(result.message).toContain("broken.md");
		expect(result.message).toContain("---");
	});

	it("YAML 非法是 invalid-frontmatter", () => {
		const result = parsePlaybook(`---\nname: [unclosed\n---\n正文`, "bad.md");
		expect(result.ok).toBe(false);
		expect(result.reason).toBe(PLAYBOOK_REASONS.INVALID_FRONTMATTER);
		expect(result.message).toContain("bad.md");
	});

	it("缺少 name 或 name 为空是 missing-name", () => {
		const missing = parsePlaybook(`---\ndescription: "x"\n---\n正文`);
		expect(missing.reason).toBe(PLAYBOOK_REASONS.MISSING_NAME);
		expect(missing.message).toContain("name");

		const blank = parsePlaybook(`---\nname: "   "\n---\n正文`);
		expect(blank.reason).toBe(PLAYBOOK_REASONS.MISSING_NAME);
	});

	it("name 超过上限是 too-long 并说明字段", () => {
		const result = parsePlaybook(
			`---\nname: ${JSON.stringify("名".repeat(PLAYBOOK_NAME_MAX + 1))}\n---\n正文`,
		);
		expect(result.ok).toBe(false);
		expect(result.reason).toBe(PLAYBOOK_REASONS.TOO_LONG);
		expect(result.message).toContain("name");
		expect(result.message).toContain(String(PLAYBOOK_NAME_MAX));
	});

	it("description 类型不对与超长分别报 invalid-description / too-long", () => {
		const wrongType = parsePlaybook(`---\nname: "x"\ndescription: 123\n---\n正文`);
		expect(wrongType.reason).toBe(PLAYBOOK_REASONS.INVALID_DESCRIPTION);
		expect(wrongType.message).toContain("description");

		const tooLong = parsePlaybook(
			`---\nname: "x"\ndescription: ${JSON.stringify("字".repeat(PLAYBOOK_DESCRIPTION_MAX + 1))}\n---\n正文`,
		);
		expect(tooLong.reason).toBe(PLAYBOOK_REASONS.TOO_LONG);
		expect(tooLong.message).toContain("description");
	});

	it("quick 不是布尔值是 invalid-quick", () => {
		const result = parsePlaybook(`---\nname: "x"\nquick: "yes"\n---\n正文`);
		expect(result.reason).toBe(PLAYBOOK_REASONS.INVALID_QUICK);
		expect(result.message).toContain("quick");
	});

	it("inputs 不是数组或超过上限是 invalid-inputs", () => {
		const notArray = parsePlaybook(`---\nname: "x"\ninputs: "source"\n---\n正文`);
		expect(notArray.reason).toBe(PLAYBOOK_REASONS.INVALID_INPUTS);
		expect(notArray.message).toContain("inputs");

		const lines = ["---", 'name: "x"', "inputs:"];
		for (let i = 0; i < PLAYBOOK_INPUT_MAX + 1; i += 1) {
			lines.push(`  - key: "k${i}"`, `    label: "标签${i}"`);
		}
		lines.push("---", "正文");
		const tooMany = parsePlaybook(lines.join("\n"));
		expect(tooMany.reason).toBe(PLAYBOOK_REASONS.INVALID_INPUTS);
		expect(tooMany.message).toContain(String(PLAYBOOK_INPUT_MAX));
	});

	it("输入项不是对象是 invalid-inputs", () => {
		const result = parsePlaybook(`---\nname: "x"\ninputs:\n  - "source"\n---\n正文`);
		expect(result.reason).toBe(PLAYBOOK_REASONS.INVALID_INPUTS);
		expect(result.message).toContain("第 1 个输入项");
	});

	it("缺少 key、非法 key、超长 key 都有可诊断错误", () => {
		const missing = parsePlaybook(`---\nname: "x"\ninputs:\n  - label: "标签"\n---\n正文`);
		expect(missing.reason).toBe(PLAYBOOK_REASONS.INVALID_KEY);
		expect(missing.message).toContain("key");

		const invalid = parsePlaybook(`---\nname: "x"\ninputs:\n  - key: "1bad"\n    label: "标签"\n---\n正文`);
		expect(invalid.reason).toBe(PLAYBOOK_REASONS.INVALID_KEY);
		expect(invalid.message).toContain("1bad");

		const tooLong = parsePlaybook(
			`---\nname: "x"\ninputs:\n  - key: ${JSON.stringify("k".repeat(PLAYBOOK_INPUT_KEY_MAX + 1))}\n    label: "标签"\n---\n正文`,
		);
		expect(tooLong.reason).toBe(PLAYBOOK_REASONS.TOO_LONG);
		expect(tooLong.message).toContain("key");
	});

	it("重复 key 是 duplicate-key 并指出是哪一个", () => {
		const result = parsePlaybook(
			`---\nname: "x"\ninputs:\n  - key: "source"\n    label: "一"\n  - key: "source"\n    label: "二"\n---\n正文`,
		);
		expect(result.reason).toBe(PLAYBOOK_REASONS.DUPLICATE_KEY);
		expect(result.message).toContain("source");
	});

	it("缺少 label 或 label 超长分别报 invalid-inputs / too-long", () => {
		const missing = parsePlaybook(`---\nname: "x"\ninputs:\n  - key: "source"\n---\n正文`);
		expect(missing.reason).toBe(PLAYBOOK_REASONS.INVALID_INPUTS);
		expect(missing.message).toContain("label");

		const tooLong = parsePlaybook(
			`---\nname: "x"\ninputs:\n  - key: "source"\n    label: ${JSON.stringify("标".repeat(PLAYBOOK_INPUT_LABEL_MAX + 1))}\n---\n正文`,
		);
		expect(tooLong.reason).toBe(PLAYBOOK_REASONS.TOO_LONG);
		expect(tooLong.message).toContain("label");
	});

	it("placeholder / required / default 类型不对都是 invalid-inputs", () => {
		const withPlaceholder = parsePlaybook(
			`---\nname: "x"\ninputs:\n  - key: "source"\n    label: "来源"\n    placeholder: 12\n---\n正文`,
		);
		expect(withPlaceholder.reason).toBe(PLAYBOOK_REASONS.INVALID_INPUTS);
		expect(withPlaceholder.message).toContain("placeholder");

		const withRequired = parsePlaybook(
			`---\nname: "x"\ninputs:\n  - key: "source"\n    label: "来源"\n    required: "yes"\n---\n正文`,
		);
		expect(withRequired.reason).toBe(PLAYBOOK_REASONS.INVALID_INPUTS);
		expect(withRequired.message).toContain("required");

		const withDefault = parsePlaybook(
			`---\nname: "x"\ninputs:\n  - key: "source"\n    label: "来源"\n    default: 12\n---\n正文`,
		);
		expect(withDefault.reason).toBe(PLAYBOOK_REASONS.INVALID_INPUTS);
		expect(withDefault.message).toContain("default");
	});

	it("placeholder / default 超长是 too-long", () => {
		const placeholder = parsePlaybook(
			`---\nname: "x"\ninputs:\n  - key: "source"\n    label: "来源"\n    placeholder: ${JSON.stringify("占".repeat(PLAYBOOK_INPUT_PLACEHOLDER_MAX + 1))}\n---\n正文`,
		);
		expect(placeholder.reason).toBe(PLAYBOOK_REASONS.TOO_LONG);
		expect(placeholder.message).toContain("placeholder");

		const def = parsePlaybook(
			`---\nname: "x"\ninputs:\n  - key: "source"\n    label: "来源"\n    default: ${JSON.stringify("值".repeat(PLAYBOOK_INPUT_VALUE_MAX + 1))}\n---\n正文`,
		);
		expect(def.reason).toBe(PLAYBOOK_REASONS.TOO_LONG);
		expect(def.message).toContain("default");
	});

	it("正文为空是 body-empty，超长是 body-too-long", () => {
		const empty = parsePlaybook(`---\nname: "x"\n---\n   \n`);
		expect(empty.reason).toBe(PLAYBOOK_REASONS.BODY_EMPTY);
		expect(empty.message).toContain("正文");

		const tooLong = parsePlaybook(
			`---\nname: "x"\n---\n${"字".repeat(PLAYBOOK_BODY_MAX_CHARS + 1)}`,
		);
		expect(tooLong.reason).toBe(PLAYBOOK_REASONS.BODY_TOO_LONG);
		expect(tooLong.message).toContain(String(PLAYBOOK_BODY_MAX_CHARS));
	});

	it("未知占位符是 unknown-placeholder 并列出已声明 key", () => {
		const unknown = parsePlaybook(
			`---\nname: "x"\ninputs:\n  - key: "source"\n    label: "来源"\n---\n{{source}} 与 {{ghost}}`,
		);
		expect(unknown.ok).toBe(false);
		expect(unknown.reason).toBe(PLAYBOOK_REASONS.UNKNOWN_PLACEHOLDER);
		expect(unknown.message).toContain("{{ghost}}");
		expect(unknown.message).toContain("source");

		const malformed = parsePlaybook(
			`---\nname: "x"\ninputs:\n  - key: "source"\n    label: "来源"\n---\n{{bad key}}`,
		);
		expect(malformed.reason).toBe(PLAYBOOK_REASONS.UNKNOWN_PLACEHOLDER);
		expect(malformed.message).toContain("bad key");
	});

	it("quick: true 含必填输入时拒绝并列出 key", () => {
		const result = parsePlaybook(
			`---\nname: "x"\nquick: true\ninputs:\n  - key: "source"\n    label: "来源"\n---\n{{source}}`,
		);
		expect(result.ok).toBe(false);
		expect(result.reason).toBe(PLAYBOOK_REASONS.QUICK_WITH_REQUIRED_INPUTS);
		expect(result.message).toContain("source");
		expect(result.message).toContain("quick");
	});
});

describe("serializePlaybook —— 往返", () => {
	it("复杂字符串（引号、冒号、换行、中文）序列化后能原样解析回来", () => {
		const playbook = makePlaybook({
			name: '周报"汇总": 特别版',
			description: "第一行\n第二行，含: 冒号",
			quick: false,
			inputs: [
				{
					key: "source",
					label: '本周"记录"',
					placeholder: "粘贴\n内容",
					required: true,
					default: "默认: 值",
				},
				{ key: "note", label: "备注", placeholder: "", required: false, default: "" },
			],
			body: '请整理 {{source}}\n\n备注：{{note}}\n包含 "引号" 与 \\ 反斜杠',
		});
		const text = serializePlaybook(playbook);
		expect(text.startsWith("---\n")).toBe(true);
		expect(text.endsWith("\n")).toBe(true);
		expect(text).toContain('name: "周报\\"汇总\\": 特别版"');
		const parsed = parsePlaybook(text);
		expect(parsed.ok).toBe(true);
		const normalized = normalizePlaybook(playbook);
		expect(normalized.ok).toBe(true);
		expect(parsed.playbook).toEqual(normalized.playbook);
	});

	it("空 inputs 写成 inputs: []，往返仍为空数组", () => {
		const text = serializePlaybook(makePlaybook({ inputs: [], body: "只有步骤" }));
		expect(text).toContain("inputs: []");
		const parsed = parsePlaybook(text);
		expect(parsed.ok).toBe(true);
		expect(parsed.playbook.inputs).toEqual([]);
	});

	it("非法剧本序列化时抛错，error.reason 保留原因", () => {
		let caught;
		try {
			serializePlaybook(makePlaybook({ name: "   " }));
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(Error);
		expect(caught.reason).toBe(PLAYBOOK_REASONS.MISSING_NAME);
		expect(caught.message).toContain("name");
	});
});

describe("derivePlaybookId", () => {
	it("中文保留，空白与标点折叠为连字符", () => {
		expect(derivePlaybookId("周报汇总")).toBe("周报汇总");
		expect(derivePlaybookId("周报 汇总！")).toBe("周报-汇总");
		expect(derivePlaybookId("Weekly Report")).toBe("Weekly-Report");
		expect(derivePlaybookId("a  b--c")).toBe("a-b-c");
		expect(derivePlaybookId("  《合同》审阅  ")).toBe("合同-审阅");
	});

	it("全是标点时退回 playbook，且结果总满足 id 规则", () => {
		const fallback = derivePlaybookId("！！！ ...");
		expect(fallback).toBe("playbook");
		expect(isValidPlaybookId(fallback)).toBe(true);
	});

	it("超长名称按上限截断且不以连字符结尾", () => {
		const id = derivePlaybookId(`很长的名字${"甲".repeat(100)}`);
		expect(id.length).toBeLessThanOrEqual(PLAYBOOK_ID_MAX);
		expect(id.endsWith("-")).toBe(false);
		expect(PLAYBOOK_ID_RE.test(id)).toBe(true);
	});

	it("重名追加 -2、-3…（大小写不敏感）", () => {
		expect(derivePlaybookId("周报", [])).toBe("周报");
		expect(derivePlaybookId("周报", ["周报"])).toBe("周报-2");
		expect(derivePlaybookId("周报", ["周报", "周报-2"])).toBe("周报-3");
		expect(derivePlaybookId("Report", ["report"])).toBe("Report-2");
	});
});

describe("interpolatePlaybook", () => {
	it("替换多个占位符（允许 key 两侧空白），空值替换为空串", () => {
		const result = interpolatePlaybook("A={{a}} B={{ b }} C={{c}}", { a: "甲", b: "乙", c: "" });
		expect(result).toEqual({ ok: true, text: "A=甲 B=乙 C=" });
	});

	it("单趟替换：输入值里的 {{...}} 不会被再次替换", () => {
		const result = interpolatePlaybook("A={{a}} B={{b}}", { a: "{{b}}", b: "B" });
		expect(result).toEqual({ ok: true, text: "A={{b}} B=B" });
	});

	it("未知占位符 / 非法 key 返回 unknown-placeholder", () => {
		const missing = interpolatePlaybook("{{ghost}}", {});
		expect(missing.ok).toBe(false);
		expect(missing.reason).toBe(PLAYBOOK_REASONS.UNKNOWN_PLACEHOLDER);
		expect(missing.message).toContain("ghost");

		const malformed = interpolatePlaybook("{{bad key}}", {});
		expect(malformed.reason).toBe(PLAYBOOK_REASONS.UNKNOWN_PLACEHOLDER);
		expect(malformed.message).toContain("bad key");
	});

	it("非字符串值返回 invalid-values，正文不是字符串返回 invalid-body", () => {
		const wrongValue = interpolatePlaybook("{{a}}", { a: 1 });
		expect(wrongValue.ok).toBe(false);
		expect(wrongValue.reason).toBe(PLAYBOOK_REASONS.INVALID_VALUES);
		expect(wrongValue.message).toContain("a");

		const wrongBody = interpolatePlaybook(null, {});
		expect(wrongBody.reason).toBe(PLAYBOOK_REASONS.INVALID_BODY);
	});
});

describe("validatePlaybookInputs", () => {
	const playbook = {
		inputs: [
			{ key: "source", label: "本周记录", required: true, default: "" },
			{ key: "audience", label: "汇报对象", required: false, default: "直属领导" },
			{ key: "note", label: "备注", required: false, default: "" },
			{ key: "long", label: "长文本", required: false, default: "" },
		],
	};

	it("必填缺失（含纯空白）返回 missing-required 并带 label 与 key", () => {
		const result = validatePlaybookInputs(playbook, { source: "   " });
		expect(result.ok).toBe(false);
		expect(result.reason).toBe(PLAYBOOK_REASONS.MISSING_REQUIRED);
		expect(result.message).toContain("本周记录");
		expect(result.message).toContain("source");
	});

	it("必填项有默认值时用默认值回填", () => {
		const withDefault = {
			inputs: [{ key: "source", label: "本周记录", required: true, default: "默认内容" }],
		};
		const result = validatePlaybookInputs(withDefault, {});
		expect(result.ok).toBe(true);
		expect(result.values.source).toBe("默认内容");
	});

	it("可选输入空值保留为空串，默认值自动回填，值去首尾空白", () => {
		const result = validatePlaybookInputs(playbook, { source: "  本周工作  ", note: "  备注  " });
		expect(result.ok).toBe(true);
		expect(result.values).toEqual({
			source: "本周工作",
			audience: "直属领导",
			note: "备注",
			long: "",
		});
	});

	it("未声明的 key 被忽略，不影响校验结果", () => {
		const result = validatePlaybookInputs(playbook, {
			source: "本周工作",
			extra: "残留字段",
			__proto__: "x",
		});
		expect(result.ok).toBe(true);
		expect(Object.prototype.hasOwnProperty.call(result.values, "extra")).toBe(false);
		expect(Object.keys(result.values).sort()).toEqual(["audience", "long", "note", "source"]);
	});

	it("单值超长返回 too-long 并带 label", () => {
		const result = validatePlaybookInputs(playbook, {
			source: "本周工作",
			note: "字".repeat(PLAYBOOK_INPUT_VALUE_MAX + 1),
		});
		expect(result.ok).toBe(false);
		expect(result.reason).toBe(PLAYBOOK_REASONS.TOO_LONG);
		expect(result.message).toContain("备注");
		expect(result.message).toContain(String(PLAYBOOK_INPUT_VALUE_MAX));
	});

	it("非字符串值返回 invalid-values；values 缺失按空对象处理", () => {
		const wrong = validatePlaybookInputs(playbook, { source: 123 });
		expect(wrong.ok).toBe(false);
		expect(wrong.reason).toBe(PLAYBOOK_REASONS.INVALID_VALUES);
		expect(wrong.message).toContain("本周记录");

		const missing = validatePlaybookInputs(playbook, undefined);
		expect(missing.ok).toBe(false);
		expect(missing.reason).toBe(PLAYBOOK_REASONS.MISSING_REQUIRED);
	});

	it("缺少 inputs 定义时返回 invalid-inputs", () => {
		const result = validatePlaybookInputs({}, {});
		expect(result.ok).toBe(false);
		expect(result.reason).toBe(PLAYBOOK_REASONS.INVALID_INPUTS);
	});
});

describe("composePlaybookPrompt", () => {
	const playbook = normalizePlaybook(
		makePlaybook({
			name: "周报汇总",
			description: "整理本周工作",
			inputs: [
				input("source", { label: "本周记录" }),
				input("note", { label: "备注", required: false }),
			],
			body: "正文：{{source}}\n备注：{{note}}",
		}),
	).playbook;

	it("包含剧本名、描述、已填输入与插值后的步骤正文", () => {
		const result = composePlaybookPrompt(playbook, { source: "完成了 A 和 B", note: "无" });
		expect(result.ok).toBe(true);
		expect(result.prompt).toContain("# 剧本：周报汇总");
		expect(result.prompt).toContain("整理本周工作");
		expect(result.prompt).toContain("## 输入");
		expect(result.prompt).toContain("- 本周记录：完成了 A 和 B");
		expect(result.prompt).toContain("- 备注：无");
		expect(result.prompt).toContain("## 步骤");
		expect(result.prompt).toContain("正文：完成了 A 和 B\n备注：无");
		expect(result.prompt).not.toContain("{{source}}");
	});

	it("输入值里的 {{...}} 不会再被二次插值", () => {
		const result = composePlaybookPrompt(playbook, { source: "{{note}}", note: "真实备注" });
		expect(result.ok).toBe(true);
		expect(result.prompt).toContain("正文：{{note}}\n备注：真实备注");
		expect(result.prompt).toContain("- 本周记录：{{note}}");
	});

	it("空的可选输入不出现在已填输入清单里，正文占位符替换为空串", () => {
		const result = composePlaybookPrompt(playbook, { source: "本周工作" });
		expect(result.ok).toBe(true);
		expect(result.prompt).not.toContain("- 备注：");
		expect(result.prompt.endsWith("备注：")).toBe(true);
	});

	it("输入校验失败时原样返回，不生成提示词", () => {
		const result = composePlaybookPrompt(playbook, {});
		expect(result.ok).toBe(false);
		expect(result.reason).toBe(PLAYBOOK_REASONS.MISSING_REQUIRED);
		expect(result.prompt).toBeUndefined();
	});

	it("正文里有未声明占位符时返回 unknown-placeholder", () => {
		const broken = { name: "坏剧本", description: "", inputs: [], body: "{{ghost}}" };
		const result = composePlaybookPrompt(broken, {});
		expect(result.ok).toBe(false);
		expect(result.reason).toBe(PLAYBOOK_REASONS.UNKNOWN_PLACEHOLDER);
		expect(result.message).toContain("ghost");
	});
});
