/**
 * 剧本页与入口的界面侧纯逻辑（#720）。
 *
 * 与 `quick-command-core.js` / `doc-compare-core.js` 同一条分法：表单草稿 ↔ 提交字段、
 * 客户端校验、搜索过滤、摘要文案、运行输入校验都不碰 React / DOM，单测直接 import
 * 这一份。渲染层不能 import daemon 的 `playbook-core.js`（那里有 `node:fs` 与宿主依赖），
 * 所以字段上限与校验口径在这里是**手工镜像** —— 改 daemon 那份时这里要一起改。
 *
 * 客户端校验只负责「即时、就地、可诊断」；真正的判据仍在 daemon（写盘前
 * `normalizePlaybook` 再校验一次）。因此这里的规则刻意与 daemon 同序同措辞：
 * 两处口径不同会让用户看到「界面说可以保存、保存后报错」或反过来。
 */

/** 字段上限：与 daemon `playbook-core.js` 同值。 */
export const PLAYBOOK_NAME_MAX = 60;
export const PLAYBOOK_DESCRIPTION_MAX = 200;
export const PLAYBOOK_INPUT_MAX = 12;
export const PLAYBOOK_INPUT_KEY_MAX = 24;
export const PLAYBOOK_INPUT_LABEL_MAX = 40;
export const PLAYBOOK_INPUT_PLACEHOLDER_MAX = 120;
export const PLAYBOOK_INPUT_VALUE_MAX = 4000;
export const PLAYBOOK_BODY_MAX_CHARS = 20000;
export const PLAYBOOK_ID_MAX = 64;

/** 输入项 key 命名规则：ASCII 标识符，首字符不能是数字。 */
export const PLAYBOOK_INPUT_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** 正文里的变量占位符：`{{key}}`。 */
const PLACEHOLDER_RE = /\{\{([^{}]*)\}\}/g;

/** 一个新的输入项空行。required 缺省为 true，与 daemon 的缺省一致。 */
export function newPlaybookInput() {
	return { key: "", label: "", placeholder: "", required: true, default: "" };
}

/** 新建剧本的空草稿。 */
export function emptyPlaybookDraft() {
	return { id: undefined, name: "", description: "", quick: false, inputs: [], body: "" };
}

function cleanInputRow(input) {
	return {
		key: typeof input?.key === "string" ? input.key : "",
		label: typeof input?.label === "string" ? input.label : "",
		placeholder: typeof input?.placeholder === "string" ? input.placeholder : "",
		required: input?.required !== false,
		default: typeof input?.default === "string" ? input.default : "",
	};
}

/** 工作区剧本 → 编辑表单草稿（深拷贝，避免表单修改污染列表数据）。 */
export function playbookDraftFromPlaybook(playbook) {
	const source = typeof playbook === "object" && playbook !== null ? playbook : {};
	return {
		id: typeof source.id === "string" && source.id !== "" ? source.id : undefined,
		name: typeof source.name === "string" ? source.name : "",
		description: typeof source.description === "string" ? source.description : "",
		quick: source.quick === true,
		inputs: (Array.isArray(source.inputs) ? source.inputs : []).map(cleanInputRow),
		body: typeof source.body === "string" ? source.body : "",
	};
}

/** 内置示例 → 新建表单草稿（不携带 id：由 daemon 按名称派生，重名自动追加编号）。 */
export function playbookDraftFromSample(sample) {
	return { ...playbookDraftFromPlaybook(sample), id: undefined };
}

/** 追加一个输入项（达到上限时原样返回副本）。 */
export function addPlaybookInput(inputs) {
	const list = Array.isArray(inputs) ? inputs : [];
	if (list.length >= PLAYBOOK_INPUT_MAX) return list.slice();
	return [...list, newPlaybookInput()];
}

/** 删除第 index 个输入项（越界 no-op）。 */
export function removePlaybookInput(inputs, index) {
	const list = Array.isArray(inputs) ? inputs : [];
	if (!Number.isInteger(index) || index < 0 || index >= list.length) return list.slice();
	return list.filter((_, i) => i !== index);
}

