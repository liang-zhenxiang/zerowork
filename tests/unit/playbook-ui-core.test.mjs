/**
 * 剧本页与入口的界面侧纯逻辑（`src/renderer/src/playbook-core.js`）单元测试（#720）。
 *
 * 守五件事：
 *   1. 草稿 ↔ 提交字段转换（深拷贝、新建不带 id、编辑带回 id）；
 *   2. 客户端校验与 daemon 同口径（必填 / key 规则 / 重复 key / 占位符 / quick 冲突）；
 *   3. 搜索过滤、输入项摘要、速令资格与更新时间文案；
 *   4. 运行输入校验（默认值回填、必填、超长、多余 key 忽略、非文本拒绝）；
 *   5. 自动化绑定显示文案（有 / 缺失）与失败兜底文案。
 */
import { describe, expect, it } from "vitest";
import {
	PLAYBOOK_INPUT_MAX,
	PLAYBOOK_NAME_MAX,
	addPlaybookInput,
	eligibleQuickPlaybooks,
	emptyPlaybookDraft,
	filterPlaybooks,
	formatMiddleEllipsis,
	initialPlaybookInputValues,
	movePlaybookInput,
	newPlaybookInput,
	playbookBindingLabel,
	playbookDraftFromPlaybook,
	playbookDraftFromSample,
	playbookInputSummary,
	playbookIsQuickEligible,
	playbookRunFailureText,
	playbookSlugFromName,
	playbookSubmissionFromDraft,
	playbookUpdatedLabel,
	removePlaybookInput,
	updatePlaybookInput,
	validatePlaybookDraft,
	validatePlaybookRunValues,
} from "../../src/renderer/src/playbook-core.js";

function validDraft(overrides = {}) {
	return {
		id: undefined,
		name: "周报汇总",
		description: "整理本周工作记录",
		quick: false,
		inputs: [
			{ key: "source", label: "本周记录", placeholder: "粘贴记录", required: true, default: "" },
			{ key: "audience", label: "汇报对象", placeholder: "", required: false, default: "直属领导" },
		],
		body: "请根据 {{source}} 整理周报，汇报给 {{audience}}。",
		...overrides,
	};
}

describe("草稿转换与输入项编辑", () => {
	it("空草稿结构完整，新建不带 id", () => {
		expect(emptyPlaybookDraft()).toEqual({
			id: undefined,
			name: "",
			description: "",
			quick: false,
			inputs: [],
			body: "",
		});
	});

	it("工作区剧本转草稿是深拷贝（改草稿不污染原剧本）", () => {
		const playbook = {
			id: "weekly-report",
			name: "周报汇总",
			description: "描述",
			quick: true,
			inputs: [{ key: "source", label: "本周记录", required: false, default: "默认" }],
			body: "正文 {{source}}",
			updatedAt: 123,
		};
		const draft = playbookDraftFromPlaybook(playbook);
		expect(draft.id).toBe("weekly-report");
		expect(draft.inputs[0]).toEqual({
			key: "source",
			label: "本周记录",
			placeholder: "",
			required: false,
			default: "默认",
		});
		draft.inputs[0].label = "改过了";
		expect(playbook.inputs[0].label).toBe("本周记录");
	});

	it("示例转草稿不带 id（由 daemon 按名称派生）", () => {
		const draft = playbookDraftFromSample({ id: "weekly-report", name: "周报汇总", body: "正文" });
		expect(draft.id).toBeUndefined();
		expect(draft.name).toBe("周报汇总");
	});

	it("输入项增删改移都是纯函数，越界时原样返回副本", () => {
		const inputs = [{ key: "a", label: "A", required: true, default: "", placeholder: "" }];
		const added = addPlaybookInput(inputs);
		expect(added).toHaveLength(2);
		expect(inputs).toHaveLength(1);
		expect(added[1]).toEqual(newPlaybookInput());

		const updated = updatePlaybookInput(added, 1, { key: "b", label: "B" });
		expect(updated[1]).toMatchObject({ key: "b", label: "B" });
		expect(updated[0].key).toBe("a");

		const moved = movePlaybookInput(updated, 1, -1);
		expect(moved.map((row) => row.key)).toEqual(["b", "a"]);
		expect(movePlaybookInput(updated, 0, -1).map((row) => row.key)).toEqual(["a", "b"]);
		expect(movePlaybookInput(updated, 9, 1)).toEqual(updated);

		expect(removePlaybookInput(updated, 0).map((row) => row.key)).toEqual(["b"]);
		expect(removePlaybookInput(updated, 9)).toEqual(updated);

		// 上限：到达 12 项不再增加
		let maxed = [];
		for (let i = 0; i < PLAYBOOK_INPUT_MAX + 2; i += 1) maxed = addPlaybookInput(maxed);
		expect(maxed).toHaveLength(PLAYBOOK_INPUT_MAX);
	});

	it("名称 slug 保留中文、折叠符号并兜底为 playbook", () => {
		expect(playbookSlugFromName("周报汇总")).toBe("周报汇总");
		expect(playbookSlugFromName("  Weekly Report!! ")).toBe("Weekly-Report");
		expect(playbookSlugFromName("!!!")).toBe("playbook");
		expect(playbookSlugFromName("")).toBe("playbook");
	});
});

