/**
 * 工作区剧本的存储：`<工作区>/.zerowork/playbooks/<id>.md`。
 *
 * ## 三条不能破的性质
 *
 *  1. **工作区边界与符号链接防线与 hooks / 文件触发器同口径**：`.zerowork`、
 *     `playbooks` 目录与目标文件在读写前都做 realpath 检查，真实路径不在工作区
 *     内一律 `outside-workspace`；目标文件本身是符号链接一律拒绝（不跟随）。
 *     否则一个克隆来的仓库可以把 `.zerowork` 做成指向别处的链接，让读取或写入
 *     跑到工作区之外。
 *  2. **一条坏文件不拖垮整个列表**：解析失败、超限、坏文件名、符号链接都进
 *     `skipped: [{ file, message }]`，其余合法剧本照常返回。
 *  3. **落盘是原子的**：同目录临时文件 + `rename`；失败时清理临时文件。
 *     写入前先用 `normalizePlaybook` 校验 —— 非法内容不落盘，也不创建空目录。
 *
 * ## 为什么示例不自动写盘
 *
 * 3 个内置示例只在内存里返回深拷贝，由用户显式点「从示例创建」再走
 * `savePlaybook`。自动往工作区写文件等于在用户没有要求时改动其仓库。
 */
import { randomBytes } from "node:crypto";
import {
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { isPathInside } from "./hooks.js";
import { derivePlaybookId, isValidPlaybookId, normalizePlaybook, parsePlaybook, serializePlaybook } from "./playbook-core.js";

/** 单个剧本文件的大小上限（字节），防止异常大文件被整份读进内存。 */
const PLAYBOOK_FILE_MAX_BYTES = 64 * 1024;

/** 存储层自己的失败 reason。 */
const PLAYBOOK_STORE_REASONS = Object.freeze({
	INVALID_REQUEST: "invalid-request",
	INVALID_WORKSPACE: "invalid-workspace",
	INVALID_ID: "invalid-id",
	INVALID_DIRECTORY: "invalid-directory",
	OUTSIDE_WORKSPACE: "outside-workspace",
	SYMLINK: "symlink",
	NOT_FOUND: "not-found",
	TOO_LONG: "too-long",
	IO_ERROR: "io-error",
});

function isPlainObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error) {
	return error instanceof Error ? error.message : String(error);
}

function failStore(reason, message) {
	return { ok: false, reason, message };
}

function idError(id) {
	return `剧本 id 不合法：${JSON.stringify(id)}（只允许 Unicode 字母、数字与连字符，最长 64 个字符，不能包含路径分隔符或点号）`;
}

/** `lstat` 的容错版本：不存在返回 `stat: undefined`，其它错误保留原因。 */
function tryLstat(path) {
	try {
		return { ok: true, stat: lstatSync(path) };
	} catch (error) {
		if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return { ok: true, stat: undefined };
		return { ok: false, error };
	}
}

/** 约定位置：`<工作区>/.zerowork/playbooks`。 */
function playbooksDir(cwd) {
	return join(cwd, ".zerowork", "playbooks");
}

/**
 * 检查一个**容器目录**（`.zerowork` 或 `playbooks`）是否仍在工作区真实路径内。
 * 不存在不算错（`exists: false`）；存在但不是目录、或解析后跑到工作区外都拒绝。
 */
function checkContainerDir(rootReal, path, label) {
	const probe = tryLstat(path);
	if (!probe.ok) {
		return failStore(PLAYBOOK_STORE_REASONS.IO_ERROR, `无法检查 ${label}：${path}（${errorText(probe.error)}）`);
	}
	if (probe.stat === undefined) return { ok: true, exists: false, real: undefined };
	let real;
	try {
		real = realpathSync(path);
	} catch (error) {
		return failStore(
			PLAYBOOK_STORE_REASONS.OUTSIDE_WORKSPACE,
			`${label} 是符号链接且无法解析到工作区内：${path}（${errorText(error)}）`,
		);
	}
	if (!isPathInside(rootReal, real)) {
		return failStore(
			PLAYBOOK_STORE_REASONS.OUTSIDE_WORKSPACE,
			`${label} 不在工作区之内（可能是指向别处的符号链接）：${real}`,
		);
	}
	let targetStat;
	try {
		targetStat = statSync(real);
	} catch (error) {
		return failStore(PLAYBOOK_STORE_REASONS.IO_ERROR, `无法访问 ${label}：${real}（${errorText(error)}）`);
	}
	if (!targetStat.isDirectory()) {
		return failStore(PLAYBOOK_STORE_REASONS.INVALID_DIRECTORY, `${label} 不是目录：${path}`);
	}
	return { ok: true, exists: true, real };
}