/** 上移 / 下移第 index 个输入项（delta 为 ±1；越界 no-op）。 */
export function movePlaybookInput(inputs, index, delta) {
	const list = Array.isArray(inputs) ? inputs : [];
	const target = index + delta;
	if (!Number.isInteger(index) || !Number.isInteger(target)) return list.slice();
	if (index < 0 || index >= list.length || target < 0 || target >= list.length) return list.slice();
	const next = list.slice();
	const [item] = next.splice(index, 1);
	next.splice(target, 0, item);
	return next;
}

/** 更新第 index 个输入项的一个或多个字段（越界 no-op）。 */
export function updatePlaybookInput(inputs, index, patch) {
	const list = Array.isArray(inputs) ? inputs : [];
	if (!Number.isInteger(index) || index < 0 || index >= list.length) return list.slice();
	return list.map((row, i) => (i === index ? { ...row, ...patch } : row));
}

/**
 * 名称 → 文件名 slug（只做预览展示；真正落盘时 daemon 还会做撞名判重）。
 * 规则与 daemon `derivePlaybookId` 的前半段一致：保留 Unicode 字母数字，
 * 其余连续字符折叠成 `-`，去首尾连字符，最长 64。
 */
export function playbookSlugFromName(name) {
	const raw = typeof name === "string" ? name.trim() : "";
	let base = raw.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");
	if (base === "") base = "playbook";
	base = Array.from(base).slice(0, PLAYBOOK_ID_MAX).join("").replace(/-+$/g, "");
	return base === "" ? "playbook" : base;
}

/**
 * 校验编辑草稿并转换成提交字段。
 *
 * 返回 `{ ok:true, value, payload }` 或 `{ ok:false, message, errors }`。
 * `errors` 以字段路径为键（`name` / `body` / `quick` / `inputs` / `inputs.<i>.key` …），
 * 界面据此就地显示；`message` 是第一条错误，供表单顶部摘要与读屏播报。
 */
