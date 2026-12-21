/**
 * 工作区剧本（Playbook）的纯逻辑：解析、校验、序列化、插值、组提示词与 id 派生。
 *
 * 本模块**只做题面计算**，不读盘、不碰 Electron、不依赖任何运行态：
 * 文件存储与路径边界在 `playbooks.js`，运行与 IPC 在 `session-files.js`。
 * 拆分理由与 `watch-policy.js` / `hooks.js` 同族 —— 解析与校验规则必须能在
 * 毫秒级单测里钉死，而不是靠真实启动应用去碰。
 *
 * ## 格式
 *
 * `<工作区>/.zerowork/playbooks/<id>.md`：
 *
 * ```markdown
 * ---
 * name: "周报汇总"
 * description: "把本周的工作记录整理成周报"
 * quick: false
 * inputs:
 *   - key: "source"
 *     label: "本周记录"
 *     required: true
 * ---
 * 正文，支持 {{source}} 变量占位。
 * ```
 *
 * ## 为什么统一用 `{ ok, reason, message }`
 *
 * 列表要「单个坏文件不拖垮整个列表」、IPC 要把失败原因原样给界面、自动化运行
 * 失败要在运行记录里写清「为什么」——三条路径都需要**可诊断、可分支**的失败，
 * 而不是一个抛出来就丢栈的异常。`reason` 是稳定的机器判据，`message` 是中文说明。
 *
 * ## 两条刻意的语义
 *
 *  - **插值是单趟的**：输入值里自带的 `{{other}}` 不会被再次替换。否则一个用户
 *    输入的文本片段可以被展开成另一个变量，行为难以预测，还可能把表单外的东西
 *    拼进提示词。
 *  - **多余输入被忽略**：`validatePlaybookInputs` 只保留已声明的 key。界面表单
 *    残留字段不该阻塞一次合法运行，未知 key 也无法进入提示词。
 */
import { parseFrontmatter } from "./experts.js";

/** 一个剧本最多声明多少个输入项。 */
const PLAYBOOK_INPUT_MAX = 12;

/** 剧本名称上限（字符）。 */
const PLAYBOOK_NAME_MAX = 60;

/** 剧本描述上限（字符）。 */
const PLAYBOOK_DESCRIPTION_MAX = 200;

/** 输入项 key 长度上限。 */
const PLAYBOOK_INPUT_KEY_MAX = 24;

/** 输入项 label 长度上限。 */
const PLAYBOOK_INPUT_LABEL_MAX = 40;

/** 输入项 placeholder 长度上限。 */
const PLAYBOOK_INPUT_PLACEHOLDER_MAX = 120;

/** 输入项默认值 / 单次输入值上限（字符）。 */
const PLAYBOOK_INPUT_VALUE_MAX = 4000;

/** 剧本正文上限（字符）。 */
const PLAYBOOK_BODY_MAX_CHARS = 20000;

/** 剧本 id 长度上限。 */
const PLAYBOOK_ID_MAX = 64;

/** id 只允许 Unicode 字母、数字与连字符（`.` 与路径分隔符一律禁止）。 */
const PLAYBOOK_ID_RE = /^[\p{L}\p{N}-]{1,64}$/u;

/** 输入项 key 的命名规则：ASCII 标识符，首字符不能是数字。 */
const PLAYBOOK_INPUT_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** 正文里的变量占位符：`{{key}}`（允许 key 两侧有空白）。 */
const PLAYBOOK_PLACEHOLDER_RE = /\{\{([^{}]*)\}\}/g;

/** 所有失败 reason 的集中清单。 */
const PLAYBOOK_REASONS = Object.freeze({
	INVALID_FRONTMATTER: "invalid-frontmatter",
	MISSING_NAME: "missing-name",
	INVALID_DESCRIPTION: "invalid-description",
	INVALID_QUICK: "invalid-quick",
	INVALID_INPUTS: "invalid-inputs",
	INVALID_KEY: "invalid-key",
	DUPLICATE_KEY: "duplicate-key",
	UNKNOWN_PLACEHOLDER: "unknown-placeholder",
	BODY_EMPTY: "body-empty",
	BODY_TOO_LONG: "body-too-long",
	TOO_LONG: "too-long",
	QUICK_WITH_REQUIRED_INPUTS: "quick-with-required-inputs",
	MISSING_REQUIRED: "missing-required",
	INVALID_VALUES: "invalid-values",
	INVALID_BODY: "invalid-body",
});

function isPlainObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error) {
	return error instanceof Error ? error.message : String(error);
}

function withLabel(label, detail) {
	return typeof label === "string" && label !== "" ? `${label}：${detail}` : detail;
}

function fail(reason, detail, label = "") {
	return { ok: false, reason, message: withLabel(label, detail) };
}

/** id 是否合法（长度、字符集、路径安全）。 */
function isValidPlaybookId(id) {
	if (typeof id !== "string") return false;
	if (id.length === 0 || id.length > PLAYBOOK_ID_MAX) return false;
	if (!PLAYBOOK_ID_RE.test(id)) return false;
	return true;
}

/**
 * 校验并规范化一份剧本**内容**（不含 id，也不读写磁盘）。
 *
 * 读写两侧共用这一份规则：`parsePlaybook` 解析文件后调用它，`savePlaybook`
 * 保存表单输入前调用它 —— 避免出现「能保存、读不回来」的两套口径。
 *
 * @param {unknown} input
 * @param {string} [label] 诊断前缀（文件名 /「剧本」）
 * @returns {{ok: true, playbook: object} | {ok: false, reason: string, message: string}}
 */
function normalizePlaybook(input, label = "") {
	if (!isPlainObject(input)) {
		return fail(PLAYBOOK_REASONS.INVALID_FRONTMATTER, "剧本内容必须是对象", label);
	}

	const rawName = input.name;
	const name = typeof rawName === "string" ? rawName.trim() : "";
	if (name === "") {
		return fail(PLAYBOOK_REASONS.MISSING_NAME, "缺少剧本名称 name（必须是非空字符串）", label);
	}
	if (name.length > PLAYBOOK_NAME_MAX) {
		return fail(
			PLAYBOOK_REASONS.TOO_LONG,
			`剧本名称 name 最长 ${PLAYBOOK_NAME_MAX} 字（当前 ${name.length} 字）`,
			label,
		);
	}

	let description = "";
	if (input.description !== undefined && input.description !== null) {
		if (typeof input.description !== "string") {
			return fail(PLAYBOOK_REASONS.INVALID_DESCRIPTION, "剧本描述 description 必须是字符串", label);
		}
		description = input.description.trim();
	}
	if (description.length > PLAYBOOK_DESCRIPTION_MAX) {
		return fail(
			PLAYBOOK_REASONS.TOO_LONG,
			`剧本描述 description 最长 ${PLAYBOOK_DESCRIPTION_MAX} 字（当前 ${description.length} 字）`,
			label,
		);
	}

	let quick = false;
	if (input.quick !== undefined && input.quick !== null) {
		if (typeof input.quick !== "boolean") {
			return fail(
				PLAYBOOK_REASONS.INVALID_QUICK,
				`quick 必须是布尔值 true / false（实际是 ${JSON.stringify(input.quick)}）`,
				label,
			);
		}
		quick = input.quick;
	}

	const rawInputs = input.inputs;
	if (rawInputs !== undefined && rawInputs !== null && !Array.isArray(rawInputs)) {
		return fail(PLAYBOOK_REASONS.INVALID_INPUTS, "inputs 必须是输入项数组", label);
	}
	const inputList = Array.isArray(rawInputs) ? rawInputs : [];
	if (inputList.length > PLAYBOOK_INPUT_MAX) {
		return fail(
			PLAYBOOK_REASONS.INVALID_INPUTS,
			`inputs 最多 ${PLAYBOOK_INPUT_MAX} 项（当前 ${inputList.length} 项）`,
			label,
		);
	}

	const inputs = [];
	const seenKeys = new Set();
	for (const [index, raw] of inputList.entries()) {
		const where = `第 ${index + 1} 个输入项`;
		if (!isPlainObject(raw)) {
			return fail(PLAYBOOK_REASONS.INVALID_INPUTS, `${where}必须是对象`, label);
		}
		const key = typeof raw.key === "string" ? raw.key.trim() : "";
		if (key === "") {
			return fail(PLAYBOOK_REASONS.INVALID_KEY, `${where}缺少 key（变量名）`, label);
		}
		if (key.length > PLAYBOOK_INPUT_KEY_MAX) {
			return fail(
				PLAYBOOK_REASONS.TOO_LONG,
				`${where}的 key 最长 ${PLAYBOOK_INPUT_KEY_MAX} 个字符（当前 ${key.length} 个字符）`,
				label,
			);
		}
		if (!PLAYBOOK_INPUT_KEY_RE.test(key)) {
			return fail(
				PLAYBOOK_REASONS.INVALID_KEY,
				`${where}的 key 不合法：${JSON.stringify(key)}（只能由英文字母、数字与下划线组成，且不能以数字开头）`,
				label,
			);
		}
		if (seenKeys.has(key)) {
			return fail(PLAYBOOK_REASONS.DUPLICATE_KEY, `输入项 key 重复：${key}`, label);
		}
		seenKeys.add(key);

		const labelText = typeof raw.label === "string" ? raw.label.trim() : "";
		if (labelText === "") {
			return fail(PLAYBOOK_REASONS.INVALID_INPUTS, `${where}（${key}）缺少 label（显示名称）`, label);
		}
		if (labelText.length > PLAYBOOK_INPUT_LABEL_MAX) {
			return fail(
				PLAYBOOK_REASONS.TOO_LONG,
				`${where}（${key}）的 label 最长 ${PLAYBOOK_INPUT_LABEL_MAX} 字（当前 ${labelText.length} 字）`,
				label,
			);
		}

		let placeholder = "";
		if (raw.placeholder !== undefined && raw.placeholder !== null) {
			if (typeof raw.placeholder !== "string") {
				return fail(PLAYBOOK_REASONS.INVALID_INPUTS, `${where}（${key}）的 placeholder 必须是字符串`, label);
			}
			placeholder = raw.placeholder.trim();
		}
		if (placeholder.length > PLAYBOOK_INPUT_PLACEHOLDER_MAX) {
			return fail(
				PLAYBOOK_REASONS.TOO_LONG,
				`${where}（${key}）的 placeholder 最长 ${PLAYBOOK_INPUT_PLACEHOLDER_MAX} 字（当前 ${placeholder.length} 字）`,
				label,
			);
		}

		let required = true;
		if (raw.required !== undefined && raw.required !== null) {
			if (typeof raw.required !== "boolean") {
				return fail(PLAYBOOK_REASONS.INVALID_INPUTS, `${where}（${key}）的 required 必须是布尔值`, label);
			}
			required = raw.required;
		}

		let defaultValue = "";
		if (raw.default !== undefined && raw.default !== null) {
			if (typeof raw.default !== "string") {
				return fail(PLAYBOOK_REASONS.INVALID_INPUTS, `${where}（${key}）的 default 必须是字符串`, label);
			}
			defaultValue = raw.default.trim();
		}
		if (defaultValue.length > PLAYBOOK_INPUT_VALUE_MAX) {
			return fail(
				PLAYBOOK_REASONS.TOO_LONG,
				`${where}（${key}）的 default 最长 ${PLAYBOOK_INPUT_VALUE_MAX} 字（当前 ${defaultValue.length} 字）`,
				label,
			);
		}

		inputs.push({ key, label: labelText, placeholder, required, default: defaultValue });
	}

	if (typeof input.body !== "string") {
		return fail(PLAYBOOK_REASONS.BODY_EMPTY, "剧本正文 body 必须是非空字符串", label);
	}
	const body = input.body.trim();
	if (body === "") {
		return fail(PLAYBOOK_REASONS.BODY_EMPTY, "剧本正文不能为空（需要写明步骤与指令）", label);
	}
	if (body.length > PLAYBOOK_BODY_MAX_CHARS) {
		return fail(
			PLAYBOOK_REASONS.BODY_TOO_LONG,
			`剧本正文最长 ${PLAYBOOK_BODY_MAX_CHARS} 字符（当前 ${body.length} 字符）`,
			label,
		);
	}

	for (const match of body.matchAll(PLAYBOOK_PLACEHOLDER_RE)) {
		const key = match[1].trim();
		if (!PLAYBOOK_INPUT_KEY_RE.test(key) || !seenKeys.has(key)) {
			const declared = [...seenKeys].join("、");
			return fail(
				PLAYBOOK_REASONS.UNKNOWN_PLACEHOLDER,
				`正文里的占位符 {{${key}}} 没有对应的输入项（已声明：${declared === "" ? "无" : declared}）`,
				label,
			);
		}
	}

	if (quick) {
		const requiredKeys = inputs.filter((item) => item.required).map((item) => item.key);
		if (requiredKeys.length > 0) {
			return fail(
				PLAYBOOK_REASONS.QUICK_WITH_REQUIRED_INPUTS,
				`quick 剧本不能包含必填输入项：${requiredKeys.join("、")}（quick 用于无必填输入的一次性运行，请把 required 改为 false 或关闭 quick）`,
				label,
			);
		}
	}

	return {
		ok: true,
		playbook: { name, description, quick, inputs, body },
	};
}

