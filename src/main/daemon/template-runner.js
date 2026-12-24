/**
 * 文档模板工坊的批量生成执行器（#755）：先校验全部数据与输出路径 → 渲染到
 * 暂存目录 → 全部成功后才以排他方式提交到工作区输出目录。
 *
 * ## 不能破的顺序
 *
 * 1. 核心层先校验：字段必填 / 默认值 / 长度、CSV 全部行（任一行不合规整批拒绝）、
 *    输出文件名模式引用的字段都存在；
 * 2. 输出目录与每个最终文件名在写任何字节前就确定，已有同名文件不覆盖（重名追加
 *    编号，提交时仍用 `wx` 排他写，防止校验后被别人抢先创建）；
 * 3. 文本模板在 Node 里渲染；`.docx` 模板交给 `render_template.py` 一次渲染整批到
 *    暂存目录；任一份失败则清理暂存目录、不创建输出目录、不改工作区；
 * 4. 提交时任一份写失败，回滚本次已写出的新文件（只删本次写的，不碰已有文件）；
 * 5. 审计只记模板名、输出目录相对路径、份数与总字节数，**不记字段值与正文**。
 *
 * 不调用模型、不执行命令；除 docx 渲染需要的托管 Python 运行时外无外部依赖。
 */
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { clipAuditDetail, writeAuditRecord } from "./audit.js";
import { DocxTemplateError, renderDocxTemplates } from "./docx-template.js";
import {
	buildOutputFileName,
	mapCsvRows,
	renderTextTemplate,
	validateOutputPattern,
	validateTemplateValues,
} from "./doc-template-core.js";
import { inspectStore, readTemplate, templateSourcePath } from "./doc-templates.js";
import { defaultPythonRuntimeOptions, defaultSpawn, ensurePythonRuntime } from "./runtimes.js";

function isPlainObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error) {
	return error instanceof Error ? error.message : String(error);
}

function fail(reason, message) {
	return { ok: false, reason, message };
}

function tryLstat(path) {
	try {
		return { ok: true, stat: lstatSync(path) };
	} catch (error) {
		if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return { ok: true, stat: undefined };
		return { ok: false, error };
	}
}

/**
 * 解析输出目录（工作区内相对路径，默认 `生成`）：
 * 逐段拒绝符号链接与越界；不存在时 `exists:false`（提交成功后才创建）。
 */
function resolveOutputDir(rootReal, rawOutputDir) {
	const raw =
		typeof rawOutputDir === "string" && rawOutputDir.trim() !== "" ? rawOutputDir.trim() : "生成";
	if (raw.includes("\0")) {
		return fail("invalid-output-dir", "输出目录不能包含 NUL 字符");
	}
	if (isAbsolute(raw)) {
		return fail("outside-workspace", "输出目录必须是工作区内的相对路径（例如 生成）");
	}
	const segments = raw
		.replace(/\\/g, "/")
		.split("/")
		.filter((segment) => segment !== "" && segment !== ".");
	if (segments.length === 0 || segments.some((segment) => segment === "..")) {
		return fail("outside-workspace", "输出目录不能指向工作区之外，也不能是工作区根目录本身；请填写一个子目录（默认 生成）");
	}
	const absolute = resolve(rootReal, ...segments);
	const rel = relative(rootReal, absolute);
	if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
		return fail("outside-workspace", `输出目录不在工作区内：${raw}`);
	}
	let current = rootReal;
	let exists = true;
	for (const segment of segments) {
		current = join(current, segment);
		const probe = tryLstat(current);
		if (!probe.ok) {
			return fail("io-error", `无法检查输出目录 ${raw}：${errorText(probe.error)}`);
		}
		if (probe.stat === undefined) {
			exists = false;
			break;
		}
		if (probe.stat.isSymbolicLink()) {
			return fail("symlink", `输出目录路径中的「${segment}」是符号链接，已拒绝（不跟随）：${raw}`);
		}
		if (!probe.stat.isDirectory()) {
			return fail("invalid-output-dir", `输出目录路径中的「${segment}」不是目录：${raw}`);
		}
		let real;
		try {
			real = realpathSync(current);
		} catch (error) {
			return fail("io-error", `无法解析输出目录 ${raw}：${errorText(error)}`);
		}
		if (real !== rootReal && !real.startsWith(`${rootReal}${sep}`)) {
			return fail("outside-workspace", `输出目录不在工作区内：${raw}`);
		}
	}
	return {
		ok: true,
		rootReal,
		absPath: absolute,
		relPath: segments.join("/"),
		segments,
		exists,
	};
}