describe("validatePlaybookDraft —— 客户端校验", () => {
	it("合法草稿通过并返回规范化提交字段；新建不带 id，编辑带回 id", () => {
		const created = playbookSubmissionFromDraft(validDraft());
		expect(created.ok).toBe(true);
		expect(created.payload).toEqual({
			name: "周报汇总",
			description: "整理本周工作记录",
			quick: false,
			inputs: [
				{ key: "source", label: "本周记录", placeholder: "粘贴记录", required: true, default: "" },
				{ key: "audience", label: "汇报对象", placeholder: "", required: false, default: "直属领导" },
			],
			body: "请根据 {{source}} 整理周报，汇报给 {{audience}}。",
		});
		expect("id" in created.payload).toBe(false);

		const edited = playbookSubmissionFromDraft(validDraft({ id: "weekly-report" }));
		expect(edited.ok).toBe(true);
		expect(edited.payload.id).toBe("weekly-report");
	});

	it("必填与长度上限：名称 / 描述 / 正文", () => {
		expect(validatePlaybookDraft(validDraft({ name: "  " })).errors.name).toContain("剧本名称");
		expect(validatePlaybookDraft(validDraft({ name: "名".repeat(PLAYBOOK_NAME_MAX + 1) })).errors.name).toContain(
			String(PLAYBOOK_NAME_MAX),
		);
		expect(validatePlaybookDraft(validDraft({ description: "描".repeat(201) })).errors.description).toContain("200");
		expect(validatePlaybookDraft(validDraft({ body: "   " })).errors.body).toContain("正文不能为空");
	});

	it("输入项 key：缺失 / 非法 / 重复 / 缺少 label 都指向具体项", () => {
		const missingKey = validatePlaybookDraft(
			validDraft({ inputs: [{ key: "", label: "名称" }], body: "正文" }),
		);
		expect(missingKey.ok).toBe(false);
		expect(missingKey.errors["inputs.0.key"]).toContain("缺少 key");

		const badKey = validatePlaybookDraft(
			validDraft({ inputs: [{ key: "1abc", label: "名称" }], body: "正文" }),
		);
		expect(badKey.errors["inputs.0.key"]).toContain("不合法");

		const duplicate = validatePlaybookDraft(
			validDraft({
				inputs: [
					{ key: "source", label: "一" },
					{ key: "source", label: "二" },
				],
				body: "正文 {{source}}",
			}),
		);
		expect(duplicate.errors["inputs.1.key"]).toContain("重复");

		const missingLabel = validatePlaybookDraft(
			validDraft({ inputs: [{ key: "source", label: " " }], body: "正文 {{source}}" }),
		);
		expect(missingLabel.errors["inputs.0.label"]).toContain("label");
	});

	it("正文占位符必须对应已声明输入项", () => {
		const unknown = validatePlaybookDraft(validDraft({ body: "请处理 {{missing}}" }));
		expect(unknown.ok).toBe(false);
		expect(unknown.errors.body).toContain("{{missing}}");
		expect(unknown.errors.body).toContain("没有对应的输入项");
	});

	it("quick 与必填输入冲突时拒绝并列出 key", () => {
		const result = validatePlaybookDraft(validDraft({ quick: true }));
		expect(result.ok).toBe(false);
		expect(result.errors.quick).toContain("source");
		expect(result.message).toContain("source");

		// 全部非必填时 quick 合法
		const optional = validatePlaybookDraft(
			validDraft({
				quick: true,
				inputs: [
					{ key: "source", label: "本周记录", required: false, default: "" },
					{ key: "audience", label: "汇报对象", required: false, default: "直属领导" },
				],
			}),
		);
		expect(optional.ok).toBe(true);
		expect(optional.value.quick).toBe(true);
	});
});

