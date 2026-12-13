/**
 * src/renderer/src/doc-compare-core.js 的单元测试。
 *
 * 为什么值得单独测：这一屏最容易错的三个判断（跳到了哪一行、统计是否与引擎
 * 同口径、折叠会不会把变更行也藏起来）在界面上都只表现为「看起来差不多」。
 * 纯函数层把它们钉死，e2e 只验「双栏真的画出来了、导航真的在跳」。
 */
import { describe, expect, it } from "vitest";
import {
	MIN_HIDDEN,
	buildExplainPrompt,
	changeRows,
	collapseEqualRuns,
	compareFailureText,
	filterFiles,
	highlightSegments,
	hunkIndex,
	nextChangeIndex,
	sourceKey,
	sourceLabel,
	statsText,
} from "../../src/renderer/src/doc-compare-core.js";

/** 造一行引擎结果。 */
function row(kind, leftNo = 1, rightNo = 1) {
	return {
		kind,
		leftNo,
		rightNo,
		left: kind === "insert" ? [] : [{ text: "左", kind: kind === "equal" ? "same" : "del" }],
		right: kind === "delete" ? [] : [{ text: "右", kind: kind === "equal" ? "same" : "ins" }],
	};
}

describe("sourceLabel", () => {
	it("文件来源优先用 name，没有时退回 path", () => {
		expect(sourceLabel({ kind: "file", path: "docs/a.md", name: "a.md" })).toBe("a.md");
		expect(sourceLabel({ kind: "file", path: "docs/a.md" })).toBe("docs/a.md");
	});

	it("版本来源没有 name 时给「版本快照」，不出现 undefined", () => {
		expect(sourceLabel({ kind: "version", key: "abc", versionId: "v1", name: "周报.md" })).toBe("周报.md");
		expect(sourceLabel({ kind: "version", key: "abc", versionId: "v1" })).toBe("版本快照");
	});

	it("空来源给兜底文案（可自定义）", () => {
		expect(sourceLabel(undefined)).toBe("未选择");
		expect(sourceLabel(null)).toBe("未选择");
		expect(sourceLabel({ kind: "unknown" })).toBe("未选择");
		expect(sourceLabel(undefined, "请选择")).toBe("请选择");
	});
});

describe("sourceKey", () => {
	it("同一份文件的不同版本是两条不同的来源", () => {
		const first = sourceKey({ kind: "version", key: "abc", versionId: "v1" });
		const second = sourceKey({ kind: "version", key: "abc", versionId: "v2" });
		expect(first).not.toBe(second);
	});

	it("空来源的空键稳定", () => {
		expect(sourceKey(undefined)).toBe("");
		expect(sourceKey({ kind: "file", path: "a.md" })).toBe("file:a.md");
	});
});

describe("filterFiles", () => {
	const files = [
		{ path: "docs/周报.md", name: "周报.md" },
		{ path: "notes/TODO.txt", name: "TODO.txt" },
	];

	it("关键词为空时原样返回（新数组）", () => {
		expect(filterFiles(files, "")).toEqual(files);
		expect(filterFiles(files, "   ")).toEqual(files);
		expect(filterFiles(files, "")).not.toBe(files);
	});

	it("大小写不敏感，名字与路径都参与", () => {
		expect(filterFiles(files, "todo").map((file) => file.name)).toEqual(["TODO.txt"]);
		expect(filterFiles(files, "docs/").map((file) => file.name)).toEqual(["周报.md"]);
	});

	it("非数组输入返回空数组", () => {
		expect(filterFiles(undefined, "x")).toEqual([]);
		expect(filterFiles(null, "")).toEqual([]);
	});
});

