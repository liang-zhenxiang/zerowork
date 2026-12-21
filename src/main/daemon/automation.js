import { accessSync } from "node:fs";
import { appendFileSync } from "node:fs";
import { basename } from "node:path";
import { closeSync } from "node:fs";
import { constants } from "node:fs";
import { copyFileSync } from "node:fs";
import { createReadStream } from "node:fs";
import { createWriteStream } from "node:fs";
import { delimiter } from "node:path";
import { dirname } from "node:path";
import { existsSync } from "node:fs";
import { extname } from "node:path";
import { fstatSync } from "node:fs";
import { isAbsolute } from "node:path";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { normalize as normalize$1 } from "node:path";
import { openSync } from "node:fs";
import { readdirSync } from "node:fs";
import { readFileSync } from "node:fs";
import { readSync } from "node:fs";
import { realpathSync } from "node:fs";
import { relative } from "node:path";
import { renameSync } from "node:fs";
import { resolve } from "node:path";
import { rmSync } from "node:fs";
import { sep } from "node:path";
import { statSync } from "node:fs";
import { writeFileSync } from "node:fs";
import { getAutomationsFile } from "./config-paths.js";
import { validateFileTrigger } from "./file-trigger-policy.js";
import { isValidPlaybookId } from "./playbook-core.js";
import { parseWatchPolicy } from "./watch-policy.js";

const TASK_STATUSES = /* @__PURE__ */ new Set(["active", "paused", "missed"]);

const SCHEDULE_TYPES = /* @__PURE__ */ new Set(["once", "interval", "daily", "weekly"]);

/**
 * 触发方式。缺省（老任务没有这个字段）= "schedule"，行为与引入前完全一致；
 * "file" 表示由监视目录里的文件变化驱动，`fileTrigger` 必填、`schedule` 可缺省。
 */
const TRIGGER_TYPES = /* @__PURE__ */ new Set(["schedule", "file"]);

class AutomationStore {
  /**
   * `platform` 只影响「文件触发器是否被当前平台支持」这一条校验，
   * 可注入是为了让这条判定在任意 CI 平台上都能测（生产走缺省 process.platform）。
   */
  constructor(filePath = getAutomationsFile(), platform = process.platform) {
    this.filePath = filePath;
    this.platform = platform;
  }
  filePath;
  platform;
  tasks = /* @__PURE__ */ new Map();
  loaded = false;
  /**
   * 从磁盘加载。文件不存在 = 空库；JSON 损坏或结构不符抛错（响亮，不静默重置）。
   *
   * 幂等，且各方法会先确保已加载 —— 但 daemon 启动时仍应显式调一次：
   * 损坏要暴露在启动时刻，而不是推迟到第一次读写才炸。
   * 抛错后 loaded 不置位，修好文件再调会重读。
   */
  load() {
    if (this.loaded) return;
    let raw;
    try {
      raw = readFileSync(this.filePath, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") {
        this.loaded = true;
        return;
      }
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(
        `${this.filePath} 不是合法 JSON，已停止加载以免覆盖你的任务库。请修好或删除该文件后重试。原始错误：${error instanceof Error ? error.message : String(error)}`
      );
    }
    if (!Array.isArray(parsed)) {
      throw new Error(
        `${this.filePath} 的顶层应为任务数组，实际是 ${parsed === null ? "null" : typeof parsed}`
      );
    }
    for (const [index, value] of parsed.entries()) {
      const task = parseTask(value, index, this.filePath, this.platform);
      this.tasks.set(task.id, task);
    }
    this.loaded = true;
  }
  /**
   * 全部任务（按文件/插入顺序）。返回内部对象的引用 —— 改字段必须走
   * upsert 落盘，直接改引用会造成内存与磁盘漂移。
   */
  list() {
    this.load();
    return [...this.tasks.values()];
  }
  get(id) {
    this.load();
    return this.tasks.get(id);
  }
  /**
   * 新建或替换同 id 任务（整个对象以入参为准），随即落盘。
   * updatedAt / nextRunAt 等字段由调用方维护 —— 这层不知道也不猜业务语义。
   */
  upsert(task) {
    this.load();
    this.tasks.set(task.id, task);
    this.persist();
  }
  /**
   * 删除任务。id 不存在幂等返回（与 removeDisplayName 一致）。
   * 内置任务（builtin）拒删：它是功能的承载体（记忆蒸馏靠它跑），删掉后
   * 设置页的开关就成了一具空壳 —— 想停用它请走 memoryEnabled 开关。
   * 守卫收在这一层而不是 IPC 层：对话内 automation_delete 工具也走这里，
   * 两条删除路径同一道闸。
   */
  remove(id) {
    this.load();
    const task = this.tasks.get(id);
    if (task === void 0) return;
    if (task.builtin === true) {
      throw new Error(`「${task.name}」是内置任务，不可删除（可在设置里停用）`);
    }
    this.tasks.delete(id);
    this.persist();
  }
  /**
   * 追加一条运行记录并修剪至最新 MAX_RUNS 条，随即落盘，返回更新后的任务。
   *
   * 只碰 runs：lastRunAt / nextRunAt / updatedAt 的联动更新由调用方走 upsert。
   * 一次 run 结束处的完整状态在调用方一处组装，免得两个写入口各改一半。
   */
  appendRun(taskId, run) {
    this.load();
    const task = this.tasks.get(taskId);
    if (task === void 0) throw new Error(`定时任务不存在：${taskId}`);
    const next = { ...task, runs: [...task.runs, run].slice(-50) };
    this.tasks.set(taskId, next);
    this.persist();
    return next;
  }
  /** 原子落盘：临时文件写全后 rename 替换（单写者，tmp 名固定即可）。 */
  persist() {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, `${JSON.stringify([...this.tasks.values()], null, 2)}
`, "utf8");
    renameSync(tmp, this.filePath);
  }
}