describe("搜索、摘要与速令资格", () => {
	const books = [
		{
			id: "weekly-report",
			name: "周报汇总",
			description: "整理本周工作记录",
			quick: false,
			inputs: [{ key: "source", label: "本周记录", required: true }],
			body: "整理周报",
		},
		{
			id: "quick-summary",
			name: "要点速记",
			description: "快速提炼三条要点",
			quick: true,
			inputs: [{ key: "notes", label: "备注", required: false }],
			body: "整理要点",
		},
		{
			id: "bad-quick",
			name: "坏速令",
			description: "声明了速令但仍必填",
			quick: true,
			inputs: [{ key: "source", label: "来源", required: true }],
			body: "正文",
		},
	];

	it("空查询返回原列表副本；按名称 / 描述 / 输入项 label 过滤（不区分大小写）", () => {
		expect(filterPlaybooks(books, "")).toEqual(books);
		expect(filterPlaybooks(books, "  ").length).toBe(3);
		expect(filterPlaybooks(books, "周报").map((book) => book.id)).toEqual(["weekly-report"]);
		expect(filterPlaybooks(books, "三条要点").map((book) => book.id)).toEqual(["quick-summary"]);
		expect(filterPlaybooks(books, "本周记录").map((book) => book.id)).toEqual(["weekly-report"]);
		expect(filterPlaybooks(books, "不存在的词")).toEqual([]);
	});

	it("输入项摘要：0 个与 N 个两种文案", () => {
		expect(playbookInputSummary(books[0])).toBe("1 个输入项");
		expect(playbookInputSummary({ inputs: [] })).toBe("无输入项");
		expect(playbookInputSummary({})).toBe("无输入项");
	});

	it("速令资格：quick 且无必填输入项", () => {
		expect(playbookIsQuickEligible(books[0])).toBe(false);
		expect(playbookIsQuickEligible(books[1])).toBe(true);
		expect(playbookIsQuickEligible(books[2])).toBe(false);
		expect(eligibleQuickPlaybooks(books).map((book) => book.id)).toEqual(["quick-summary"]);
		expect(eligibleQuickPlaybooks(null)).toEqual([]);
	});

	it("更新时间文案按间隔分档", () => {
		const now = Date.UTC(2026, 11, 21, 12, 0, 0);
		expect(playbookUpdatedLabel(now - 10_000, now)).toBe("刚刚更新");
		expect(playbookUpdatedLabel(now - 5 * 60_000, now)).toBe("5 分钟前更新");
		expect(playbookUpdatedLabel(now - 3 * 3600_000, now)).toBe("3 小时前更新");
		expect(playbookUpdatedLabel(now - 2 * 86400_000, now)).toBe("2 天前更新");
		expect(playbookUpdatedLabel(Date.UTC(2026, 0, 2), now)).toBe("2026-01-02 更新");
		expect(playbookUpdatedLabel(undefined, now)).toBe("");
	});

	it("长路径中间省略，长度不超过上限，短路径原样", () => {
		const long = "/Users/someone/Desktop/workspace/github/zerowork/project";
		const clipped = formatMiddleEllipsis(long, 24);
		expect(Array.from(clipped).length).toBeLessThanOrEqual(24);
		expect(clipped).toContain("…");
		expect(clipped.startsWith("/Users")).toBe(true);
		expect(clipped.endsWith("project")).toBe(true);
		expect(formatMiddleEllipsis("/tmp/ws", 24)).toBe("/tmp/ws");
		expect(formatMiddleEllipsis(undefined)).toBe("");
	});
});

