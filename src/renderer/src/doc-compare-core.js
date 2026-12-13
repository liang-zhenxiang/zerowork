/**
 * 「文档对照台」的纯逻辑（#667）：来源标签、文件过滤、变更导航、统计文案、
 * 相同段落折叠、失败文案。
 *
 * 与 `knowledge-core.js` / `report-composer-core.js` 同一分工：判断放在这里，
 * 视图只负责摆位置。这一屏最容易错的三类判断 —— 「上一处/下一处跳到了哪一行」
 * 「统计数字与引擎是否同一口径」「相同段落折叠会不会把变更行也藏起来」——
 * 在界面上都只表现为「看起来差不多」，只有纯函数测得出来。
 */

/** 来源找不到时的兜底标签。 */
const SOURCE_FALLBACK_LABEL = "未选择";

/**
 * 来源的展示名。
 *
 * 文件来源的 `name` 由 daemon 清单给出（`basename`）；版本来源的 `name` 是
 * 快照对应文件的文件名。两者都缺时退回 `path` / 兜底文案 —— 界面上永远不该
 * 出现 `undefined`。
 */
function sourceLabel(source, fallback = SOURCE_FALLBACK_LABEL) {
	if (source === null || typeof source !== "object") return fallback;
	if (source.kind === "file") {
		if (typeof source.name === "string" && source.name !== "") return source.name;
		if (typeof source.path === "string" && source.path !== "") return source.path;
		return fallback;
	}
	if (source.kind === "version") {
		if (typeof source.name === "string" && source.name !== "") return source.name;
		return "版本快照";
	}
	return fallback;
}

/**
 * 来源的稳定键：用来判断「左右两侧是不是同一条来源」。
 *
 * 文件来源按路径、版本来源按 `key + versionId` —— 同一个文件的不同版本是两条
 * 不同的来源，否则预填时「两边都选了同一份文档」会被误认为重复。
 */
function sourceKey(source) {
	if (source === null || typeof source !== "object") return "";
	if (source.kind === "file") return `file:${typeof source.path === "string" ? source.path : ""}`;
	if (source.kind === "version") {
		const key = typeof source.key === "string" ? source.key : "";
		const versionId = typeof source.versionId === "string" ? source.versionId : "";
		return `version:${key}:${versionId}`;
	}
	return "";
}

/**
 * 按关键词过滤工作区文件（大小写不敏感子串，路径也参与）。
 *
 * 关键词 trim 后为空 = 不过滤；始终返回新数组，调用方可以直接 setState。
 */
function filterFiles(files, keyword) {
	const list = Array.isArray(files) ? files : [];
	const query = typeof keyword === "string" ? keyword.trim().toLowerCase() : "";
	if (query === "") return list.slice();
	return list.filter((file) => {
		if (file === null || typeof file !== "object") return false;
		const name = typeof file.name === "string" ? file.name : "";
		const path = typeof file.path === "string" ? file.path : "";
		return name.toLowerCase().includes(query) || path.toLowerCase().includes(query);
	});
}

/** 变更行的行下标（`equal` 之外的三态；未知 kind 不算变更）。 */
function changeRows(rows) {
	const list = Array.isArray(rows) ? rows : [];
	const indices = [];
	for (let index = 0; index < list.length; index += 1) {
		const row = list[index];
		if (row === null || typeof row !== "object") continue;
		if (row.kind === "insert" || row.kind === "delete" || row.kind === "change") indices.push(index);
	}
	return indices;
}

/**
 * 从 `current` 出发找相邻的变更行。
 *
 * - 没有变更行 → `-1`（界面据此禁用导航按钮）；
 * - `current` 不在变更行上（含初值 `-1`）→ 向后取第一条、向前取最后一条；
 * - 到达两端 → **循环**（「下一处」在最后一处之后回到第一处）。这比在末尾
 *   变灰更符合「翻一遍看看」的用法，也不会让用户以为导航坏了。
 */
function nextChangeIndex(rows, current, delta) {
	const indices = changeRows(rows);
	if (indices.length === 0) return -1;
	const step = delta < 0 ? -1 : 1;
	if (!Number.isInteger(current) || current < 0) {
		return step > 0 ? indices[0] : indices[indices.length - 1];
	}
	const position = indices.indexOf(current);
	if (position === -1) {
		if (step > 0) {
			const after = indices.find((index) => index > current);
			return after === undefined ? indices[0] : after;
		}
		const before = indices.filter((index) => index < current);
		return before.length > 0 ? before[before.length - 1] : indices[indices.length - 1];
	}
	return indices[(position + step + indices.length) % indices.length];
}

function countOf(value) {
	return Number.isInteger(value) && value >= 0 ? value : 0;
}

/**
 * 统计文案：`+新增 −删除 ~改写`。
 *
 * 数字与引擎的 `stats` 逐字段对应，不在这里重算 —— 重算就会出现「导航计数
 * 与统计对不上」那类只有用户能发现的偏差。减号用 U+2212（与审阅台的 `+N −M`
 * 同一字形，不用 ASCII 连字符）。
 */