describe("changeRows / nextChangeIndex", () => {
	const rows = [row("equal"), row("change"), row("equal"), row("insert"), row("equal"), row("delete")];

	it("只认 insert / delete / change", () => {
		expect(changeRows(rows)).toEqual([1, 3, 5]);
		expect(changeRows([])).toEqual([]);
		expect(changeRows(undefined)).toEqual([]);
	});

	it("没有变更行时返回 -1", () => {
		expect(nextChangeIndex([row("equal")], -1, 1)).toBe(-1);
	});

	it("初值 -1：向后取第一条，向前取最后一条", () => {
		expect(nextChangeIndex(rows, -1, 1)).toBe(1);
		expect(nextChangeIndex(rows, -1, -1)).toBe(5);
	});

	it("相邻跳转与两端循环", () => {
		expect(nextChangeIndex(rows, 1, 1)).toBe(3);
		expect(nextChangeIndex(rows, 3, 1)).toBe(5);
		expect(nextChangeIndex(rows, 5, 1)).toBe(1);
		expect(nextChangeIndex(rows, 1, -1)).toBe(5);
	});

	it("当前行不在变更行上：向后找第一条更大的，向前找最近一条更小的", () => {
		expect(nextChangeIndex(rows, 2, 1)).toBe(3);
		expect(nextChangeIndex(rows, 2, -1)).toBe(1);
		expect(nextChangeIndex(rows, 4, -1)).toBe(3);
		expect(nextChangeIndex(rows, 4, 1)).toBe(5);
	});
});

describe("statsText", () => {
	it("与引擎的 stats 三字段同口径，减号是 U+2212", () => {
		expect(statsText({ added: 2, removed: 1, changed: 3 })).toBe("+2 −1 ~3");
		expect(statsText({ added: 2, removed: 1, changed: 3 })).toContain("−");
	});

	it("缺字段或非法值按 0", () => {
		expect(statsText({})).toBe("+0 −0 ~0");
		expect(statsText(undefined)).toBe("+0 −0 ~0");
		expect(statsText({ added: -1, removed: 1.5, changed: "3" })).toBe("+0 −0 ~0");
	});
});

describe("collapseEqualRuns", () => {
	const equalRun = (count) => Array.from({ length: count }, () => row("equal"));

	it("短相同段原样展开（不足 MIN_HIDDEN 行不值得折叠）", () => {
		const rows = [row("change"), ...equalRun(MIN_HIDDEN - 1), row("insert")];
		const items = collapseEqualRuns(rows, { keep: 3 });
		expect(items.every((item) => item.type === "rows")).toBe(true);
		expect(items.flatMap((item) => item.rows)).toHaveLength(rows.length);
	});

	it("长相同段折叠，保留前 keep 行并如实报告隐藏行数", () => {
		const rows = [row("change"), ...equalRun(10), row("insert")];
		const items = collapseEqualRuns(rows, { keep: 3 });
		const collapsed = items.filter((item) => item.type === "collapsed");
		expect(collapsed).toHaveLength(1);
		expect(collapsed[0].hidden).toBe(7);
		expect(collapsed[0].rows).toHaveLength(7);
		const rendered = items.filter((item) => item.type === "rows").flatMap((item) => item.rows).map((entry) => entry.index);
		// 折叠段里的 index 仍然指回原数组：界面展开时按它还原。
		expect(rendered).toEqual([0, 1, 2, 3, 11]);
	});

	it("变更行永远不会被打进折叠段（导航目标始终在 DOM 里）", () => {
		const rows = [row("change"), ...equalRun(10), row("delete"), ...equalRun(10), row("insert")];
		const items = collapseEqualRuns(rows, { keep: 3 });
		const collapsedIndices = items
			.filter((item) => item.type === "collapsed")
			.flatMap((item) => item.rows.map((entry) => entry.index));
		for (const index of changeRows(rows)) {
			expect(collapsedIndices).not.toContain(index);
		}
	});

	it("keep=0 时整段藏起来", () => {
		const rows = [...equalRun(MIN_HIDDEN), row("change")];
		const items = collapseEqualRuns(rows, { keep: 0 });
		expect(items[0]).toMatchObject({ type: "collapsed", hidden: MIN_HIDDEN });
		expect(items[1].rows.map((entry) => entry.index)).toEqual([MIN_HIDDEN]);
	});

	it("非数组输入返回空列表；keep 缺省为 3", () => {
		expect(collapseEqualRuns(undefined)).toEqual([]);
		const rows = [...equalRun(8), row("change")];
		expect(collapseEqualRuns(rows)[0]).toMatchObject({ type: "rows" });
		expect(collapseEqualRuns(rows)[1]).toMatchObject({ type: "collapsed", hidden: 5 });
	});
});

