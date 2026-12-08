/**
 * 成稿工作台纯逻辑（#617）的单测：步骤可用性、资料选择、章节编辑、缺来源提醒、
 * 提示词与轮询匹配。
 */
import { describe, expect, it } from "vitest";
import {
	REPORT_COMPOSER_MAX_SOURCES,
	addPoint,
	addPointSource,
	buildOutlinePrompt,
	buildPolishPrompt,
	composeSuccessText,
	draftMatchesRequest,
	evidenceStats,
	polishReadiness,
	revisionArrived,
	versionChoices,
	draftSections,
	formatBytes,
	moveSection,
	outlineReadiness,
	relativeSourcePaths,
	removePoint,
	removePointSource,
	removeSection,
	sectionWarnings,
	selectableFiles,
	setPointText,
	setSectionHeading,
	toggleSource,
} from "../../src/renderer/src/report-composer-core.js";

function sections() {
	return [
		{ heading: "结论", points: [{ text: "营收增长", sourceIds: ["s1"] }] },
		{ heading: "问题", points: [{ text: "成本上升", sourceIds: ["s2", "s1"] }] },
	];
}

describe("文件清单与选择", () => {
	it("只保留支持的扩展名，按路径排序，带文件名与类型", () => {
		const files = ["b.md", "资料/a.docx", "c.exe", "d.pdf", "e"];
		expect(selectableFiles(files)).toEqual([
			{ path: "资料/a.docx", name: "a.docx", ext: ".docx" },
			{ path: "b.md", name: "b.md", ext: ".md" },
			{ path: "d.pdf", name: "d.pdf", ext: ".pdf" },
		]);
		expect(selectableFiles(undefined)).toEqual([]);
	});

	it("toggleSource：追加 / 移除 / 超过上限拒绝", () => {
		expect(toggleSource([], "a.md")).toEqual({ sources: ["a.md"] });
		expect(toggleSource(["a.md"], "a.md")).toEqual({ sources: [] });
		const full = Array.from({ length: REPORT_COMPOSER_MAX_SOURCES }, (_, index) => `${index}.md`);
		const blocked = toggleSource(full, "extra.md");
		expect(blocked.sources).toEqual(full);
		expect(blocked.error).toContain("最多");
	});

	it("formatBytes 三档", () => {
		expect(formatBytes(512)).toBe("512 B");
		expect(formatBytes(2048)).toBe("2.0 KB");
		expect(formatBytes(3 * 1024 * 1024)).toBe("3.0 MB");
		expect(formatBytes(-1)).toBe("");
	});

	it("草稿里的绝对来源路径转成工作区相对路径", () => {
		expect(relativeSourcePaths("/ws", [{ path: "/ws/a/甲.md" }, { path: "/ws/b.txt" }])).toEqual([
			"a/甲.md",
			"b.txt",
		]);
		expect(relativeSourcePaths("/ws", [{ path: "/outside/x.md" }])).toEqual(["/outside/x.md"]);
		expect(relativeSourcePaths("/ws/", [])).toEqual([]);
	});
});

describe("生成大纲可用性", () => {
	it("缺资料 / 缺目标 / 缺模板 / 生成中逐项给出原因", () => {
		expect(outlineReadiness({ sources: [], goal: "", template: "" }).reason).toContain("资料");
		expect(outlineReadiness({ sources: ["a.md"], goal: "", template: "brief" }).reason).toContain("目标");
		expect(outlineReadiness({ sources: ["a.md"], goal: "x", template: "" }).reason).toContain("模板");
		expect(
			outlineReadiness({ sources: ["a.md"], goal: "x", template: "brief", generating: true }).reason,
		).toContain("正在生成");
		expect(outlineReadiness({ sources: ["a.md"], goal: "x", template: "brief" })).toEqual({
			ready: true,
			reason: "",
		});
	});
});

describe("提示词与轮询匹配", () => {
	it("提示词包含目标、模板、按顺序编号的来源", () => {
		const prompt = buildOutlinePrompt({
			goal: "整理 Q4 复盘",
			template: "analysis",
			sourcePaths: ["a.docx", "b.xlsx"],
		});
		expect(prompt).toContain("目标：整理 Q4 复盘");
		expect(prompt).toContain("分析报告（analysis）");
		expect(prompt).toContain("s2：b.xlsx");
		expect(prompt).toContain("report_draft");
	});

	it("只认本次新增且 goal/template 一致的草稿", () => {
		const request = { goal: "周报", template: "weekly", knownIds: ["old"] };
		expect(draftMatchesRequest({ id: "old", goal: "周报", template: "weekly" }, request)).toBe(false);
		expect(draftMatchesRequest({ id: "new", goal: "别的", template: "weekly" }, request)).toBe(false);
		expect(draftMatchesRequest({ id: "new", goal: "周报", template: "weekly" }, request)).toBe(true);
		expect(draftMatchesRequest(null, request)).toBe(false);
	});
});