describe("运行输入校验（运行表单 / 自动化绑定共用）", () => {
	const playbook = {
		id: "weekly-report",
		inputs: [
			{ key: "source", label: "本周记录", required: true, default: "" },
			{ key: "audience", label: "汇报对象", required: false, default: "直属领导" },
		],
	};

	it("默认值回填、去首尾空白、多余 key 忽略", () => {
		const checked = validatePlaybookRunValues(playbook, {
			source: "  本周完成 A  ",
			audience: "",
			extra: "不应进入结果",
		});
		expect(checked.ok).toBe(true);
		expect(checked.values).toEqual({ source: "本周完成 A", audience: "直属领导" });
	});

	it("缺少必填输入时报错并指向字段", () => {
		const checked = validatePlaybookRunValues(playbook, { source: "   " });
		expect(checked.ok).toBe(false);
		expect(checked.errors.source).toContain("必填输入");
		expect(checked.message).toContain("本周记录");
	});

	it("非文本值拒绝；超长拒绝；无输入项剧本返回空对象", () => {
		const wrongType = validatePlaybookRunValues(playbook, { source: 123 });
		expect(wrongType.ok).toBe(false);
		expect(wrongType.errors.source).toContain("文本");

		const tooLong = validatePlaybookRunValues(playbook, { source: "字".repeat(4001) });
		expect(tooLong.ok).toBe(false);
		expect(tooLong.errors.source).toContain("4000");

		expect(validatePlaybookRunValues({ inputs: [] }, {})).toEqual({ ok: true, values: {}, errors: {} });
	});

	it("初始值从 default 回填", () => {
		expect(initialPlaybookInputValues(playbook)).toEqual({ source: "", audience: "直属领导" });
	});
});

describe("绑定文案与失败兜底", () => {
	it("绑定文案：找到显示名称，找不到标记已不存在，加载中退回 id", () => {
		const list = [{ id: "weekly-report", name: "周报汇总" }];
		expect(playbookBindingLabel(list, { id: "weekly-report" })).toBe("剧本：周报汇总");
		expect(playbookBindingLabel(list, { id: "gone" })).toBe("剧本 gone（已不存在）");
		expect(playbookBindingLabel(undefined, { id: "weekly-report" })).toBe("剧本 weekly-report");
		expect(playbookBindingLabel(list, undefined)).toBeUndefined();
	});

	it("失败文案优先用 daemon message；缺失时按 reason 兜底", () => {
		expect(playbookRunFailureText({ ok: false, reason: "no-model", message: "自定义说明" })).toBe("自定义说明");
		expect(playbookRunFailureText({ ok: false, reason: "no-workspace" })).toContain("工作空间");
		expect(playbookRunFailureText({ ok: false, reason: "no-model" })).toContain("模型");
		expect(playbookRunFailureText({ ok: false, reason: "not-found" })).toContain("剧本");
		expect(playbookRunFailureText(undefined)).toContain("失败");
	});
});
