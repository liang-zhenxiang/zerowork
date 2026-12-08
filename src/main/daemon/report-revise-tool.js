/**
 * `report_revise`（#629）：按用户的一句指令打磨已确认的成稿大纲。
 *
 * 与 `report_draft` 的差别：
 * - 来源固定：不允许换资料（否则证据与来源会对不上），只允许改目标/模板/章节；
 * - 重新读资料并比对 sha256：资料变了就拒绝，避免用过期的原文核验引文；
 * - 旧草稿（无证据）直接拒绝，要求重新生成 v2 草稿；
 * - 每次打磨产生一个新版本，历史最多 5 个。
 */
import { Type } from "typebox";
import { buildReportDraft, readReportDraft, reviseReportDraft } from "./report-drafts.js";
import { formatEvidenceErrors, verifyEvidence } from "./report-evidence.js";
import { collectReportSources } from "./report-sources.js";

const REPORT_REVISE_TOOL_NAME = "report_revise";

function requireText(value, name) {
	if (typeof value !== "string" || value.trim() === "") {
		throw new Error(`report_revise 缺少必填参数 ${name}（必须是非空字符串）`);
	}
	if (value.includes("\0")) throw new Error(`report_revise 的参数 ${name} 含 NUL 字符`);
	return value;
}

function normalizeParams(params) {
	if (typeof params !== "object" || params === null) {
		throw new Error("report_revise 的参数必须是对象（id / instruction / sections）");
	}
	const id = requireText(params.id, "id");
	const instruction = requireText(params.instruction, "instruction");
	if (!Array.isArray(params.sections) || params.sections.length === 0) {
		throw new Error("report_revise 的 sections 必须是非空数组");
	}
	return {
		id,
		instruction,
		sections: params.sections,
		...(params.goal === void 0 ? {} : { goal: params.goal }),
		...(params.template === void 0 ? {} : { template: params.template }),
	};
}

function createReportReviseTool(options) {
	const { cwd } = options;
	const collectSources = options.collectSources ?? collectReportSources;
	const revise = options.reviseDraft ?? reviseReportDraft;
	return (pi) => {
		pi.registerTool({
			name: REPORT_REVISE_TOOL_NAME,
			label: "打磨成稿大纲",
			description:
				"按用户指令修改已有的成稿大纲并保存为新版本（最多保留 5 个历史版本）。来源不能换；每个要点仍必须带原文证据。适用于「把结论压缩成两条」「语气更正式」这类结构调整。",
			promptSnippet:
				"report_revise: 按指令打磨成稿大纲（id/instruction/sections，保留来源与证据，生成新版本）",
			promptGuidelines: [
				"只改用户要求的部分；未要求改动的章节、要点与证据原样保留。",
				"每个要点必须继续带原文引文（逐字来自资料），不要为了改语气而编造引文。",
				"不要修改来源集合；用户要换资料时，应重新生成一份草稿。",
				"成功后告诉用户「已保存为第 N 版」，不要声称文档已经重新生成。",
			],
			parameters: Type.Object({
				id: Type.String({ description: "成稿草稿 id。" }),
				instruction: Type.String({ description: "用户这次打磨的指令，例如「把结论压缩成两条」。" }),
				goal: Type.Optional(Type.String({ description: "新的目标（不传则沿用）。" })),
				template: Type.Optional(
					Type.Union([Type.Literal("brief"), Type.Literal("weekly"), Type.Literal("analysis")], {
						description: "新模板（不传则沿用）。",
					}),
				),
				sections: Type.Array(
					Type.Object({
						heading: Type.String({ description: "章节标题。" }),
						points: Type.Array(
							Type.Object({
								text: Type.String({ description: "要点正文。" }),
								sourceIds: Type.Array(Type.String(), { minItems: 1 }),
								evidence: Type.Array(
									Type.Object({
										sourceId: Type.String({ description: "引文所在来源 id。" }),
										quote: Type.String({ description: "逐字原文（8–300 字）。" }),
									}),
									{ minItems: 1, maxItems: 3 },
								),
							}),
							{ minItems: 1 },
						),
					}),
					{ minItems: 1, maxItems: 12 },
				),
			}),
			async execute(_toolCallId, params) {
				const input = normalizeParams(params);
				const draft = readReportDraft(input.id, { dir: options.reportsDir });
				if (draft === undefined) {
					throw new Error(`report_revise：找不到草稿（或记录已损坏）：${input.id}；没有修改任何内容。`);
				}
				if (draft.schemaVersion !== 2) {
					throw new Error(
						"report_revise：这是旧版草稿（没有原文证据），无法打磨。请重新生成一份大纲后再试。",
					);
				}
				let collected;
				try {
					collected = await collectSources({ cwd, paths: draft.sources.map((source) => source.path) });
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					throw new Error(`report_revise：重新读取资料失败（${message}）；没有修改草稿。`);
				}
				for (let index = 0; index < draft.sources.length; index += 1) {
					const before = draft.sources[index];
					const now = collected.sources[index];
					if (now === undefined || now.sha256 !== before.sha256) {
						throw new Error(
							`report_revise：资料「${before.name}」在草稿生成后发生了变化；为避免证据与原文错位，本次打磨已取消。请重新生成大纲。`,
						);
					}
				}
				let candidate;
				try {
					candidate = buildReportDraft({
						goal: input.goal ?? draft.goal,
						template: input.template ?? draft.template,
						sources: draft.sources,
						sections: input.sections,
						sessionId: draft.sessionId,
						at: Date.now(),
					});
					const missing = [];
					candidate.sections.forEach((section, sectionIndex) => {
						section.points.forEach((point, pointIndex) => {
							if (point.evidence.length === 0) {
								missing.push(`第 ${sectionIndex + 1} 节第 ${pointIndex + 1} 点缺少原文证据`);
							}
						});
					});
					if (missing.length > 0) throw new Error(missing.join("；"));
					const verified = verifyEvidence(candidate.sections, collected.texts);
					if (verified.ok !== true) throw new Error(formatEvidenceErrors(verified));
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					throw new Error(`report_revise：新大纲未通过校验（${message}）；没有修改草稿。`);
				}
				const revised = revise(
					draft.id,
					{
						instruction: input.instruction,
						goal: candidate.goal,
						template: candidate.template,
						sections: candidate.sections,
					},
					{ dir: options.reportsDir },
				);
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify({
								type: "report_revise_result",
								id: revised.id,
								version: revised.version,
								versionCount: revised.versions.length + 1,
								sectionCount: revised.sections.length,
								message: `已保存为第 ${revised.version} 版；请告知用户到成稿工作台查看。`,
							}),
						},
					],
					details: { id: revised.id, version: revised.version },
				};
			},
		});
	};
}

export { REPORT_REVISE_TOOL_NAME, createReportReviseTool, normalizeParams };