/**
 * 解析一份剧本 Markdown。
 *
 * 缺 frontmatter、YAML 语法错、字段非法、占位符未声明都会返回可诊断的失败，
 * 不抛错、不静默丢字段。`label` 只用于错误文案（通常是文件名）。
 */
function parsePlaybook(raw, label = "") {
	const displayLabel = label === "" ? "剧本" : label;
	if (typeof raw !== "string") {
		return fail(PLAYBOOK_REASONS.INVALID_FRONTMATTER, "剧本内容必须是文本", label);
	}
	const text = raw.replace(/\r\n/g, "\n").replace(/^\uFEFF/, "");
	if (!text.startsWith("---\n")) {
		return fail(
			PLAYBOOK_REASONS.INVALID_FRONTMATTER,
			"缺少 YAML frontmatter（文件必须以 --- 开头，并包含 name、inputs 等字段）",
			label,
		);
	}
	let doc;
	try {
		doc = parseFrontmatter(raw, displayLabel);
	} catch (error) {
		// experts.parseFrontmatter 的错误文案已经带上 displayLabel 与行号，不再重复加前缀。
		return { ok: false, reason: PLAYBOOK_REASONS.INVALID_FRONTMATTER, message: errorText(error) };
	}
	return normalizePlaybook(
		{
			name: doc.frontmatter.name,
			description: doc.frontmatter.description,
			quick: doc.frontmatter.quick,
			inputs: doc.frontmatter.inputs,
			body: doc.body,
		},
		label,
	);
}