/** 提交前确保输出目录存在并仍安全（创建后再逐段核验一次）。 */
function ensureOutputDir(output) {
	if (!output.exists) {
		try {
			mkdirSync(output.absPath, { recursive: true });
		} catch (error) {
			return fail("io-error", `创建输出目录失败：${output.relPath}（${errorText(error)}）`);
		}
	}
	let current = output.rootReal;
	for (const segment of output.segments) {
		current = join(current, segment);
		const probe = tryLstat(current);
		if (!probe.ok) {
			return fail("io-error", `无法检查输出目录：${errorText(probe.error)}`);
		}
		if (probe.stat === undefined) {
			return fail("io-error", `输出目录创建后仍不存在：${output.relPath}`);
		}
		if (probe.stat.isSymbolicLink()) {
			return fail("symlink", `输出目录路径中的「${segment}」是符号链接，已拒绝：${output.relPath}`);
		}
		if (!probe.stat.isDirectory()) {
			return fail("invalid-output-dir", `输出目录不是目录：${output.relPath}`);
		}
		let real;
		try {
			real = realpathSync(current);
		} catch (error) {
			return fail("io-error", `无法解析输出目录：${errorText(error)}`);
		}
		if (!(real === output.rootReal || real.startsWith(`${output.rootReal}${sep}`))) {
			return fail("outside-workspace", `输出目录不在工作区内：${output.relPath}`);
		}
	}
	return { ok: true };
}

function audit(deps, detail) {
	const record = { category: "file", outcome: "allowed", detail: clipAuditDetail(detail) };
	try {
		if (typeof deps.audit === "function") deps.audit(record);
		else writeAuditRecord(record);
	} catch {
		/* 审计失败不掩盖生成结果 */
	}
}

/**
 * 把暂存文件排他提交到输出目录；任一份失败则回滚本次已写出的新文件。
 *
 * @param {object} output `resolveOutputDir` 的结果
 * @param {string[]} names 每行最终文件名（无路径分隔符）
 * @param {string[]} stagedPaths 与 names 等长的暂存文件绝对路径
 */
function commitOutputs(output, names, stagedPaths) {
	const ensured = ensureOutputDir(output);
	if (!ensured.ok) return ensured;
	const createdDir = !output.exists;
	const written = [];
	const files = [];
	let totalBytes = 0;
	const rollback = () => {
		for (const path of written.reverse()) {
			try {
				unlinkSync(path);
			} catch {
				/* 回滚失败不掩盖原始错误 */
			}
		}
		if (createdDir) {
			try {
				rmdirSync(output.absPath);
			} catch {
				/* 目录不空或已被删：忽略 */
			}
		}
	};
	for (let index = 0; index < names.length; index += 1) {
		const name = names[index];
		const finalPath = join(output.absPath, name);
		const rel = relative(output.rootReal, finalPath);
		if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
			rollback();
			return fail("outside-workspace", `输出文件不在工作区内：${name}`);
		}
		let data;
		try {
			data = readFileSync(stagedPaths[index]);
		} catch (error) {
			rollback();
			return fail("io-error", `读取暂存结果失败：${name}（${errorText(error)}）`);
		}
		try {
			writeFileSync(finalPath, data, { flag: "wx" });
		} catch (error) {
			rollback();
			if (error?.code === "EEXIST") {
				return fail("already-exists", `输出文件「${name}」已存在，未覆盖；请重试或更换文件名模式。`);
			}
			return fail("io-error", `写入「${name}」失败：${errorText(error)}；未保留半成品。`);
		}
		written.push(finalPath);
		totalBytes += data.length;
		files.push({
			name,
			relPath: `${output.relPath}/${name}`,
			bytes: data.length,
		});
	}
	return { ok: true, files, totalBytes };
}

/**
 * 从模板生成文档。
 *
 * 入参 `{ cwd, id, source?: "manual"|"csv", values?, csvText?, outputDir?, pattern?, maxRows? }`；
 * 成功 `{ ok:true, templateId, templateName, outputDir, files:[{name,relPath,bytes}], count,
 * totalBytes, durationMs }`，失败 `{ ok:false, reason, message }`。
 */