/**
 * 只检查、不创建：返回工作区真实根与剧本目录状态。
 * `.zerowork` 与 `playbooks` 缺失时 `exists: false`；任一层越界都直接失败。
 */
function inspectStore(cwd) {
	if (typeof cwd !== "string" || cwd.trim() === "") {
		return failStore(PLAYBOOK_STORE_REASONS.INVALID_WORKSPACE, "工作区路径不能为空");
	}
	const absolute = resolve(cwd);
	let rootStat;
	try {
		rootStat = statSync(absolute);
	} catch (error) {
		return failStore(
			PLAYBOOK_STORE_REASONS.INVALID_WORKSPACE,
			`工作区目录不存在或不可访问：${cwd}（${errorText(error)}）`,
		);
	}
	if (!rootStat.isDirectory()) {
		return failStore(PLAYBOOK_STORE_REASONS.INVALID_WORKSPACE, `工作区路径不是目录：${cwd}`);
	}
	let rootReal;
	try {
		rootReal = realpathSync(absolute);
	} catch (error) {
		return failStore(
			PLAYBOOK_STORE_REASONS.INVALID_WORKSPACE,
			`无法解析工作区真实路径：${cwd}（${errorText(error)}）`,
		);
	}
	const configPath = join(rootReal, ".zerowork");
	const dirPath = join(configPath, "playbooks");
	const config = checkContainerDir(rootReal, configPath, ".zerowork");
	if (!config.ok) return config;
	const dir = checkContainerDir(rootReal, dirPath, ".zerowork/playbooks");
	if (!dir.ok) return dir;
	return {
		ok: true,
		rootReal,
		configPath,
		dirPath,
		exists: dir.exists,
		dirReal: dir.real,
	};
}

/** 检查后创建目录（写路径用），创建后再校验一次真实路径仍在工作区内。 */
function ensureStore(cwd) {
	const before = inspectStore(cwd);
	if (!before.ok) return before;
	if (!before.exists) {
		try {
			mkdirSync(before.dirPath, { recursive: true });
		} catch (error) {
			return failStore(
				PLAYBOOK_STORE_REASONS.IO_ERROR,
				`创建剧本目录失败：${before.dirPath}（${errorText(error)}）`,
			);
		}
	}
	const after = inspectStore(cwd);
	if (!after.ok) return after;
	if (!after.exists) {
		return failStore(PLAYBOOK_STORE_REASONS.IO_ERROR, `剧本目录创建后仍不存在：${before.dirPath}`);
	}
	return after;
}

/**
 * 解析并校验目标文件（`<dirReal>/<id>.md`）。
 * 返回 `stat: undefined` 表示尚不存在（仅保存时合法）。
 */
function resolveTarget(store, id) {
	const target = join(store.dirReal, `${id}.md`);
	if (!isPathInside(store.rootReal, target)) {
		return failStore(PLAYBOOK_STORE_REASONS.OUTSIDE_WORKSPACE, `剧本文件不在工作区之内：${target}`);
	}
	const probe = tryLstat(target);
	if (!probe.ok) {
		return failStore(
			PLAYBOOK_STORE_REASONS.IO_ERROR,
			`无法检查剧本文件 ${id}.md：${errorText(probe.error)}`,
		);
	}
	if (probe.stat !== undefined && probe.stat.isSymbolicLink()) {
		return failStore(PLAYBOOK_STORE_REASONS.SYMLINK, `剧本文件 ${id}.md 是符号链接，已拒绝访问：${target}`);
	}
	if (probe.stat !== undefined) {
		let real;
		try {
			real = realpathSync(target);
		} catch (error) {
			return failStore(
				PLAYBOOK_STORE_REASONS.IO_ERROR,
				`无法解析剧本文件 ${id}.md 的真实路径：${errorText(error)}`,
			);
		}
		if (!isPathInside(store.rootReal, real)) {
			return failStore(
				PLAYBOOK_STORE_REASONS.OUTSIDE_WORKSPACE,
				`剧本文件 ${id}.md 的真实路径不在工作区之内：${real}`,
			);
		}
	}
	return { ok: true, path: target, stat: probe.stat };
}

