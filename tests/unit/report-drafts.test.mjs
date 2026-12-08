/**
 * 成稿草稿存储（#615）的单测：结构校验、往返、更新、坏记录与上限。
 *
 * 与 doc-edits 的存储测试同一姿态：一条坏记录只影响它自己，不能让整个工作台空白。
 */
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	REPORT_MAX_ENTRIES,
	REPORT_MAX_VERSIONS,
	ReportDraftError,
	buildReportDraft,
	deleteReportDraft,
	listReportDrafts,
	markReportDraftComposed,
	normalizeReportDraft,
	readReportDraft,
	reviseReportDraft,
	saveReportDraft,
	updateReportDraft,
} from "../../src/main/daemon/report-drafts.js";

let roots = [];

function tempDir() {
	const dir = mkdtempSync(join(tmpdir(), "zerowork-report-drafts-"));
	roots.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of roots) rmSync(dir, { recursive: true, force: true });
	roots = [];
});

function source(id = "s1", name = "资料.docx") {
	return {
		id,
		path: `/ws/${name}`,
		name,
		ext: ".docx",
		bytes: 100,
		chars: 200,
		truncated: false,
		sha256: "a".repeat(64),
		excerpt: "摘要",
	};
}

function draftInput(overrides = {}) {
	return {
		goal: "整理 Q4 复盘",
		template: "analysis",
		sources: [source("s1"), source("s2", "数据.xlsx")],
		sections: [
			{
				heading: "结论",
				points: [{ text: "营收环比增长 12%", sourceIds: ["s1", "s2"] }],
			},
		],
		sessionId: "sess-report",
		at: 1_700_000_000_000,
		...overrides,
	};
}

function capture(fn) {
	try {
		fn();
		return null;
	} catch (error) {
		return error;
	}
}

describe("buildReportDraft：结构与校验", () => {
	it("合法草稿：id 前缀、来源与章节归一化", () => {
		const draft = buildReportDraft(draftInput());
		expect(draft.id).toMatch(/^report-[a-z0-9]+-[a-f0-9]{6}$/u);
		expect(draft.status).toBe("draft");
		expect(draft.sections[0].points[0].sourceIds).toEqual(["s1", "s2"]);
		expect(draft.sources[0]).not.toHaveProperty("text");
	});

	it("目标 / 模板 / 来源 / 章节 / 要点 / 引用逐项拒绝，并指出位置", () => {
		expect(capture(() => buildReportDraft(draftInput({ goal: "" }))).code).toBe("bad-request");
		expect(capture(() => buildReportDraft(draftInput({ template: "novel" }))).message).toContain("模板");
		expect(capture(() => buildReportDraft(draftInput({ sources: [] }))).message).toContain("来源");
		expect(capture(() => buildReportDraft(draftInput({ sections: [] }))).message).toContain("章节");
		expect(
			capture(() =>
				buildReportDraft(
					draftInput({ sections: [{ heading: "结论", points: [{ text: "x", sourceIds: [] }] }] }),
				),
			).message,
		).toContain("第 1 节第 1 点");
		expect(
			capture(() =>
				buildReportDraft(
					draftInput({
						sections: [{ heading: "结论", points: [{ text: "x", sourceIds: ["s9"] }] }],
					}),
				),
			).message,
		).toContain("不存在的来源");
		expect(
			capture(() =>
				buildReportDraft(
					draftInput({ sections: [{ heading: "", points: [{ text: "x", sourceIds: ["s1"] }] }] }),
				),
			).message,
		).toContain("第 1 节的标题");
	});

	it("来源 id 重复被拒绝", () => {
		expect(capture(() => buildReportDraft(draftInput({ sources: [source("s1"), source("s1")] }))).code).toBe(
			"bad-request",
		);
	});
});