function statsText(stats) {
	const added = countOf(stats?.added);
	const removed = countOf(stats?.removed);
	const changed = countOf(stats?.changed);
	return `+${added} −${removed} ~${changed}`;
}

/**
 * 折叠「藏得住」的最少行数。
 *
 * 只藏 1–3 行时折叠条本身与那几行一样高，还会打断阅读 —— 不值得。因此
 * `hidden < MIN_HIDDEN` 的相同段原样展开。
 */
const MIN_HIDDEN = 4;

/**
 * 把无变更的长相同段落折叠成一条「⋯ 相同 N 行」。
 *
 * 返回项：
 *   `{ type: "rows", rows: [{ row, index }] }` —— 正常渲染的行（`index` 是
 *     在原数组里的下标，变更导航与 `data-dc-row` 都用它）；
 *   `{ type: "collapsed", rows: [{ row, index }], hidden }` —— 被折叠的行，
 *     `rows` 一并带出，界面「展开」时不必再算一次。
 *
 * **变更行永远不会进折叠段**：折叠只发生在 `equal` 连续段上，而导航目标都是
 * 非 equal 行 —— 这条性质让「跳转前先展开」这一步可以完全省掉。
 */
function collapseEqualRuns(rows, options = {}) {
	const list = Array.isArray(rows) ? rows : [];
	const keep = Number.isInteger(options.keep) && options.keep >= 0 ? options.keep : 3;
	const items = [];
	let index = 0;
	while (index < list.length) {
		const row = list[index];
		const isEqual = row !== null && typeof row === "object" && row.kind === "equal";
		let end = index + 1;
		if (isEqual) {
			while (end < list.length) {
				const next = list[end];
				if (next === null || typeof next !== "object" || next.kind !== "equal") break;
				end += 1;
			}
		}
		const length = end - index;
		const toEntry = (offset) => ({ row: list[offset], index: offset });
		if (!isEqual) {
			items.push({ type: "rows", rows: [toEntry(index)] });
		} else if (length - keep < MIN_HIDDEN) {
			const entries = [];
			for (let offset = index; offset < end; offset += 1) entries.push(toEntry(offset));
			items.push({ type: "rows", rows: entries });
		} else {
			const head = [];
			for (let offset = index; offset < index + keep; offset += 1) head.push(toEntry(offset));
			const hidden = [];
			for (let offset = index + keep; offset < end; offset += 1) hidden.push(toEntry(offset));
			if (head.length > 0) items.push({ type: "rows", rows: head });
			items.push({ type: "collapsed", rows: hidden, hidden: hidden.length });
		}
		index = end;
	}
	return items;
}

/**
 * 引擎失败 reason（闭集）→ 可诊断的中文文案。
 *
 * reason 是契约（`doc-compare.js` 的 FAILURE_REASONS），文案在这里集中维护：
 * 视图不解析 `message`，也不为每种失败各写一遍。未知 reason 走兜底 —— 引擎
 * 新增 reason 时界面至少还是中文，不会漏出英文枚举名。
 */
const FAILURE_TEXTS = Object.freeze({
	"invalid-source": "来源信息不完整，请重新选择两边的文档。",
	"outside-workspace": "文件不在当前工作区内，无法对照。",
	symlink: "路径里包含符号链接，出于安全考虑已拒绝。",
	missing: "文件不存在（可能已被移动或删除）。",
	unsupported: "这个格式不支持对照。支持：.md / .txt / .docx。",
	"too-large": "文件超过对照的体积上限，请换一份小一点的文档。",
	encrypted: "文档已加密，无法读取内容。",
	corrupt: "文档解析失败，文件可能已损坏。",
	"extract-failed": "读取文档内容失败。",
	"version-missing": "这一版历史快照已经不在（可能被清理了），请换一版。",
});

function compareFailureText(reason, message) {
	const base = typeof FAILURE_TEXTS[reason] === "string" ? FAILURE_TEXTS[reason] : "对照失败。";
	const detail = typeof message === "string" && message.trim() !== "" ? `（${message.trim()}）` : "";
	return `${base}${detail}`;
}

/* ══ AI 变更说明（#668） ═══════════════════════════════════════════════ */

const HUNK_ID_RE = /^h(\d+)$/u;

/**
 * `hunkId` → 差异块序号（`h0` → 0）。非法值返回 `-1`。
 *
 * 序号不是行下标：对照台的完整 `rows` 里还有 equal 行，而 hunkId 是按
 * **非 equal 行**顺序分配的。视图用 `changeRows(rows)[序号]` 换成行下标。
 */
function hunkIndex(hunkId) {
	if (typeof hunkId !== "string") return -1;
	const match = HUNK_ID_RE.exec(hunkId);
	if (match === null) return -1;
	const value = Number.parseInt(match[1], 10);
	return Number.isInteger(value) && value >= 0 ? value : -1;
}