function parseTask(value, index, filePath, platform = process.platform) {
  const bad = (reason) => new Error(`${filePath} 第 ${index + 1} 个任务${reason}`);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw bad("不是对象");
  const record = value;
  const id = record["id"];
  if (typeof id !== "string" || id === "") throw bad("缺少 id");
  const status = record["status"];
  if (typeof status !== "string" || !TASK_STATUSES.has(status)) {
    throw bad(`的 status 非法：${String(status)}`);
  }
  /*
   * 触发方式（可选字段）。**缺省 = "schedule"** —— 老任务没有这个字段，
   * 必须被读成定时任务，否则一次升级会把所有既有任务变成「不认识的类型」。
   */
  const trigger = record["trigger"];
  if (trigger !== void 0 && (typeof trigger !== "string" || !TRIGGER_TYPES.has(trigger))) {
    throw bad(`的 trigger 非法：${String(trigger)}（只能是 schedule 或 file）`);
  }
  const isFileTrigger = trigger === "file";
  /*
   * 文件触发器（`trigger === "file"` 时必填）**在读取时校验**，与 watch 规矩同口径：
   * tasks.json 是用户可以直接编辑的，一条越界的监视目录或非法数值必须在 load() 阶段
   * 就响亮地炸，而不是等某次无人值守跑到一半才发现「这个任务根本不该触发」。
   * `platform` 可注入是为了让「非 win/mac 拒绝」这条在任意 CI 平台上都可测。
   */
  if (isFileTrigger) {
    const result = validateFileTrigger({
      cwd: record["cwd"],
      fileTrigger: record["fileTrigger"],
      platform
    });
    if (!result.ok) throw bad(`的 fileTrigger 非法：${result.message}`);
  }
  /*
   * schedule：定时任务必填；文件任务可以缺省（它不参与定时调度，`nextRunAt` 恒为空）。
   * 文件任务若**写了** schedule 也照常校验 —— 「参数被接受却不生效」比报错更危险。
   */
  const schedule = record["schedule"];
  if (schedule === void 0) {
    if (!isFileTrigger) throw bad("缺少 schedule");
  } else if (typeof schedule !== "object" || schedule === null || Array.isArray(schedule)) {
    throw bad("的 schedule 不是对象");
  } else {
    const type = schedule["type"];
    if (typeof type !== "string" || !SCHEDULE_TYPES.has(type)) {
      throw bad(`的 schedule.type 非法：${String(type)}`);
    }
  }
  /*
   * 值守规矩（可选字段）。**在读取时校验，不在写入时兜底** ——
   * tasks.json 是用户可以直接编辑的，一条非法的规矩必须在 load() 阶段就响亮地炸，
   * 而不是等到某次无人值守跑到一半才发现「这条规矩没生效」。
   * 字段缺失 = 老任务，行为与今天完全一致（parseWatchPolicy 的缺省）。
   */
  const watch = record["watch"];
  if (watch !== void 0) {
    try {
      parseWatchPolicy(watch);
    } catch (error) {
      throw bad(`的 watch 规矩非法：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  /*
   * 剧本绑定（可选字段）：`{ id, inputs }`。与 watch 同一条纪律 ——
   * tasks.json 用户能直接改，形状不对必须在 load() 阶段就响亮报错，
   * 而不是等某次无人值守运行才失败。这里只校验形状，不读磁盘：剧本是否存在
   * 由保存时与运行时的读取判定（运行时会写可诊断的失败运行记录）。
   */
  const playbook = record["playbook"];
  if (playbook !== void 0) {
    if (typeof playbook !== "object" || playbook === null || Array.isArray(playbook)) {
      throw bad("的 playbook 绑定不是对象（应为 { id, inputs }）");
    }
    if (!isValidPlaybookId(playbook["id"])) {
      throw bad(`的 playbook.id 非法：${JSON.stringify(playbook["id"])}（只允许 Unicode 字母、数字与连字符，最长 64 个字符）`);
    }
    const inputs = playbook["inputs"];
    if (inputs !== void 0) {
      if (typeof inputs !== "object" || inputs === null || Array.isArray(inputs)) {
        throw bad("的 playbook.inputs 必须是键值对象（输入项 key → 文本值）");
      }
      for (const [key, value] of Object.entries(inputs)) {
        if (typeof value !== "string") {
          throw bad(`的 playbook.inputs.${key} 必须是文本（实际是 ${typeof value}）`);
        }
      }
    }
  }
  return value;
}

/**
 * 任务的实际触发方式。**只在这一处把「缺省」翻译成 "schedule"** ——
 * 界面、调度器与文件监视服务都读它，不各写一份 `task.trigger === "file"` 的
 * 反向判断（两份判定必然漂移，老任务会在某一条路径上被当成「未知类型」）。
 */
function triggerTypeOf(task) {
  return typeof task === "object" && task !== null && task.trigger === "file" ? "file" : "schedule";
}

export {
	AutomationStore,
	SCHEDULE_TYPES,
	TASK_STATUSES,
	TRIGGER_TYPES,
	parseTask,
	triggerTypeOf,
};