describe("compareFailureText", () => {
	it("闭集里的 reason 都有中文文案", () => {
		const reasons = [
			"invalid-source",
			"outside-workspace",
			"symlink",
			"missing",
			"unsupported",
			"too-large",
			"encrypted",
			"corrupt",
			"extract-failed",
			"version-missing",
		];
		for (const reason of reasons) {
			const text = compareFailureText(reason, "");
			expect(text, reason).toMatch(/[一-龥]/u);
			expect(text, reason).not.toContain(reason);
		}
	});

	it("附带可诊断的 message（去首尾空白）", () => {
		expect(compareFailureText("missing", "  /work/a.md  ")).toContain("/work/a.md");
		expect(compareFailureText("missing", "")).not.toContain("（）");
	});

	it("未知 reason 回落兜底文案，不漏英文枚举名", () => {
		const text = compareFailureText("something-new", "细节");
		expect(text).toContain("对照失败");
		expect(text).toContain("细节");
		expect(text).not.toContain("something-new");
	});
});

describe("hunkIndex", () => {
	it("h0 → 0、h12 → 12", () => {
		expect(hunkIndex("h0")).toBe(0);
		expect(hunkIndex("h12")).toBe(12);
	});

	it("非法 hunkId 返回 -1", () => {
		expect(hunkIndex("h")).toBe(-1);
		expect(hunkIndex("h-1")).toBe(-1);
		expect(hunkIndex("x0")).toBe(-1);
		expect(hunkIndex(undefined)).toBe(-1);
		expect(hunkIndex(3)).toBe(-1);
	});
});

describe("buildExplainPrompt", () => {
	it("带对照 id 与两个工具名，并要求逐字引用", () => {
		const prompt = buildExplainPrompt("cmp-abc123-def456");
		expect(prompt).toContain("cmp-abc123-def456");
		expect(prompt).toContain("doc_compare_read");
		expect(prompt).toContain("doc_compare_explain");
		expect(prompt).toContain("连续片段");
	});
});

describe("highlightSegments", () => {
	it("命中引文时切出高亮段，未命中全部 false", () => {
		const segments = [
			{ text: "Q4 营收 ", kind: "del" },
			{ text: "1280 万。", kind: "del" },
		];
		const parts = highlightSegments(segments, "营收 1280");
		expect(parts.map((part) => [part.text, part.highlighted])).toEqual([
			["Q4 ", false],
			["营收 ", true],
			["1280", true],
			[" 万。", false],
		]);
		expect(highlightSegments(segments, "不存在的内容").every((part) => part.highlighted === false)).toBe(true);
	});

	it("全角字母 / 空白差异按规范化口径也能命中", () => {
		const segments = [{ text: "营收１２８０万元", kind: "ins" }];
		const parts = highlightSegments(segments, "营收1280万");
		const marked = parts.filter((part) => part.highlighted).map((part) => part.text).join("");
		// 高亮落在**原文**上：全角数字原样保留，只是被同一段引文覆盖。
		expect(marked).toBe("营收１２８０万");
	});

	it("空引文 / 非数组输入原样返回（不抛错）", () => {
		expect(highlightSegments(undefined, "x")).toEqual([]);
		expect(highlightSegments([{ text: "abc", kind: "same" }], "")).toEqual([{ text: "abc", kind: "same", highlighted: false }]);
	});
});