describe("存取：往返、列表、更新、删除", () => {
	it("保存后可按 id 读回，列表按创建时间倒序", () => {
		const dir = tempDir();
		const first = buildReportDraft(draftInput({ at: 1_700_000_000_000 }));
		const second = buildReportDraft(draftInput({ goal: "第二份", at: 1_700_000_100_000 }));
		saveReportDraft(first, { dir });
		saveReportDraft(second, { dir });
		expect(readReportDraft(first.id, { dir })).toEqual(first);
		const list = listReportDrafts({ dir });
		expect(list.entries.map((entry) => entry.id)).toEqual([second.id, first.id]);
		expect(list.entries[0]).toMatchObject({ goal: "第二份", sourceCount: 2, sectionCount: 1, status: "draft" });
	});

	it("更新章节后已生成状态回到 draft，并清掉 composedPath", () => {
		const dir = tempDir();
		const draft = buildReportDraft(draftInput());
		saveReportDraft(draft, { dir });
		markReportDraftComposed(draft.id, "/ws/成稿.docx", { dir });
		expect(readReportDraft(draft.id, { dir })).toMatchObject({
			status: "composed",
			composedPath: "/ws/成稿.docx",
		});
		const updated = updateReportDraft(
			draft.id,
			{ sections: [{ heading: "新结论", points: [{ text: "新要点", sourceIds: ["s1"] }] }] },
			{ dir },
		);
		expect(updated.status).toBe("draft");
		expect(updated.composedPath).toBeUndefined();
		expect(updated.sections[0].heading).toBe("新结论");
	});

	it("删除不存在返回 false；不存在的 id 读取返回 undefined", () => {
		const dir = tempDir();
		expect(deleteReportDraft("report-abc-123abc", { dir })).toEqual({ deleted: false });
		expect(readReportDraft("report-abc-123abc", { dir })).toBeUndefined();
		expect(capture(() => readReportDraft("../x", { dir })).code).toBe("bad-request");
	});

	it("坏 JSON 只跳过它自己，列表仍返回健康记录", () => {
		const dir = tempDir();
		const draft = buildReportDraft(draftInput());
		saveReportDraft(draft, { dir });
		writeFileSync(join(dir, "report-bad-000000.json"), "{not json", "utf8");
		const list = listReportDrafts({ dir });
		expect(list.entries).toHaveLength(1);
		expect(list.skipped).toBe(1);
	});

	it("超过上限时丢最旧的", { timeout: 30_000 }, () => {
		const dir = tempDir();
		for (let index = 0; index <= REPORT_MAX_ENTRIES; index += 1) {
			const draft = buildReportDraft(draftInput({ goal: `第 ${index} 份`, at: 1_700_000_000_000 + index }));
			saveReportDraft(draft, { dir });
		}
		const list = listReportDrafts({ dir });
		expect(list.entries).toHaveLength(REPORT_MAX_ENTRIES);
		expect(list.entries.some((entry) => entry.goal === "第 0 份")).toBe(false);
		expect(readdirSync(dir).filter((name) => name.endsWith(".json"))).toHaveLength(REPORT_MAX_ENTRIES);
	});
});

describe("normalizeReportDraft：手改坏的记录", () => {
	it("未知 template / 缺失章节 / 非法来源 id 视为损坏", () => {
		const draft = buildReportDraft(draftInput());
		expect(normalizeReportDraft({ ...draft, template: "novel" })).toBeUndefined();
		expect(normalizeReportDraft({ ...draft, sections: [] })).toBeUndefined();
		expect(normalizeReportDraft({ ...draft, id: "../x" })).toBeUndefined();
		expect(normalizeReportDraft(null)).toBeUndefined();
	});

	it("composed 但没有路径时按 draft 读回", () => {
		const draft = buildReportDraft(draftInput());
		const parsed = normalizeReportDraft({ ...draft, status: "composed" });
		expect(parsed.status).toBe("draft");
	});
});

describe("错误类型", () => {
	it("save 非法草稿抛 ReportDraftError", () => {
		const error = capture(() => saveReportDraft({ id: "bad" }, { dir: tempDir() }));
		expect(error).toBeInstanceOf(ReportDraftError);
	});
});

describe("版本：打磨", () => {
	it("每次打磨版本 +1，历史快照带指令，最多保留 5 个", () => {
		const dir = tempDir();
		const draft = buildReportDraft(draftInput());
		saveReportDraft(draft, { dir });
		let current = draft;
		for (let index = 1; index <= REPORT_MAX_VERSIONS + 2; index += 1) {
			current = reviseReportDraft(
				draft.id,
				{
					instruction: `第 ${index} 次打磨`,
					sections: [{ heading: `结论 ${index}`, points: [{ text: "新要点", sourceIds: ["s1"] }] }],
				},
				{ dir },
			);
			expect(current.version).toBe(index + 1);
			expect(current.status).toBe("draft");
		}
		expect(current.versions).toHaveLength(REPORT_MAX_VERSIONS);
		expect(current.versions.at(-1).instruction).toBe(`第 ${REPORT_MAX_VERSIONS + 1} 次打磨`);
		expect(current.versions[0].version).toBe(current.version - REPORT_MAX_VERSIONS);
		expect(readReportDraft(draft.id, { dir }).version).toBe(current.version);
	});

	it("旧版草稿不能打磨", () => {
		const dir = tempDir();
		const legacy = {
			id: "report-abc-123abc",
			goal: "复盘",
			template: "brief",
			sources: [source()],
			sections: [{ heading: "结论", points: [{ text: "x", sourceIds: ["s1"] }] }],
			status: "draft",
			sessionId: "",
			createdAt: 1,
		};
		writeFileSync(join(dir, "report-abc-123abc.json"), JSON.stringify(legacy));
		expect(capture(() => reviseReportDraft(legacy.id, { instruction: "改一下", sections: legacy.sections }, { dir })).code).toBe(
			"legacy-draft",
		);
	});
});