describe("章节编辑是纯函数", () => {
	it("上下移动 / 删除 / 改标题 / 改要点", () => {
		const original = sections();
		const moved = moveSection(original, 1, -1);
		expect(moved.map((section) => section.heading)).toEqual(["问题", "结论"]);
		expect(original.map((section) => section.heading)).toEqual(["结论", "问题"]);
		expect(moveSection(original, 0, -1).map((section) => section.heading)).toEqual(["结论", "问题"]);
		expect(removeSection(original, 0).map((section) => section.heading)).toEqual(["问题"]);
		expect(setSectionHeading(original, 0, "新标题")[0].heading).toBe("新标题");
		expect(setPointText(original, 0, 0, "新要点")[0].points[0].text).toBe("新要点");
	});

	it("增删要点与来源：最后一条来源不能移除", () => {
		const original = sections();
		const added = addPoint(original, 0, "s2");
		expect(added[0].points).toHaveLength(2);
		expect(added[0].points[1]).toEqual({ text: "", sourceIds: ["s2"], evidence: [] });
		expect(removePoint(added, 0, 1)[0].points).toHaveLength(1);
		const withSource = addPointSource(original, 0, 0, "s2");
		expect(withSource[0].points[0].sourceIds).toEqual(["s1", "s2"]);
		const removed = removePointSource(withSource, 0, 0, "s1");
		expect(removed[0].points[0].sourceIds).toEqual(["s2"]);
		const last = removePointSource(original, 0, 0, "s1");
		expect(last[0].points[0].sourceIds).toEqual(["s1"]);
	});

	it("草稿 → 可编辑结构是深拷贝", () => {
		const draft = { sections: sections() };
		const copy = draftSections(draft);
		copy[0].points[0].sourceIds.push("s9");
		expect(draft.sections[0].points[0].sourceIds).toEqual(["s1"]);
	});
});

describe("生成前提醒与成功文案", () => {
	it("缺标题 / 空节 / 空要点 / 无来源都汇总出来", () => {
		const warnings = sectionWarnings([
			{ heading: "", points: [{ text: "", sourceIds: [] }] },
			{ heading: "空节", points: [] },
		]);
		expect(warnings).toEqual([
			"第 1 节标题为空",
			"第 1 节第 1 点文字为空",
			"第 1 节第 1 点没有来源",
			"第 2 节没有要点",
		]);
		expect(sectionWarnings(sections())).toEqual([]);
	});

	it("成功文案带文件名与节数", () => {
		expect(composeSuccessText({ path: "/ws/复盘.docx", sectionCount: 3 })).toBe("已生成「复盘.docx」（3 节）");
		expect(composeSuccessText({})).toBe("已生成「文档」");
	});
});

describe("证据、打磨与版本", () => {
	it("证据统计：总条数与缺证据位置", () => {
		const stats = evidenceStats([
			{ heading: "A", points: [{ text: "x", evidence: [{ sourceId: "s1", quote: "q" }] }] },
			{ heading: "B", points: [{ text: "y", evidence: [] }, { text: "z" }] },
		]);
		expect(stats.total).toBe(1);
		expect(stats.missing).toEqual([
			{ sectionIndex: 1, pointIndex: 0 },
			{ sectionIndex: 1, pointIndex: 1 },
		]);
	});

	it("打磨可用性：旧草稿 / 空指令 / 打磨中逐项拒绝", () => {
		const v2 = { schemaVersion: 2 };
		expect(polishReadiness({ draft: void 0, instruction: "x" }).reason).toContain("先生成");
		expect(polishReadiness({ draft: { schemaVersion: 1 }, instruction: "x" }).reason).toContain("旧版");
		expect(polishReadiness({ draft: v2, instruction: "  " }).reason).toContain("写下");
		expect(polishReadiness({ draft: v2, instruction: "x", polishing: true }).reason).toContain("正在");
		expect(polishReadiness({ draft: v2, instruction: "x" })).toEqual({ ready: true, reason: "" });
	});

	it("打磨提示词带 id、版本、指令与当前大纲", () => {
		const draft = {
			id: "report-abc-123abc",
			version: 2,
			goal: "复盘",
			template: "brief",
			sections: [{ heading: "结论", points: [{ text: "x", sourceIds: ["s1"], evidence: [{ sourceId: "s1", quote: "q" }] }] }],
		};
		const prompt = buildPolishPrompt({ draft, instruction: "压缩结论" });
		expect(prompt).toContain("report-abc-123abc");
		expect(prompt).toContain("当前版本：2");
		expect(prompt).toContain("打磨指令：压缩结论");
		expect(prompt).toContain('"heading":"结论"');
	});

	it("轮询只认同一草稿的更高版本", () => {
		expect(revisionArrived({ id: "a", version: 3 }, { id: "a", baseVersion: 2 })).toBe(true);
		expect(revisionArrived({ id: "a", version: 2 }, { id: "a", baseVersion: 2 })).toBe(false);
		expect(revisionArrived({ id: "b", version: 9 }, { id: "a", baseVersion: 2 })).toBe(false);
	});

	it("版本选择器：当前 + 历史（最新在前），带各自 sections", () => {
		const draft = {
			version: 3,
			goal: "当前",
			template: "brief",
			sections: [{ heading: "当前", points: [] }],
			versions: [
				{ version: 1, goal: "一", template: "brief", sections: [{ heading: "一", points: [] }], instruction: "初始生成" },
				{ version: 2, goal: "二", template: "brief", sections: [{ heading: "二", points: [] }], instruction: "压缩" },
			],
		};
		const choices = versionChoices(draft);
		expect(choices.map((item) => item.version)).toEqual([3, 2, 1]);
		expect(choices[0].current).toBe(true);
		expect(choices[1].label).toContain("压缩");
		expect(choices[2].sections[0].heading).toBe("一");
	});
});
