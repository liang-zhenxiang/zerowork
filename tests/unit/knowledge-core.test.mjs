/** 资料问答工作台纯逻辑（#642）单测。 */
import { describe, expect, it } from "vitest";
import {
	answerArrived,
	buildQuestionPrompt,
	citationLabel,
	citationRange,
	indexSummary,
	previewText,
	questionReadiness,
	skippedText,
} from "../../src/renderer/src/knowledge-core.js";

describe("索引状态", () => {
	it("未建立 / 已建立 / 未知", () => {
		expect(indexSummary(undefined)).toMatchObject({ ready: false, needsRebuild: true });
		expect(indexSummary({ builtAt: 0, fileCount: 0, chunkCount: 0, skipped: [] })).toMatchObject({
			ready: false,
			title: "还没有建立索引",
		});
		const ready = indexSummary({ builtAt: 1_700_000_000_000, fileCount: 3, chunkCount: 12, skipped: [] });
		expect(ready.ready).toBe(true);
		expect(ready.title).toContain("3 个文件");
		expect(ready.title).toContain("12 个片段");
	});

	it("跳过文件最多列 5 条", () => {
		const skipped = Array.from({ length: 7 }, (_, index) => ({ path: `${index}.md`, reason: "超限" }));
		const text = skippedText({ skipped });
		expect(text).toContain("另有 2 项");
		expect(skippedText({ skipped: [] })).toBe("");
	});
});

describe("提问可用性", () => {
	it("未建索引 / 无片段 / 空问题 / 进行中逐项拒绝", () => {
		expect(questionReadiness({ status: undefined, question: "x" }).reason).toContain("先建立");
		expect(
			questionReadiness({ status: { builtAt: 1, chunkCount: 0 }, question: "x" }).reason,
		).toContain("还没有片段");
		expect(
			questionReadiness({ status: { builtAt: 1, chunkCount: 2 }, question: "  " }).reason,
		).toContain("先写下");
		expect(
			questionReadiness({ status: { builtAt: 1, chunkCount: 2 }, question: "x", asking: true }).reason,
		).toContain("正在");
		expect(questionReadiness({ status: { builtAt: 1, chunkCount: 2 }, question: "x" })).toEqual({
			ready: true,
			reason: "",
		});
	});

	it("提示词带问题与 search/answer 步骤", () => {
		const prompt = buildQuestionPrompt("Q4 营收多少？");
		expect(prompt).toContain("Q4 营收多少？");
		expect(prompt).toContain("knowledge_search");
		expect(prompt).toContain("knowledge_answer");
	});
});

describe("轮询与引用", () => {
	it("只认本次新增回答", () => {
		expect(answerArrived({ id: "a" }, { knownIds: ["a"] })).toBe(false);
		expect(answerArrived({ id: "b" }, { knownIds: ["a"] })).toBe(true);
		expect(answerArrived(null, { knownIds: [] })).toBe(false);
	});

	it("引用标签与位置", () => {
		expect(citationLabel({ name: "营收.md", snippet: "Q4 营收 1280 万" })).toBe("营收.md");
		expect(citationLabel({ name: "营收.md" })).toBe("营收.md");
		expect(citationLabel(null)).toBe("引用");
		expect(citationRange({ start: 0, end: 12 })).toBe("第 1–12 字符");
		expect(citationRange({})).toBe("");
	});

	it("预览截断", () => {
		expect(previewText("短")).toBe("短");
		expect(previewText("长".repeat(20), 10)).toBe(`${"长".repeat(10)}…`);
	});
});