function existingIds(store) {
	if (!store.exists) return { ok: true, ids: [] };
	let names;
	try {
		names = readdirSync(store.dirReal);
	} catch (error) {
		return failStore(
			PLAYBOOK_STORE_REASONS.IO_ERROR,
			`读取剧本目录失败：${store.dirPath}（${errorText(error)}）`,
		);
	}
	const ids = [];
	for (const name of names) {
		if (!name.endsWith(".md")) continue;
		const id = name.slice(0, -3);
		if (isValidPlaybookId(id)) ids.push(id);
	}
	return { ok: true, ids };
}

/** 3 个内置示例（深拷贝返回，不自动写工作区）。 */
const SAMPLE_PLAYBOOKS = [
	{
		id: "weekly-report",
		name: "周报汇总",
		description: "把本周的若干条工作记录整理成一份结构清晰的周报",
		quick: false,
		inputs: [
			{
				key: "source",
				label: "本周记录",
				placeholder: "粘贴本周完成的工作、进展与待办",
				required: true,
				default: "",
			},
			{
				key: "audience",
				label: "汇报对象",
				placeholder: "例如：直属领导 / 团队",
				required: false,
				default: "直属领导",
			},
		],
		body: `请根据以下本周记录整理一份工作周报：

{{source}}

要求：
- 按「本周完成 / 进行中 / 风险与阻塞 / 下周计划」四部分组织
- 每部分用条目列出，突出结果与数据，避免空泛表述
- 汇报对象：{{audience}}
- 输出为 Markdown，可直接发送`,
	},
	{
		id: "meeting-notes",
		name: "会议纪要整理",
		description: "把会议记录整理成含结论、待办与负责人的会议纪要",
		quick: false,
		inputs: [
			{
				key: "transcript",
				label: "会议记录",
				placeholder: "粘贴会议速记或录音转写内容",
				required: true,
				default: "",
			},
			{
				key: "attendees",
				label: "参会人",
				placeholder: "用顿号分隔，例如：张三、李四",
				required: false,
				default: "",
			},
		],
		body: `请把下面的会议记录整理成一份会议纪要：

{{transcript}}

要求：
- 开头列出会议主题、时间与参会人：{{attendees}}
- 分「结论 / 讨论要点 / 待办事项」三部分
- 每条待办写明负责人与截止时间；原文没提到的标注「待确认」
- 输出为 Markdown`,
	},
	{
		id: "contract-review",
		name: "合同要点审阅",
		description: "从合同文本中提取关键条款并标出需要关注的风险点",
		quick: false,
		inputs: [
			{
				key: "contract",
				label: "合同文本",
				placeholder: "粘贴合同全文或关键条款",
				required: true,
				default: "",
			},
			{
				key: "party",
				label: "我方角色",
				placeholder: "例如：甲方 / 乙方 / 员工",
				required: false,
				default: "甲方",
			},
		],
		body: `请审阅下面的合同文本：

{{contract}}

我方角色：{{party}}

请输出：
1. 合同要点摘要（标的、金额、期限、违约责任、争议解决）
2. 对我方不利或需要谈判的条款，逐条标出风险与建议
3. 缺失的关键条款清单

不要给出法律意见结论，仅作阅读辅助，并提示以专业律师意见为准。`,
	},
];

/** 返回内置示例的深拷贝（调用方修改不会污染下一次读取）。 */
function samplePlaybooks() {
	return structuredClone(SAMPLE_PLAYBOOKS);
}