/**
 * 把剧本序列化成规范 Markdown。
 *
 * 所有字符串字段用 `JSON.stringify` 写进 YAML 双引号 —— 比手写转义可靠，
 * 换行、双引号、冒号都能被 `parseFrontmatter` 原样读回。字段非法时抛错
 * （`reason` 挂在 error 上），因为序列化一个非法剧本只会写出下一份读不回来的文件。
 */
function serializePlaybook(playbook) {
	const normalized = normalizePlaybook(playbook);
	if (!normalized.ok) {
		const error = new Error(normalized.message);
		error.reason = normalized.reason;
		throw error;
	}
	const value = normalized.playbook;
	const lines = [
		`name: ${JSON.stringify(value.name)}`,
		`description: ${JSON.stringify(value.description)}`,
		`quick: ${value.quick}`,
	];
	if (value.inputs.length === 0) {
		lines.push("inputs: []");
	} else {
		lines.push("inputs:");
		for (const input of value.inputs) {
			lines.push(`  - key: ${JSON.stringify(input.key)}`);
			lines.push(`    label: ${JSON.stringify(input.label)}`);
			if (input.placeholder !== "") {
				lines.push(`    placeholder: ${JSON.stringify(input.placeholder)}`);
			}
			lines.push(`    required: ${input.required}`);
			if (input.default !== "") {
				lines.push(`    default: ${JSON.stringify(input.default)}`);
			}
		}
	}
	return `---\n${lines.join("\n")}\n---\n${value.body}\n`;
}

