/**
 * `report_draft`（#616）：把模型写的成稿大纲变成一条可审的草稿。
 *
 * 工作台能逐节编辑、生成层能确定性地渲染，前提是模型交出的不是一段 Markdown，
 * 而是**结构化章节 + 要点 + 来源 id**。本工具负责这个出口：
 *
 * 1. **重新读盘**：`collectReportSources` 按工具给的路径重新提取来源，
 *    不信任模型传入的文件名 / 大小 / 哈希 —— 模型只提供路径；
 * 2. **校验引用**：每个要点至少一个来源 id，且必须属于本次来源包；
 * 3. **落盘草稿**：`reports/<id>.json`，不写任何用户文件。
 *
 * 工具结果必须说清「文件尚未生成」：模型很容易把「大纲已保存」理解成任务完成。
 */
import { Type } from "typebox";
import { collectReportSources } from "./report-sources.js";
import { formatEvidenceErrors, verifyEvidence } from "./report-evidence.js";
import { buildReportDraft, saveReportDraft } from "./report-drafts.js";

/** 工具名：会话注册、测试与提示词都读这一处。 */
const REPORT_DRAFT_TOOL_NAME = "report_draft";

function nowOf(options) {
	const value = options.now?.();
	return typeof value === "number" && Number.isFinite(value) ? value : Date.now();
}

function requireNonEmptyString(value, name) {
	if (typeof value !== "string" || value.trim() === "") {
		throw new Error(`report_draft 缺少必填参数 ${name}（必须是非空字符串）`);
	}
	if (value.includes("\0")) throw new Error(`report_draft 的参数 ${name} 含 NUL 字符`);
	return value;
}

/** 只做形状校验；章节/来源的深层校验在 `buildReportDraft`，错误会指出第几节第几点。 */
function normalizeParams(params) {
	if (typeof params !== "object" || params === null) {
		throw new Error("report_draft 的参数必须是对象（goal / template / sources / sections）");
	}
	const goal = requireNonEmptyString(params.goal, "goal");
	const template = requireNonEmptyString(params.template, "template");
	if (!Array.isArray(params.sources) || params.sources.length === 0) {
		throw new Error("report_draft 的 sources 必须是非空数组（工作区内的文件路径）");
	}
	const sources = params.sources.map((item, index) => {
		if (typeof item !== "string" || item.trim() === "") {
			throw new Error(`report_draft 的 sources[${index}] 必须是非空字符串`);
		}
		return item;
	});
	if (!Array.isArray(params.sections) || params.sections.length === 0) {
		throw new Error("report_draft 的 sections 必须是非空数组");
	}
	return { goal, template, sources, sections: params.sections };
}

function createReportDraftTool(options) {
	const { cwd } = options;
	const collectSources = options.collectSources ?? collectReportSources;
	const save = options.saveDraft ?? saveReportDraft;
	return (pi) => {
		pi.registerTool({
			name: REPORT_DRAFT_TOOL_NAME,
			label: "保存成稿大纲",
			description:
				"把成稿大纲保存为待确认草稿（目标 + 模板 + 来源 + 章节/要点），不会生成任何用户文件。使用前必须先用 read_document 读过每一份资料；每个要点必须带来源 id（按 sources 顺序为 s1、s2……）。用户会在「成稿」工作台里确认、修改结构后才生成 Word。资料里没有的数字与结论不要编造；来源不足时减少章节并如实说明缺口。",
			promptSnippet:
				"report_draft: 把成稿大纲保存为草稿（goal/template/sources/sections，每点必须引用真实来源 id），不会生成文件",
			promptGuidelines: [
				"先用 read_document 逐份读资料，再调用本工具；不要凭文件名猜内容。",
				"sources 的顺序就是来源 id：第一份是 s1、第二份是 s2……每个要点都要至少引用一个真实来源。",
				"资料里没有的数字、结论、人名不要编造；资料不足时减少章节并在要点里说明缺口。",
				"调用成功后告诉用户「大纲已保存，请到成稿工作台确认后生成」；不要声称文档已经生成。",
			],
			parameters: Type.Object({
				goal: Type.String({ description: "一句话目标（用户要的成稿用途），最多 500 字。" }),
				template: Type.Union([Type.Literal("brief"), Type.Literal("weekly"), Type.Literal("analysis")], {
					description: "模板：brief（简报）/ weekly（周报）/ analysis（分析报告）。",
				}),
				sources: Type.Array(Type.String(), {
					minItems: 1,
					maxItems: 5,
					description: "工作区内的资料路径，1–5 份；顺序决定来源 id（s1..s5）。",
				}),
				sections: Type.Array(
					Type.Object({
						heading: Type.String({ description: "章节标题。" }),
						points: Type.Array(
							Type.Object({
								text: Type.String({ description: "要点正文；只能来自已读资料。" }),
								sourceIds: Type.Array(Type.String(), {
									minItems: 1,
									description: "该要点引用的来源 id，如 [\"s1\"]。",
								}),
								evidence: Type.Array(
									Type.Object({
										sourceId: Type.String({ description: "引文所在来源 id，如 s1。" }),
										quote: Type.String({ description: "从该来源逐字复制的一段原文（8–300 字）。" }),
									}),
									{ minItems: 1, maxItems: 3, description: "原文证据：每个要点至少一条。" },
								),
							}),
							{ minItems: 1, description: "本章节的要点，至少一条。" },
						),
					}),
					{ minItems: 1, maxItems: 12, description: "章节列表，1–12 节。" },
				),
			}),
			async execute(_toolCallId, params) {
				const input = normalizeParams(params);
				let collected;
				try {
					collected = await collectSources({ cwd, paths: input.sources });
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					throw new Error(`report_draft：读取资料失败（${message}）；大纲未保存。请核对路径后重试。`);
				}
				let draft;
				try {
					draft = buildReportDraft({
						goal: input.goal,
						template: input.template,
						sources: collected.sources,
						sections: input.sections,
						sessionId: options.getSessionId?.() ?? "",
						at: nowOf(options),
					});
					const missing = [];
					draft.sections.forEach((section, sectionIndex) => {
						section.points.forEach((point, pointIndex) => {
							if (point.evidence.length === 0) {
								missing.push(`第 ${sectionIndex + 1} 节第 ${pointIndex + 1} 点缺少原文证据`);
							}
						});
					});
					if (missing.length > 0) {
						throw new Error(missing.join("；"));
					}
					const verified = verifyEvidence(draft.sections, collected.texts);
					if (verified.ok !== true) {
						throw new Error(formatEvidenceErrors(verified));
					}
					save(draft, { dir: options.reportsDir });
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					throw new Error(`report_draft：大纲未通过校验（${message}）；草稿未保存。请修正后重试。`);
				}
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify({
								type: "report_draft_result",
								id: draft.id,
								sourceCount: draft.sources.length,
								sectionCount: draft.sections.length,
								evidenceCount: draft.sections.reduce(
									(sum, section) => sum + section.points.reduce((count, point) => count + point.evidence.length, 0),
									0,
								),
								warnings: collected.warnings,
								message:
									"成稿大纲已保存为待确认草稿，**文件尚未生成**。请告知用户到「成稿」工作台确认结构与来源后再生成。",
							}),
						},
					],
					details: {
						id: draft.id,
						sourceCount: draft.sources.length,
						sectionCount: draft.sections.length,
					},
				};
			},
		});
	};
}

export { REPORT_DRAFT_TOOL_NAME, createReportDraftTool, normalizeParams };