async function generateTemplates(input = {}, deps = {}) {
	if (!isPlainObject(input)) return fail("invalid-request", "生成模板需要传入对象");
	const started = Date.now();
	const cwd = input.cwd;
	const store = inspectStore(cwd);
	if (!store.ok) return store;

	const read = await readTemplate({ cwd, id: input.id });
	if (!read.ok) return read;
	const template = read.template;
	const fields = template.fields;

	const source =
		input.source === "csv" || (input.source !== "manual" && typeof input.csvText === "string") ? "csv" : "manual";
	let rows;
	if (source === "csv") {
		const mapped = mapCsvRows({
			csvText: typeof input.csvText === "string" ? input.csvText : "",
			fields,
			...(Number.isInteger(input.maxRows) ? { maxRows: input.maxRows } : {}),
		});
		if (!mapped.ok) return mapped;
		rows = mapped.rows;
	} else {
		const checked = validateTemplateValues(fields, isPlainObject(input.values) ? input.values : {});
		if (!checked.ok) return checked;
		rows = [{ rowNumber: 1, values: checked.values }];
	}

	const pattern =
		typeof input.pattern === "string" && input.pattern.trim() !== "" ? input.pattern.trim() : template.outputPattern;
	const patternCheck = validateOutputPattern(
		pattern,
		fields.map((field) => field.key),
	);
	if (!patternCheck.ok) return patternCheck;

	const output = resolveOutputDir(store.rootReal, input.outputDir);
	if (!output.ok) return output;

	const taken = new Set();
	if (output.exists) {
		let existingNames;
		try {
			existingNames = readdirSync(output.absPath);
		} catch (error) {
			return fail("io-error", `读取输出目录失败：${errorText(error)}`);
		}
		for (const name of existingNames) taken.add(name.toLowerCase());
	}
	const names = [];
	for (const row of rows) {
		const name = buildOutputFileName({
			pattern,
			templateName: template.name || template.id,
			ext: template.ext,
			values: row.values,
			index: row.rowNumber,
			batch: source === "csv",
			taken,
		});
		taken.add(name.toLowerCase());
		names.push(name);
	}

	let stageDir;
	try {
		stageDir = mkdtempSync(join(tmpdir(), "zerowork-template-"));
	} catch (error) {
		return fail("io-error", `无法创建暂存目录：${errorText(error)}`);
	}
	try {
		const stagedPaths = [];
		if (template.ext === ".docx") {
			const sourcePath = templateSourcePath({ cwd, id: template.id });
			if (!sourcePath.ok) return sourcePath;
			const optionsFactory = deps.defaultRuntimeOptions ?? defaultPythonRuntimeOptions;
			let runtimeOptions;
			try {
				runtimeOptions = optionsFactory({
					...(typeof deps.engineDir === "string" && deps.engineDir !== "" ? { engineDir: deps.engineDir } : {}),
					...(typeof deps.homeDir === "string" && deps.homeDir !== "" ? { homeDir: deps.homeDir } : {}),
					...(deps.platform !== undefined ? { platform: deps.platform } : {}),
				});
			} catch (error) {
				return fail("runtime-not-ready", `准备 docx 运行时选项失败：${errorText(error)}。未生成任何文件。`);
			}
			const engineDir = runtimeOptions?.engineDir;
			if (typeof engineDir !== "string" || engineDir.trim() === "") {
				return fail(
					"runtime-not-ready",
					"缺少 docx 引擎目录，无法渲染 .docx 模板。请到「设置 → 内置运行时」检查后再试；未生成任何文件。",
				);
			}
			const ensure = deps.ensureRuntime ?? ensurePythonRuntime;
			const spawn = deps.spawn ?? defaultSpawn;
			let env;
			try {
				env = await ensure(runtimeOptions, spawn);
			} catch (error) {
				return fail(
					"runtime-not-ready",
					`docx 运行时检测失败：${errorText(error)}。请到「设置 → 内置运行时」检查后再试；未生成任何文件。`,
				);
			}
			if (env?.status !== "ready" || typeof env?.python !== "string" || env.python === "") {
				const phase = env?.phase ?? "unknown";
				const detail = env?.error ?? "未知原因";
				return fail(
					"runtime-not-ready",
					`docx 运行时未就绪（${phase}）：${detail}\n请到「设置 → 内置运行时」安装后再试；未生成任何文件。`,
				);
			}
			const stageNames = rows.map((_, index) => `row-${index}.docx`);
			try {
				await renderDocxTemplates(
					{
						python: env.python,
						engineDir,
						inputPath: sourcePath.absPath,
						stageDir,
						names: stageNames,
						rows: rows.map((row) => ({ index: row.rowNumber, values: row.values })),
					},
					deps.run,
				);
			} catch (error) {
				if (error instanceof DocxTemplateError) return fail(error.code, error.message);
				return fail("render-failed", `渲染 .docx 模板失败：${errorText(error)}；未生成任何文件。`);
			}
			for (const stageName of stageNames) stagedPaths.push(join(stageDir, stageName));
		} else {
			for (let index = 0; index < rows.length; index += 1) {
				const rendered = renderTextTemplate(template.text ?? "", rows[index].values);
				if (!rendered.ok) return rendered;
				const stagePath = join(stageDir, `row-${index}${template.ext}`);
				try {
					writeFileSync(stagePath, rendered.text, "utf8");
				} catch (error) {
					return fail("io-error", `写入暂存结果失败：${errorText(error)}`);
				}
				stagedPaths.push(stagePath);
			}
		}

		const committed = commitOutputs(output, names, stagedPaths);
		if (!committed.ok) return committed;
		audit(
			deps,
			`模板生成：${template.name || template.id} → ${output.relPath}/，${committed.files.length} 份，共 ${committed.totalBytes} 字节`,
		);
		return {
			ok: true,
			templateId: template.id,
			templateName: template.name || template.id,
			outputDir: output.relPath,
			files: committed.files,
			count: committed.files.length,
			totalBytes: committed.totalBytes,
			durationMs: Math.max(0, Date.now() - started),
		};
	} finally {
		try {
			rmSync(stageDir, { recursive: true, force: true });
		} catch {
			/* 暂存目录清不掉不影响已提交结果 */
		}
	}
}

export { generateTemplates, resolveOutputDir };