/**
 * 由剧本名称派生文件名 id：保留 Unicode 字母/数字（中文保留），其余连续字符
 * 折叠成 `-`，长度不超过 `PLAYBOOK_ID_MAX`；与已有 id 撞名时追加 `-2`、`-3`…
 *
 * 大小写不敏感地判重：Windows / macOS 的默认文件系统不区分大小写，
 * `Report` 与 `report` 在磁盘上是同一个文件。
 */
function derivePlaybookId(name, existingIds = []) {
	const raw = typeof name === "string" ? name.trim() : "";
	let base = raw.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");
	if (base === "") base = "playbook";
	base = Array.from(base).slice(0, PLAYBOOK_ID_MAX).join("").replace(/-+$/g, "");
	if (base === "") base = "playbook";

	const taken = new Set(
		(Array.isArray(existingIds) ? existingIds : [])
			.filter((entry) => typeof entry === "string" && entry !== "")
			.map((entry) => entry.toLowerCase()),
	);
	if (!taken.has(base.toLowerCase())) return base;

	for (let suffix = 2; suffix < 100000; suffix += 1) {
		const tail = `-${suffix}`;
		const head = Array.from(base)
			.slice(0, Math.max(1, PLAYBOOK_ID_MAX - tail.length))
			.join("")
			.replace(/-+$/g, "");
		const candidate = `${head === "" ? "playbook" : head}${tail}`;
		if (!taken.has(candidate.toLowerCase())) return candidate;
	}
	return `${base.slice(0, PLAYBOOK_ID_MAX - 8)}-${Date.now().toString(36)}`.slice(0, PLAYBOOK_ID_MAX);
}

/**
 * 单趟替换正文里的 `{{key}}`。
 *
 * 输入值里若含 `{{...}}`，会被原样插入而**不会**再走一遍替换（`String.replace`
 * 只扫原文一次，回调返回的文本不再被匹配）。未知占位符 / 非字符串值返回失败，
 * 不把 `{{key}}` 留在提示词里默认模型能看懂。
 */
function interpolatePlaybook(body, values) {
	if (typeof body !== "string") {
		return { ok: false, reason: PLAYBOOK_REASONS.INVALID_BODY, message: "剧本正文必须是文本" };
	}
	const source = isPlainObject(values) ? values : {};
	const entries = new Map(Object.entries(source));
	let failure;
	const text = body.replace(PLAYBOOK_PLACEHOLDER_RE, (full, rawKey) => {
		const key = rawKey.trim();
		if (!PLAYBOOK_INPUT_KEY_RE.test(key)) {
			failure ??= {
				reason: PLAYBOOK_REASONS.UNKNOWN_PLACEHOLDER,
				message: `占位符 {{${key}}} 不是合法的输入项 key`,
			};
			return full;
		}
		if (!entries.has(key)) {
			failure ??= {
				reason: PLAYBOOK_REASONS.UNKNOWN_PLACEHOLDER,
				message: `占位符 {{${key}}} 没有对应的输入值`,
			};
			return full;
		}
		const value = entries.get(key);
		if (typeof value !== "string") {
			failure ??= {
				reason: PLAYBOOK_REASONS.INVALID_VALUES,
				message: `输入项 ${key} 的值必须是字符串`,
			};
			return full;
		}
		return value;
	});
	if (failure !== undefined) return { ok: false, reason: failure.reason, message: failure.message };
	return { ok: true, text };
}

/**
 * 按输入项定义校验表单值：去首尾空白、必填缺失、默认值回填、单值超长。
 *
 * 多余 key **忽略而不报错**（表单残留字段不该阻塞运行）；返回值只含已声明 key。
 * 传入 `null` / `undefined` 值按「未填」处理。
 */