export function validatePlaybookDraft(draft) {
	const source = typeof draft === "object" && draft !== null ? draft : {};
	const errors = {};

	const rawName = typeof source.name === "string" ? source.name.trim() : "";
	if (rawName === "") {
		errors.name = "请填写剧本名称";
	} else if (rawName.length > PLAYBOOK_NAME_MAX) {
		errors.name = `剧本名称最长 ${PLAYBOOK_NAME_MAX} 字（当前 ${rawName.length} 字）`;
	}

	let description = "";
	if (source.description !== undefined && source.description !== null) {
		if (typeof source.description !== "string") {
			errors.description = "剧本描述必须是文本";
		} else {
			description = source.description.trim();
		}
	}
	if (description.length > PLAYBOOK_DESCRIPTION_MAX) {
		errors.description = `剧本描述最长 ${PLAYBOOK_DESCRIPTION_MAX} 字（当前 ${description.length} 字）`;
	}

	const quick = source.quick === true;
	const rawInputs = Array.isArray(source.inputs) ? source.inputs : [];
	if (rawInputs.length > PLAYBOOK_INPUT_MAX) {
		errors.inputs = `最多 ${PLAYBOOK_INPUT_MAX} 个输入项（当前 ${rawInputs.length} 个）`;
	}

	const inputs = [];
	const seenKeys = new Set();
	rawInputs.forEach((raw, index) => {
		const row = typeof raw === "object" && raw !== null ? raw : {};
		const where = `第 ${index + 1} 个输入项`;
		const keyField = `inputs.${index}.key`;
		const labelField = `inputs.${index}.label`;
		const placeholderField = `inputs.${index}.placeholder`;
		const defaultValueField = `inputs.${index}.default`;
		const requiredField = `inputs.${index}.required`;

		const key = typeof row.key === "string" ? row.key.trim() : "";
		if (key === "") {
			errors[keyField] = `${where}缺少 key（变量名）`;
		} else if (key.length > PLAYBOOK_INPUT_KEY_MAX) {
			errors[keyField] = `${where}的 key 最长 ${PLAYBOOK_INPUT_KEY_MAX} 个字符（当前 ${key.length} 个字符）`;
		} else if (!PLAYBOOK_INPUT_KEY_RE.test(key)) {
			errors[keyField] = `${where}的 key 不合法：${JSON.stringify(key)}（只能由英文字母、数字与下划线组成，且不能以数字开头）`;
		} else if (seenKeys.has(key)) {
			errors[keyField] = `输入项 key 重复：${key}`;
		}
		if (key !== "" && PLAYBOOK_INPUT_KEY_RE.test(key)) seenKeys.add(key);

		const labelText = typeof row.label === "string" ? row.label.trim() : "";
		if (labelText === "") {
			errors[labelField] = `${where}${key !== "" ? `（${key}）` : ""}缺少 label（显示名称）`;
		} else if (labelText.length > PLAYBOOK_INPUT_LABEL_MAX) {
			errors[labelField] =
				`${where}（${key}）的 label 最长 ${PLAYBOOK_INPUT_LABEL_MAX} 字（当前 ${labelText.length} 字）`;
		}

		let placeholder = "";
		if (row.placeholder !== undefined && row.placeholder !== null) {
			if (typeof row.placeholder !== "string") {
				errors[placeholderField] = `${where}（${key}）的 placeholder 必须是字符串`;
			} else {
				placeholder = row.placeholder.trim();
			}
		}
		if (placeholder.length > PLAYBOOK_INPUT_PLACEHOLDER_MAX) {
			errors[placeholderField] =
				`${where}（${key}）的 placeholder 最长 ${PLAYBOOK_INPUT_PLACEHOLDER_MAX} 字（当前 ${placeholder.length} 字）`;
		}

		let required = true;
		if (row.required !== undefined && row.required !== null) {
			if (typeof row.required !== "boolean") {
				errors[requiredField] = `${where}（${key}）的 required 必须是布尔值`;
			} else {
				required = row.required;
			}
		}

		let defaultValue = "";
		if (row.default !== undefined && row.default !== null) {
			if (typeof row.default !== "string") {
				errors[defaultValueField] = `${where}（${key}）的 default 必须是字符串`;
			} else {
				defaultValue = row.default.trim();
			}
		}
		if (defaultValue.length > PLAYBOOK_INPUT_VALUE_MAX) {
			errors[defaultValueField] =
				`${where}（${key}）的 default 最长 ${PLAYBOOK_INPUT_VALUE_MAX} 字（当前 ${defaultValue.length} 字）`;
		}

		inputs.push({ key, label: labelText, placeholder, required, default: defaultValue });
	});

	if (typeof source.body !== "string") {
		errors.body = "剧本正文必须是非空文本";
	}
	const body = typeof source.body === "string" ? source.body.trim() : "";
	if (body === "") {
		errors.body = "剧本正文不能为空（需要写明步骤与指令）";
	} else if (body.length > PLAYBOOK_BODY_MAX_CHARS) {
		errors.body = `剧本正文最长 ${PLAYBOOK_BODY_MAX_CHARS} 字符（当前 ${body.length} 字符）`;
	} else {
		for (const match of body.matchAll(PLACEHOLDER_RE)) {
			const key = match[1].trim();
			if (!PLAYBOOK_INPUT_KEY_RE.test(key) || !seenKeys.has(key)) {
				const declared = [...seenKeys].join("、");
				errors.body = `正文里的占位符 {{${key}}} 没有对应的输入项（已声明：${declared === "" ? "无" : declared}）`;
				break;
			}
		}
	}

	if (quick) {
		const requiredKeys = inputs
			.filter((item) => item.required && item.key !== "")
			.map((item) => item.key);
		if (requiredKeys.length > 0) {
			errors.quick = `开启「速令」后不能包含必填输入项：${requiredKeys.join("、")}（请把对应输入项改为非必填，或关闭「速令」）`;
		}
	}

	const messages = Object.values(errors).filter((value) => typeof value === "string" && value !== "");
	if (messages.length > 0) {
		return { ok: false, message: messages[0], errors };
	}

	const value = {
		name: rawName,
		description,
		quick,
		inputs,
		body,
	};
	const id = typeof source.id === "string" ? source.id.trim() : "";
	return { ok: true, value, payload: id === "" ? { ...value } : { id, ...value } };
}