/** 「让 AI 解释」的提示词：先读差异，再保存带逐字引用的说明。 */
function buildExplainPrompt(compareId) {
	return [
		"请为下面这次文档对照写一段「变更说明」。",
		`对照 id：${String(compareId ?? "").trim()}`,
		"步骤：先调用 doc_compare_read 读取差异块；再调用 doc_compare_explain 保存说明与引用。",
		"要求：只解释有实质意义的改动；每条结论至少一条引用；引用必须是该差异块该侧原文的连续片段，不得改写、拼接或翻译；没有把握就少写。",
	].join("\n");
}

const ZERO_WIDTH_RE_GLOBAL = /[\u200B-\u200D\uFEFF]/gu;

/** 与 `daemon/report-evidence.js` 的 normalizeQuote 同一口径（渲染层不能 import 主进程模块）。 */
function normalizeForMatch(text) {
	if (typeof text !== "string") return "";
	return text
		.normalize("NFKC")
		.replace(/\r\n?/gu, "\n")
		.replace(ZERO_WIDTH_RE_GLOBAL, "")
		.replace(/\s+/gu, " ")
		.trim();
}

/**
 * 规范化文本并记录「每个规范化字符来自原文的哪一段」。
 *
 * 引文核验用的是规范化后的比较（空白折叠 / 全角折半角），而高亮要落在**原文**
 * 上。只做 `raw.indexOf(quote)` 在引文与原文空白不同时就找不到；这里逐码位
 * 规范化并把每个输出字符映射回原始区间，找到引文后就能精确切出原文。
 */
function buildNormalizedMap(raw) {
	const starts = [];
	const ends = [];
	let normalized = "";
	const push = (text, start, end) => {
		const value = text.normalize("NFKC").replace(ZERO_WIDTH_RE_GLOBAL, "");
		for (const char of value) {
			normalized += char;
			starts.push(start);
			ends.push(end);
		}
	};
	let index = 0;
	while (index < raw.length) {
		const codePoint = raw.codePointAt(index);
		const char = String.fromCodePoint(codePoint);
		const next = index + char.length;
		if (char === "\r") {
			const end = raw[index + 1] === "\n" ? index + 2 : next;
			push("\n", index, end);
			index = end;
			continue;
		}
		if (/\s/u.test(char)) {
			let end = next;
			while (end < raw.length) {
				const following = String.fromCodePoint(raw.codePointAt(end));
				if (!/\s/u.test(following)) break;
				end += following.length;
			}
			push(" ", index, end);
			index = end;
			continue;
		}
		push(char, index, next);
		index = next;
	}
	let start = 0;
	let stop = normalized.length;
	while (start < stop && normalized[start] === " ") start += 1;
	while (stop > start && normalized[stop - 1] === " ") stop -= 1;
	return {
		text: normalized.slice(start, stop),
		starts: starts.slice(start, stop),
		ends: ends.slice(start, stop),
	};
}

/**
 * 在某一侧的 segments 里高亮引文。
 *
 * 返回**新的** segments（`{ text, kind, highlighted }`），不修改入参：
 * 视图据此用 `<mark>` 包住命中的片段，**禁止 innerHTML**。找不到（引文与
 * 规范化后的原文不符）时原样返回、全部 `highlighted:false` —— 高亮失败
 * 不是错误，只是没有落点。
 */
function highlightSegments(segments, quote) {
	const list = Array.isArray(segments) ? segments : [];
	const plain = list.map((segment) => ({
		text: segment !== null && typeof segment === "object" && typeof segment.text === "string" ? segment.text : "",
		kind: segment !== null && typeof segment === "object" && typeof segment.kind === "string" ? segment.kind : "same",
		highlighted: false,
	}));
	const needle = normalizeForMatch(quote);
	if (needle === "") return plain;
	const raw = plain.map((segment) => segment.text).join("");
	const map = buildNormalizedMap(raw);
	const at = map.text.indexOf(needle);
	if (at === -1) return plain;
	const rawStart = map.starts[at];
	const rawEnd = map.ends[at + needle.length - 1];
	if (!Number.isInteger(rawStart) || !Number.isInteger(rawEnd) || rawEnd <= rawStart) return plain;

	const result = [];
	let offset = 0;
	for (const segment of plain) {
		const segmentStart = offset;
		const segmentEnd = offset + segment.text.length;
		offset = segmentEnd;
		if (segmentEnd <= rawStart || segmentStart >= rawEnd) {
			result.push({ ...segment });
			continue;
		}
		const localStart = Math.max(rawStart - segmentStart, 0);
		const localEnd = Math.min(rawEnd - segmentStart, segment.text.length);
		if (localStart > 0) {
			result.push({ text: segment.text.slice(0, localStart), kind: segment.kind, highlighted: false });
		}
		result.push({ text: segment.text.slice(localStart, localEnd), kind: segment.kind, highlighted: true });
		if (localEnd < segment.text.length) {
			result.push({ text: segment.text.slice(localEnd), kind: segment.kind, highlighted: false });
		}
	}
	return result;
}

export {
	FAILURE_TEXTS,
	MIN_HIDDEN,
	SOURCE_FALLBACK_LABEL,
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
};
