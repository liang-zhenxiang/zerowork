/**
 * 文档模板工坊 IPC 接线单测（`src/main/daemon/session-files.js`，#755）。
 *
 * 盯住把 daemon 模块真的加载起来才看得清的几条：
 *   1. 无工作区 / 临时任务目录时所有模板通道回 `no-workspace`，不静默读默认目录；
 *   2. 保存 → 列表 → 读取 → 预览 → 生成 的真实 IPC 往返；
 *   3. 导入 / 删除通道接通，删除后列表为空；
 *   4. 失败一律 `{ ok:false, reason, message }` 不抛到渲染层；
 *   5. 事件日志只记模板标识 / 数量 / 字节数，不记模板正文与字段值。
 *
 * 导入 session-files 的方式与 `batch-docs-ipc.test.mjs` 相同。
 */
import { fileURLToPath } from "node:url";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const ROOT = mkdtempSync(join(tmpdir(), "zw-doc-template-ipc-"));
process.env.ZEROWORK_CONFIG_DIR = join(ROOT, "config");
process.env.ZEROWORK_RESOURCES_DIR = fileURLToPath(new URL("../../resources", import.meta.url));
process.parentPort = { postMessage() {}, on() {} };

const { handlers, currentBucket, eventLog, tempTasksDir } = await import(
	"../../src/main/daemon/session-files.js"
);
const { INVOKE } = await import("../../src/shared/ipc.js");

afterAll(() => {
	rmSync(ROOT, { recursive: true, force: true });
});

const WS = join(ROOT, "workspace");
mkdirSync(WS, { recursive: true });
const SECRET_VALUE = "机密字段值-八六四";
const SECRET_BODY = "模板正文标记-九三一：{{topic}}";

function invoke(channel, ...args) {
	return handlers[channel](args);
}

function eventLogText() {
	return readdirSync(eventLog.dir)
		.filter((name) => name.endsWith(".jsonl"))
		.map((name) => readFileSync(join(eventLog.dir, name), "utf8"))
		.join("\n");
}

async function withCwd(cwd, fn) {
	const previous = currentBucket.cwd;
	currentBucket.cwd = cwd;
	try {
		return await fn();
	} finally {
		currentBucket.cwd = previous;
	}
}

const ALL_CHANNELS = [
	[INVOKE.templatesList, []],
	[INVOKE.templatesRead, [{ id: "x" }]],
	[INVOKE.templatesSave, [{ name: "x", body: "{{a}}" }]],
	[INVOKE.templatesImport, [{ sourcePath: "x.md" }]],
	[INVOKE.templatesDelete, [{ id: "x" }]],
	[INVOKE.templatesPreview, [{ id: "x", values: {} }]],
	[INVOKE.templatesGenerate, [{ id: "x", values: {} }]],
];

describe("templates IPC —— 工作区边界", () => {
	it("无工作区时所有模板通道回 no-workspace", async () => {
		await withCwd("", async () => {
			for (const [channel, args] of ALL_CHANNELS) {
				const result = await invoke(channel, ...args);
				expect(result, channel).toMatchObject({ ok: false, reason: "no-workspace" });
				expect(typeof result.message).toBe("string");
			}
		});
	});

	it("临时任务目录不算工作区", async () => {
		await withCwd(tempTasksDir(), async () => {
			const listed = await invoke(INVOKE.templatesList);
			expect(listed).toMatchObject({ ok: false, reason: "no-workspace" });
		});
	});
});

describe("templates IPC —— 往返与审计", () => {
	it("保存 → 列表 → 读取 → 预览 → 生成的完整往返", async () => {
		await withCwd(WS, async () => {
			const saved = await invoke(INVOKE.templatesSave, {
				name: "IPC 通知",
				description: "接线测试",
				body: SECRET_BODY,
				fields: [{ key: "topic", label: "主题" }],
			});
			expect(saved.ok).toBe(true);
			const id = saved.template.id;

			const listed = await invoke(INVOKE.templatesList);
			expect(listed).toMatchObject({ ok: true, hasWorkspace: true });
			expect(listed.templates.map((item) => item.id)).toContain(id);
			expect(listed.templates.find((item) => item.id === id).fields[0].label).toBe("主题");

			const read = await invoke(INVOKE.templatesRead, { id });
			expect(read.ok).toBe(true);
			expect(read.template.body).toContain(SECRET_BODY);
			expect(read.template).not.toHaveProperty("absPath");

			const preview = await invoke(INVOKE.templatesPreview, { id, values: { topic: "周会" } });
			expect(preview).toEqual({
				ok: true,
				text: `模板正文标记-九三一：周会`,
				fields: saved.template.fields,
				templateId: id,
			});

			const generated = await invoke(INVOKE.templatesGenerate, {
				id,
				values: { topic: SECRET_VALUE },
				outputDir: "输出",
				pattern: "通知-{{topic}}",
			});
			expect(generated.ok).toBe(true);
			expect(generated.files[0].relPath).toBe(`输出/通知-${SECRET_VALUE}.md`);
			expect(readFileSync(join(WS, "输出", `通知-${SECRET_VALUE}.md`), "utf8")).toBe(
				`模板正文标记-九三一：${SECRET_VALUE}`,
			);
		});
		const log = eventLogText();
		expect(log).toContain("template_saved");
		expect(log).toContain("template_generated");
		// 事件日志不记模板正文与字段值
		expect(log).not.toContain("模板正文标记");
		expect(log).not.toContain(SECRET_VALUE);
	});

	it("导入与删除通道：导入工作区文件、删除后列表不含该模板；失败用返回值表达", async () => {
		const sourceName = "导入模板.md";
		writeFileSync(join(WS, sourceName), "导入正文 {{title}}", "utf8");
		await withCwd(WS, async () => {
			const imported = await invoke(INVOKE.templatesImport, { sourcePath: sourceName });
			expect(imported.ok).toBe(true);
			const id = imported.template.id;
			expect(imported.template.fields.map((item) => item.key)).toEqual(["title"]);
			const deleted = await invoke(INVOKE.templatesDelete, { id });
			expect(deleted).toEqual({ ok: true, id });
			const listed = await invoke(INVOKE.templatesList);
			expect(listed.templates.map((item) => item.id)).not.toContain(id);

			const missing = await invoke(INVOKE.templatesRead, { id: "nope" });
			expect(missing).toMatchObject({ ok: false, reason: "not-found" });
			const badGenerate = await invoke(INVOKE.templatesGenerate, { id: "nope", values: {} });
			expect(badGenerate).toMatchObject({ ok: false, reason: "not-found" });
			const invalid = await invoke(INVOKE.templatesDelete, { id: "bad/id" });
			expect(invalid).toMatchObject({ ok: false, reason: "invalid-id" });
		});
		const log = eventLogText();
		expect(log).toContain("template_imported");
		expect(log).toContain("template_deleted");
		expect(log).toContain("template_generate_failed");
		expect(log).not.toContain("导入正文");
	});
});