/**
 * 草稿 → `playbookSave` 入参。校验失败返回 `{ ok:false, message, errors }`。
 * 新建不带 `id`（daemon 按名称派生），编辑带原 `id`（覆盖保存）。
 */
export function playbookSubmissionFromDraft(draft) {
	return validatePlaybookDraft(draft);
}

/** 按名称 / 描述 / id / 正文与输入项过滤剧本；空查询返回原列表副本。 */
export function filterPlaybooks(playbooks, query) {
	const list = Array.isArray(playbooks) ? playbooks : [];
	const needle = typeof query === "string" ? query.trim().toLowerCase() : "";
	if (needle === "") return list.slice();
	return list.filter((book) => {
		if (typeof book !== "object" || book === null) return false;
		const fields = [book.name, book.description, book.id, book.body];
		for (const input of Array.isArray(book.inputs) ? book.inputs : []) {
			fields.push(input?.key, input?.label, input?.placeholder);
		}
		return fields.some((value) => typeof value === "string" && value.toLowerCase().includes(needle));
	});
}

/** 输入项数量摘要（卡片 meta 用）。 */
export function playbookInputSummary(playbook) {
	const count = Array.isArray(playbook?.inputs) ? playbook.inputs.length : 0;
	return count === 0 ? "无输入项" : `${count} 个输入项`;
}

/**
 * 是否可用于速令浮窗：`quick === true` 且没有任何必填输入项。
 * 两个条件缺一不可 —— daemon 的 `normalizePlaybook` 也拒绝 quick + 必填，
 * 这里再守一次是为了手动改过的旧文件也不会被放进速令入口。
 */
export function playbookIsQuickEligible(playbook) {
	if (typeof playbook !== "object" || playbook === null) return false;
	if (playbook.quick !== true) return false;
	const inputs = Array.isArray(playbook.inputs) ? playbook.inputs : [];
	return inputs.every((input) => input?.required !== true);
}

/** 从工作区剧本列表里筛出可用于速令浮窗的剧本。 */
export function eligibleQuickPlaybooks(playbooks) {
	const list = Array.isArray(playbooks) ? playbooks : [];
	return list.filter(playbookIsQuickEligible);
}