/** 列出工作区里的剧本；目录不存在返回空列表，坏文件进 `skipped`。 */
function listPlaybooks(input) {
	if (!isPlainObject(input)) {
		return failStore(PLAYBOOK_STORE_REASONS.INVALID_REQUEST, "列出剧本需要传入 { cwd } 对象");
	}
	const store = inspectStore(input.cwd);
	if (!store.ok) return store;
	if (!store.exists) return { ok: true, playbooks: [], skipped: [] };

	let names;
	try {
		names = readdirSync(store.dirReal);
	} catch (error) {
		return failStore(
			PLAYBOOK_STORE_REASONS.IO_ERROR,
			`读取剧本目录失败：${store.dirPath}（${errorText(error)}）`,
		);
	}
	names.sort();
	const playbooks = [];
	const skipped = [];
	for (const name of names) {
		if (!name.endsWith(".md")) continue;
		const id = name.slice(0, -3);
		if (!isValidPlaybookId(id)) {
			skipped.push({ file: name, message: `文件名不是合法的剧本 id：${JSON.stringify(id)}（只允许字母、数字与连字符，最长 64 个字符）` });
			continue;
		}
		const target = join(store.dirReal, name);
		const probe = tryLstat(target);
		if (!probe.ok) {
			skipped.push({ file: name, message: `无法检查文件：${errorText(probe.error)}` });
			continue;
		}
		if (probe.stat === undefined) continue;
		if (probe.stat.isSymbolicLink()) {
			skipped.push({ file: name, message: "是符号链接，已跳过（不跟随到工作区之外）" });
			continue;
		}
		if (!probe.stat.isFile()) {
			skipped.push({ file: name, message: "不是普通文件，已跳过" });
			continue;
		}
		let real;
		try {
			real = realpathSync(target);
		} catch (error) {
			skipped.push({ file: name, message: `无法解析真实路径：${errorText(error)}` });
			continue;
		}
		if (!isPathInside(store.rootReal, real)) {
			skipped.push({ file: name, message: `真实路径不在工作区之内，已跳过：${real}` });
			continue;
		}
		if (probe.stat.size > PLAYBOOK_FILE_MAX_BYTES) {
			skipped.push({
				file: name,
				message: `文件超过 ${PLAYBOOK_FILE_MAX_BYTES} 字节上限（实际 ${probe.stat.size} 字节），已跳过`,
			});
			continue;
		}
		let raw;
		try {
			raw = readFileSync(target, "utf8");
		} catch (error) {
			skipped.push({ file: name, message: `读取失败：${errorText(error)}` });
			continue;
		}
		const parsed = parsePlaybook(raw, name);
		if (!parsed.ok) {
			skipped.push({ file: name, message: parsed.message });
			continue;
		}
		playbooks.push({ id, ...parsed.playbook, updatedAt: Math.trunc(probe.stat.mtimeMs) });
	}
	playbooks.sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	return { ok: true, playbooks, skipped };
}

/** 读一份剧本；不存在 / 非法 / 越界都返回可诊断的失败，不抛错。 */
function readPlaybook(input) {
	if (!isPlainObject(input)) {
		return failStore(PLAYBOOK_STORE_REASONS.INVALID_REQUEST, "读取剧本需要传入 { cwd, id } 对象");
	}
	const { cwd, id } = input;
	if (!isValidPlaybookId(id)) return failStore(PLAYBOOK_STORE_REASONS.INVALID_ID, idError(id));
	const store = inspectStore(cwd);
	if (!store.ok) return store;
	if (!store.exists) {
		return failStore(PLAYBOOK_STORE_REASONS.NOT_FOUND, `找不到剧本：${id}（${join(playbooksDir(cwd), `${id}.md`)}）`);
	}
	const target = resolveTarget(store, id);
	if (!target.ok) return target;
	if (target.stat === undefined) {
		return failStore(PLAYBOOK_STORE_REASONS.NOT_FOUND, `找不到剧本：${id}（${target.path}）`);
	}
	if (!target.stat.isFile()) {
		return failStore(PLAYBOOK_STORE_REASONS.IO_ERROR, `剧本路径不是普通文件：${target.path}`);
	}
	if (target.stat.size > PLAYBOOK_FILE_MAX_BYTES) {
		return failStore(
			PLAYBOOK_STORE_REASONS.TOO_LONG,
			`剧本文件 ${id}.md 超过 ${PLAYBOOK_FILE_MAX_BYTES} 字节上限（实际 ${target.stat.size} 字节）`,
		);
	}
	let raw;
	try {
		raw = readFileSync(target.path, "utf8");
	} catch (error) {
		return failStore(PLAYBOOK_STORE_REASONS.IO_ERROR, `读取剧本 ${id}.md 失败：${errorText(error)}`);
	}
	const parsed = parsePlaybook(raw, `${id}.md`);
	if (!parsed.ok) return { ok: false, reason: parsed.reason, message: parsed.message };
	return {
		ok: true,
		playbook: { id, ...parsed.playbook, updatedAt: Math.trunc(target.stat.mtimeMs) },
	};
}

