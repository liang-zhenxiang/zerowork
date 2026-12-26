/**
 * 对照台的「工作区文件」来源清单（#667）。
 *
 * 为什么单独一个模块：`session-files.js` 在模块顶层就 `requireParentPort()`，
 * 根本 import 不了（同 `library.js` 的开头注释）。把「递归列目录、跳过噪声目录、
 * 上限截断」放在这里，vitest 才能直接钉住这些边界，而不必启动 Electron。
 *
 * ## 只 stat、不读正文
 *
 * 清单只需要「有哪些文件、多大、什么时候改的」；正文由 `doc-compare.js` 在用户
 * 点「开始对照」时读取（那里有 2 MiB 上限与二进制嗅探）。在这里预读会把
 * 「打开对照台」变成一次全工作区 IO。
 *
 * ## 不跟随符号链接
 *
 * 与对照引擎同一条安全口径：`doc-compare.js` 的 `assertNoSymlink` 会拒绝链接
 * 路径，清单也不该把它们列出来让用户点了才报错。`readdir` 的 dirent 本身就带
 * 链接类型，判断它不需要额外 lstat。
 *
 * ## 失败不整体失败
 *
 * 单个目录读不了（权限、被删）只记一次 `skipped`，其余目录照常列 —— 与
 * 资料库 / 版本清单的「坏一条不影响别的」口径一致。`truncated` 必须如实返回：
 * 只列了前 200 个却不说，用户会以为「工作区就这些文件」。
 */
import { readdirSync, statSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";

/** 对照引擎支持的文本扩展名；docx 走提取器，同样可对照。 */
const COMPARABLE_EXTENSIONS = new Set([".docx", ".md", ".markdown", ".txt"]);

/**
 * 不进入的目录名。
 *
 * 这些目录要么是工具产物（out / release / artifacts），要么是别的工程的依赖
 * （node_modules），要么是应用自己的配置（.zerowork）—— 列出来只会把真正想
 * 对照的文档挤到 200 条上限之外。
 */
const SKIP_DIR_NAMES = new Set([".git", "node_modules", "out", "release", "artifacts", ".zerowork"]);

const DEFAULT_MAX_FILES = 200;

/**
 * 最大遍历层级（根目录下的文件算第 1 层）。
 *
 * 4 层足够覆盖「项目 / 文档 / 版本 / 草稿」这类办公目录，又不会让一个巨大的
 * 仓库把整轮遍历拖长。
 */
const DEFAULT_MAX_DEPTH = 4;

function positiveInt(value, fallback) {
	return Number.isInteger(value) && value > 0 ? value : fallback;
}

function compareNames(a, b) {
	if (a.name === b.name) return 0;
	return a.name < b.name ? -1 : 1;
}

/**
 * 递归列出工作区内可对照的文档。
 *
 * 目录遍历用显式栈而不是递归函数：深度上限虽然只有 4，但栈让「达到上限就停」
 * 与「截断即停」两个退出条件都写在同一个循环里，读起来不必在两处维护。
 *
 * @param {string} workspaceDir 工作区根目录（daemon 侧传 `currentBucket.cwd`）
 * @param {{ maxFiles?: number, maxDepth?: number, extensions?: Iterable<string> }} [options]
 *   `extensions` 可由调用方覆盖（资料抽取台要连同 `.pdf` 一起列出）；缺省仍是对照台的扩展名集合。
 * @returns {{ files: Array<{path:string,name:string,dir:string,size:number,mtime:number}>, truncated: boolean, skipped: number }}
 *   `path` 是相对工作区的路径（引擎与文件来源都按这个口径解析）；
 *   `truncated` 表示「还有文件没列出来」；`skipped` 是读不了的目录/文件数。
 */
function listComparableFiles(workspaceDir, options = {}) {
	if (typeof workspaceDir !== "string" || workspaceDir.trim() === "") {
		return { files: [], truncated: false, skipped: 0 };
	}
	const root = resolve(workspaceDir);
	const maxFiles = positiveInt(options.maxFiles, DEFAULT_MAX_FILES);
	const maxDepth = positiveInt(options.maxDepth, DEFAULT_MAX_DEPTH);
	const extensions =
		options.extensions !== undefined && options.extensions !== null
			? new Set(options.extensions)
			: COMPARABLE_EXTENSIONS;

	const files = [];
	let skipped = 0;
	let truncated = false;
	// depth 是**该目录下文件的层级**：根目录算第 1 层（因此 maxDepth=4 覆盖
	// 「项目 / 文档 / 版本 / 草稿」这类办公目录，又不至于遍历整个仓库）。
	const stack = [{ dir: root, depth: 1 }];

	while (stack.length > 0 && !truncated) {
		const current = stack.pop();
		let dirents;
		try {
			dirents = readdirSync(current.dir, { withFileTypes: true });
		} catch {
			// 根目录读不了 = 空工作区（空态，不是「部分失败」）；更深层读不了才计数。
			if (current.depth > 1) skipped += 1;
			continue;
		}
		dirents.sort(compareNames);
		const subdirs = [];
		for (const dirent of dirents) {
			// 符号链接一律不跟随（文件与目录都是）：清单与引擎的安全口径一致。
			if (dirent.isSymbolicLink()) continue;
			const abs = join(current.dir, dirent.name);
			if (dirent.isDirectory()) {
				if (SKIP_DIR_NAMES.has(dirent.name)) continue;
				if (current.depth + 1 > maxDepth) continue;
				subdirs.push({ dir: abs, depth: current.depth + 1 });
				continue;
			}
			if (!dirent.isFile()) continue;
			if (!extensions.has(extname(dirent.name).toLowerCase())) continue;
			if (files.length >= maxFiles) {
				truncated = true;
				break;
			}
			let info;
			try {
				info = statSync(abs);
			} catch {
				skipped += 1;
				continue;
			}
			files.push({
				path: relative(root, abs),
				name: dirent.name,
				dir: relative(root, current.dir) || ".",
				size: info.size,
				mtime: info.mtimeMs,
			});
		}
		// 用 pop 取值，所以倒序压栈才能保持按目录名升序的确定性。
		for (let i = subdirs.length - 1; i >= 0; i -= 1) stack.push(subdirs[i]);
	}

	// 最近改过的排前面（与文件历史一致）；同一时间戳按路径定序，保证可复现。
	files.sort((a, b) => b.mtime - a.mtime || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	return { files, truncated, skipped };
}

export {
	COMPARABLE_EXTENSIONS,
	DEFAULT_MAX_DEPTH,
	DEFAULT_MAX_FILES,
	SKIP_DIR_NAMES,
	listComparableFiles,
};