/** 相对更新时间文案：刚刚 / N 分钟前 / N 小时前 / N 天前 / 日期。 */
export function playbookUpdatedLabel(updatedAt, now = Date.now()) {
	if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt)) return "";
	const current = typeof now === "number" && Number.isFinite(now) ? now : Date.now();
	const diff = Math.max(0, current - updatedAt);
	const minute = 60_000;
	const hour = 60 * minute;
	const day = 24 * hour;
	if (diff < minute) return "刚刚更新";
	if (diff < hour) return `${Math.floor(diff / minute)} 分钟前更新`;
	if (diff < day) return `${Math.floor(diff / hour)} 小时前更新`;
	if (diff < 7 * day) return `${Math.floor(diff / day)} 天前更新`;
	const date = new Date(updatedAt);
	const pad = (value) => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} 更新`;
}

/** 中间省略的长路径（工作区根目录展示；title 里保留全文）。 */
export function formatMiddleEllipsis(value, max = 44) {
	if (typeof value !== "string") return "";
	const limit = typeof max === "number" && Number.isFinite(max) && max >= 4 ? Math.floor(max) : 44;
	const chars = Array.from(value);
	if (chars.length <= limit) return value;
	const headLength = Math.ceil((limit - 1) / 2);
	const tailLength = limit - 1 - headLength;
	return `${chars.slice(0, headLength).join("")}…${chars.slice(-tailLength).join("")}`;
}

/** 运行表单的初始值：按输入项默认值回填。 */
export function initialPlaybookInputValues(playbook) {
	const values = {};
	for (const input of Array.isArray(playbook?.inputs) ? playbook.inputs : []) {
		if (typeof input?.key !== "string" || input.key === "") continue;
		values[input.key] = typeof input.default === "string" ? input.default : "";
	}
	return values;
}

/**
 * 校验运行 / 自动化绑定表单的输入值（与 daemon `validatePlaybookInputs` 同口径）：
 * 去首尾空白、默认值回填、必填缺失、单值超长、多余 key 忽略。
 *
 * @returns {{ ok: true, values: Record<string, string>, errors: Record<string, string> }
 *   | { ok: false, message: string, errors: Record<string, string>, values?: undefined }}
 */
export function validatePlaybookRunValues(playbook, values) {
	const inputs = Array.isArray(playbook?.inputs) ? playbook.inputs : [];
	const source =
		typeof values === "object" && values !== null && !Array.isArray(values) ? values : {};
	const errors = {};
	const normalized = {};
	let firstMessage;

	for (const input of inputs) {
		if (typeof input?.key !== "string" || input.key === "") continue;
		const key = input.key;
		const label = typeof input.label === "string" && input.label !== "" ? input.label : key;
		const hasOwn = Object.prototype.hasOwnProperty.call(source, key);
		const raw = hasOwn ? source[key] : undefined;
		if (raw !== undefined && raw !== null && typeof raw !== "string") {
			const message = `输入「${label}」（${key}）的值必须是文本`;
			errors[key] = errors[key] ?? message;
			firstMessage = firstMessage ?? message;
			continue;
		}
		let value = typeof raw === "string" ? raw.trim() : "";
		if (value === "" && typeof input.default === "string" && input.default.trim() !== "") {
			value = input.default.trim();
		}
		const required = input.required !== false;
		if (value === "" && required) {
			const message = `必填输入「${label}」（${key}）未填写`;
			errors[key] = errors[key] ?? message;
			firstMessage = firstMessage ?? message;
			continue;
		}
		if (value.length > PLAYBOOK_INPUT_VALUE_MAX) {
			const message = `输入「${label}」（${key}）超过 ${PLAYBOOK_INPUT_VALUE_MAX} 字（当前 ${value.length} 字）`;
			errors[key] = errors[key] ?? message;
			firstMessage = firstMessage ?? message;
			continue;
		}
		normalized[key] = value;
	}

	if (firstMessage !== undefined) {
		return { ok: false, reason: "invalid-inputs", message: firstMessage, errors };
	}
	return { ok: true, values: normalized, errors: {} };
}

/** 自动化任务 / 剧本运行记录上的剧本绑定显示文案。 */
export function playbookBindingLabel(playbooks, binding) {
	const id =
		typeof binding === "string"
			? binding
			: typeof binding?.id === "string"
				? binding.id
				: "";
	if (id === "") return undefined;
	if (Array.isArray(playbooks)) {
		const hit = playbooks.find((book) => book?.id === id);
		if (hit !== undefined) {
			const name = typeof hit.name === "string" && hit.name !== "" ? hit.name : id;
			return `剧本：${name}`;
		}
		return `剧本 ${id}（已不存在）`;
	}
	const name =
		typeof binding === "object" && binding !== null && typeof binding.name === "string"
			? binding.name
			: "";
	return name !== "" ? `剧本：${name}` : `剧本 ${id}`;
}

/** 运行失败的兜底文案：优先用 daemon 返回的可读 message，缺失时按 reason 给。 */
export function playbookRunFailureText(result) {
	const message = typeof result?.message === "string" ? result.message.trim() : "";
	if (message !== "") return message;
	const reason = typeof result?.reason === "string" ? result.reason : "";
	switch (reason) {
		case "no-workspace":
			return "还没有选择工作空间，请先选择一个工作区目录后再试。";
		case "no-model":
			return "还没有选择模型，请先到设置里配置 API Key 并选择模型后再试。";
		case "model-unavailable":
			return "选中的模型当前不可用，请到设置里检查 API Key 或重新选择模型后再试。";
		case "catalog-error":
			return "读取模型目录失败，请到设置里检查模型配置后重试。";
		case "not-found":
			return "找不到这个剧本，可能已被删除。";
		case "missing-required":
			return "请填写必填输入项后再运行。";
		case "invalid-inputs":
		case "invalid-values":
			return "输入内容不合法，请检查后重试。";
		default:
			return "运行剧本失败，请稍后重试。";
	}
}