/**
 * 保存一份剧本（新建或覆盖）。
 *
 * `id` 缺省时由 `name` 派生并在撞名时追加 `-2`、`-3`…；显式给 `id` 时按该 id
 * 覆盖保存。内容校验先于任何目录创建 —— 校验失败不会在工作区留下空目录。
 */
function savePlaybook(input) {
	if (!isPlainObject(input)) {
		return failStore(PLAYBOOK_STORE_REASONS.INVALID_REQUEST, "保存剧本需要传入对象");
	}
	const normalized = normalizePlaybook({
		name: input.name,
		description: input.description,
		quick: input.quick,
		inputs: input.inputs,
		body: input.body,
	});
	if (!normalized.ok) return { ok: false, reason: normalized.reason, message: normalized.message };

	const rawId = input.id;
	let id;
	if (rawId !== undefined && rawId !== null && rawId !== "") {
		if (!isValidPlaybookId(rawId)) return failStore(PLAYBOOK_STORE_REASONS.INVALID_ID, idError(rawId));
		id = rawId;
	}

	const inspected = inspectStore(input.cwd);
	if (!inspected.ok) return inspected;
	if (id === undefined) {
		const existing = existingIds(inspected);
		if (!existing.ok) return existing;
		id = derivePlaybookId(normalized.playbook.name, existing.ids);
	}

	const store = ensureStore(input.cwd);
	if (!store.ok) return store;
	const target = resolveTarget(store, id);
	if (!target.ok) return target;

	let text;
	try {
		text = serializePlaybook(normalized.playbook);
	} catch (error) {
		return { ok: false, reason: "invalid-frontmatter", message: errorText(error) };
	}

	const tmp = join(store.dirReal, `.${id}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
	try {
		// wx：不覆盖已有临时文件，也不跟随同名符号链接。
		writeFileSync(tmp, text, { encoding: "utf8", flag: "wx" });
		renameSync(tmp, target.path);
	} catch (error) {
		try {
			rmSync(tmp, { force: true });
		} catch {
			/* 清理失败不掩盖原始错误；残留的是 .tmp，不会被列表当成剧本 */
		}
		return failStore(PLAYBOOK_STORE_REASONS.IO_ERROR, `写入剧本 ${id}.md 失败：${errorText(error)}`);
	}

	let updatedAt = Date.now();
	try {
		updatedAt = Math.trunc(statSync(target.path).mtimeMs);
	} catch {
		/* 取不到 mtime 时退回当前时间，不影响保存成功 */
	}
	return { ok: true, playbook: { id, ...normalized.playbook, updatedAt } };
}

/** 删除一份剧本文件（只删文件，不动工作区目录）。 */
function deletePlaybook(input) {
	if (!isPlainObject(input)) {
		return failStore(PLAYBOOK_STORE_REASONS.INVALID_REQUEST, "删除剧本需要传入 { cwd, id } 对象");
	}
	const { cwd, id } = input;
	if (!isValidPlaybookId(id)) return failStore(PLAYBOOK_STORE_REASONS.INVALID_ID, idError(id));
	const store = inspectStore(cwd);
	if (!store.ok) return store;
	if (!store.exists) {
		return failStore(PLAYBOOK_STORE_REASONS.NOT_FOUND, `找不到剧本：${id}（${join(playbooksDir(cwd), `${id}.md`)}）`);
	}
	const target = resolveTarget(store, id);
	if (!target.ok) return target;
	if (target.stat === undefined) {
		return failStore(PLAYBOOK_STORE_REASONS.NOT_FOUND, `找不到剧本：${id}（${target.path}）`);
	}
	if (!target.stat.isFile()) {
		return failStore(PLAYBOOK_STORE_REASONS.IO_ERROR, `剧本路径不是普通文件，无法删除：${target.path}`);
	}
	try {
		unlinkSync(target.path);
	} catch (error) {
		return failStore(PLAYBOOK_STORE_REASONS.IO_ERROR, `删除剧本 ${id}.md 失败：${errorText(error)}`);
	}
	return { ok: true, id };
}

export {
	PLAYBOOK_FILE_MAX_BYTES,
	PLAYBOOK_STORE_REASONS,
	deletePlaybook,
	listPlaybooks,
	playbooksDir,
	readPlaybook,
	samplePlaybooks,
	savePlaybook,
};