function validatePlaybookInputs(playbook, values) {
	if (!isPlainObject(playbook) || !Array.isArray(playbook.inputs)) {
		return { ok: false, reason: PLAYBOOK_REASONS.INVALID_INPUTS, message: "剧本缺少 inputs 定义，无法校验输入" };
	}
	const source = isPlainObject(values) ? values : {};
	const result = [];
	for (const input of playbook.inputs) {
		if (!isPlainObject(input) || typeof input.key !== "string") {
			return { ok: false, reason: PLAYBOOK_REASONS.INVALID_INPUTS, message: "剧本输入项定义不完整（缺少 key）" };
		}
		const key = input.key;
		const label = typeof input.label === "string" && input.label !== "" ? input.label : key;
		const hasOwn = Object.prototype.hasOwnProperty.call(source, key);
		const raw = hasOwn ? source[key] : undefined;
		if (raw !== undefined && raw !== null && typeof raw !== "string") {
			return {
				ok: false,
				reason: PLAYBOOK_REASONS.INVALID_VALUES,
				message: `输入「${label}」（${key}）的值必须是文本`,
			};
		}
		let value = typeof raw === "string" ? raw.trim() : "";
		if (value === "" && typeof input.default === "string" && input.default.trim() !== "") {
			value = input.default.trim();
		}
		const required = input.required !== false;
		if (value === "" && required) {
			return {
				ok: false,
				reason: PLAYBOOK_REASONS.MISSING_REQUIRED,
				message: `必填输入「${label}」（${key}）未填写`,
			};
		}
		if (value.length > PLAYBOOK_INPUT_VALUE_MAX) {
			return {
				ok: false,
				reason: PLAYBOOK_REASONS.TOO_LONG,
				message: `输入「${label}」（${key}）超过 ${PLAYBOOK_INPUT_VALUE_MAX} 字（当前 ${value.length} 字）`,
			};
		}
		result.push([key, value]);
	}
	return { ok: true, values: Object.fromEntries(result) };
}

/**
 * 把剧本与已校验的输入组装成完整提示词：剧本名、描述、已填输入、插值后的正文。
 *
 * 输入值只在 `interpolatePlaybook` 的单趟替换里出现一次，其余部分原样拼接 ——
 * 输入里的 `{{...}}` 不会被二次展开。
 */
function composePlaybookPrompt(playbook, values) {
	if (!isPlainObject(playbook) || typeof playbook.name !== "string" || typeof playbook.body !== "string") {
		return { ok: false, reason: PLAYBOOK_REASONS.INVALID_FRONTMATTER, message: "剧本内容不完整，无法组装提示词" };
	}
	const checked = validatePlaybookInputs(playbook, values);
	if (!checked.ok) return checked;
	const interpolated = interpolatePlaybook(playbook.body, checked.values);
	if (!interpolated.ok) return interpolated;

	const parts = [`# 剧本：${playbook.name}`];
	const description = typeof playbook.description === "string" ? playbook.description.trim() : "";
	if (description !== "") parts.push("", description);

	const filled = [];
	for (const input of playbook.inputs) {
		const value = checked.values[input.key];
		if (typeof value === "string" && value !== "") {
			const label = typeof input.label === "string" && input.label !== "" ? input.label : input.key;
			filled.push(`- ${label}：${value}`);
		}
	}
	if (filled.length > 0) parts.push("", "## 输入", ...filled);
	parts.push("", "## 步骤", interpolated.text);
	return { ok: true, prompt: parts.join("\n") };
}

export {
	PLAYBOOK_BODY_MAX_CHARS,
	PLAYBOOK_DESCRIPTION_MAX,
	PLAYBOOK_ID_MAX,
	PLAYBOOK_ID_RE,
	PLAYBOOK_INPUT_KEY_MAX,
	PLAYBOOK_INPUT_KEY_RE,
	PLAYBOOK_INPUT_LABEL_MAX,
	PLAYBOOK_INPUT_MAX,
	PLAYBOOK_INPUT_PLACEHOLDER_MAX,
	PLAYBOOK_INPUT_VALUE_MAX,
	PLAYBOOK_NAME_MAX,
	PLAYBOOK_REASONS,
	composePlaybookPrompt,
	derivePlaybookId,
	interpolatePlaybook,
	isValidPlaybookId,
	normalizePlaybook,
	parsePlaybook,
	serializePlaybook,
	validatePlaybookInputs,
};
