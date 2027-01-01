const PDF_EXTENSION = ".pdf";
const OFFICE_EXTENSIONS = /* @__PURE__ */ new Set([
  ".docx",
  ".xlsx",
  ".pptx",
  ".odt",
  ".odp",
  ".ods"
]);
const LEGACY_DOC_EXTENSIONS = /* @__PURE__ */ new Set([".doc", ".xls", ".ppt"]);
function extensionOf(path) {
  const base = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot).toLowerCase();
}
function docKindOf(path) {
  const ext = extensionOf(path);
  if (ext === PDF_EXTENSION) return "pdf";
  if (OFFICE_EXTENSIONS.has(ext)) return "office";
  if (LEGACY_DOC_EXTENSIONS.has(ext)) return "legacy";
  return "unsupported";
}
const INVOKE = {
  /**
   * 查询 daemon 当前是否就绪。由 main 本地应答，不转发。
   *
   * 存在的必要性：daemon 的 ready 推送与渲染进程注册监听器之间存在竞态
   * （daemon 要 await import 整个 pi SDK，渲染进程要加载自己的 bundle，
   * 谁先完成取决于机器）。若推送早于监听器注册就会永久丢失，
   * 界面卡在"正在启动"且无法恢复。渲染进程挂载后主动查一次即可消除竞态。
   */
  daemonStatus: "daemon:status",
  /**
   * 应用退出前的统一收尾（**只由 main 的 `before-quit` 调用**）。
   *
   * daemon 并行地对每个活会话跑一次 `SessionEnd` hooks（每会话 2s 预算），
   * 返回 `{ closed }`。main 随后 kill daemon —— 于是退出不会被 hook 拖住。
   *
   * **不暴露给渲染层**：preload 不提供对应方法，main 也不为它注册 IPC handler。
   * 渲染层没有理由触发批量关闭会话。
   */
  daemonShutdown: "daemon:shutdown",
  /**
   * 拉取完整会话状态。渲染进程挂载、或 HMR 之后调用。
   * sessionId 缺省 = 当前活动会话（保持既有调用方语义）；
   * 指定 id 时拉取对应会话的快照——多任务并发后 renderer 按 id 缓存
   * 各会话视图，后台会话的现场恢复/兜底重拉走这里。
   */
  snapshot: "session:snapshot",
  /** 发送一条用户消息。 */
  prompt: "session:prompt",
  /** 中断当前 run。 */
  abort: "session:abort",
  /**
   * 当前会话最近一次注入的 hidden context 全文（任务诊断面板的展示口）。
   * 还没跑过任何一轮为 undefined —— 注入块按 run 冻结，这里是展示语义
   * （agent_end 不清，run 结束后仍可看）。
   */
  hiddenContext: "session:hidden-context",
  /**
   * 重排 steer / followUp 等待队列（排队 chips 的删除/编辑底层动作）。
   * 传入的就是**重排后**的完整队列 —— daemon 清空后按序重入队。
   */
  queueRewrite: "session:queue-rewrite",
  /** 新建任务：作废旧会话、开全新会话。 */
  newTask: "session:new-task",
  /**
   * 拉取输入框补全数据源：`@` 的文件列表（当前工作空间内）与 `/` 的命令列表。
   * 返回相对路径/命令名，renderer 自己做过滤与下拉。
   */
  completions: "session:completions",
  /**
   * 弹出系统文件选择框（图片 + 文档多选，filters 分「所有支持的文件/图片/文档」三组），
   * 返回 PickedInputFiles：图片读出内容编码成 ImagePart，文档只回路径不读内容
   * （内容读取是 read_document 工具的职责，模型按需读、有截断与续读；
   * 在这里预读会把整份大文档一次性挤进首条消息）。
   * 由 main 本地应答（dialog 与文件读取都要 Electron/Node 能力），
   * 用户取消返回 undefined。main 读图片的理由：渲染进程是沙箱 web 环境，
   * 拿不到任意路径的字节；与其开两条通道不如在 dialog 应答里一并完成。
   */
  pickInputFiles: "session:pick-input-files",
  /** 切换场景（work / code / design）。对应 welcomemode 轴。 */
  setScene: "session:set-scene",
  /** 切换交互模式（ask / craft / plan）。对应 interactionmode 轴。 */
  setInteraction: "session:set-interaction",
  /**
   * 选择专家（绑定人格）或清除专家（undefined）。
   *
   * 专家是与交互模式**正交**的会话绑定（spec: rework-expert-orthogonal-and-skills）：
   * 本通道只读写 expertId，不改交互模式；setInteraction 也不清 expertId。
   */
  setExpert: "session:set-expert",
  /**
   * 专家列表（模式菜单「专家 ▸」子菜单、对话头部与起手 chips 的展示数据源）。
   * 只带展示字段 —— 人格正文不经 IPC，compose 时 daemon 从专家库自取。
   */
  listExperts: "session:list-experts",
  /**
   * 停用 / 恢复一位专家（#426）。
   *
   * 停用是**用户级偏好**（preferences.json 的 disabledExperts），不改专家定义、
   * 不删任何文件 —— 与「卸载能力包」是两个动作。写入后 daemon 会重推所有
   * 绑定该专家的会话状态（`expertDisabled`），并让下一轮提示词不再注入人格与
   * 私有技能。payload `[expertId, disabled]`；返回新的完整停用清单。
   */
  setExpertDisabled: "experts:set-disabled",
  /** 团队任务板投影（只读，spec: add-team-ux-parity 批次 ③）：Ctrl+T 面板的数据源。 */
  getTeamTasks: "session:get-team-tasks",
  /** 切换模型。 */
  setModel: "session:set-model",
  /**
   * 切换当前会话的推理强度。pi 恒 clamp 到模型可用档位（不抛错），
   * 生效档位随下一条 session_state 下发（renderer 不本地乐观改）。
   * 逐会话持久化与 resume 还原由 pi 负责（thinking_level_change 条目）。
   */
  setThinkingLevel: "session:set-thinking-level",
  /**
   * 修订模式开关（#456）：会话级、默认关、**不持久化**。payload `[enabled]`。
   *
   * 开启后 Agent 的 write / edit 不落盘，而是存成待审建议（`<config>/doc-edits/`）
   * 并 block 这次调用。与权限门是两条独立的线：权限门决定「能不能动手」，
   * 这里决定「动手的结果先给谁看」—— 所以它排在权限判定之后。
   */
  setDocEditMode: "session:set-doc-edit-mode",
  /**
   * 待审修订建议列表（只回元数据，不含前后全文）。
   * **拉式**：打开审阅台时才调用，不挂推送、不进 run 边界热路径。
   */
  listDocEdits: "session:list-doc-edits",
  /** 读一条完整建议（含 before / after / ops / hunks）。入参 id。 */
  readDocEdit: "session:read-doc-edit",
  /**
   * 接受一条待审建议并按**选中的 hunk** 写回文件（#458）。payload `[id, hunkIds]`。
   *
   * 写回前有一道哈希闸：当前文件 SHA-256 必须仍等于建议的 `baseSha256`，
   * 否则拒绝并提示「原文已变化，请重新生成」—— 直接套用会覆盖掉之后的改动。
   * 写前还会把当前内容存进文件历史（版本记录失败即中止）。任一道不过都**不写文件**。
   */
  applyDocEdit: "session:apply-doc-edit",
  /**
   * 拒绝一条待审建议：丢弃整条建议、**不碰目标文件**。入参 id。
   * 拒绝与过期一样留 `file` 审计，用户能在审计日志里看到这里发生过什么。
   */
  rejectDocEdit: "session:reject-doc-edit",
  /** 删除一条建议。入参 id；不存在时报可读错误（与读同一条口径）。 */
  deleteDocEdit: "session:delete-doc-edit",
  /**
   * 成稿工作台（#617）：读 1–5 份工作区资料为来源包。
   * 只回来源元数据与 warnings，**全文不跨 IPC**。
   */
  collectReportSources: "reports:collect-sources",
  /** 成稿草稿列表（元数据，按创建时间倒序）。 */
  listReportDrafts: "reports:list",
  /** 读一份完整草稿。入参 id。 */
  readReportDraft: "reports:read",
  /** 更新草稿的目标/模板/章节。payload `[id, patch]`。 */
  updateReportDraft: "reports:update",
  /** 按草稿生成 .docx。入参 id；由 #618 提供实现。 */
  composeReportDraft: "reports:compose",
  /** 本地资料问答（#642）：索引状态 / 建立 / 回答列表 / 读一条回答。 */
  knowledgeStatus: "knowledge:status",
  buildKnowledgeIndex: "knowledge:build",
  listKnowledgeAnswers: "knowledge:answers",
  readKnowledgeAnswer: "knowledge:read-answer",
  /**
   * 历史会话列表（全部工作目录，含临时任务）。
   * title / isTempTask 等展示字段由 daemon 组装好，UI 不再推导。
   */
  sessionList: "session:list",
  /**
   * 首页「继续推进」的交接摘要：对若干会话文件各折一句「干到哪了」
   * （{kind:"delivered"|"text"|"fallback"}，判定见 daemon/session-digest.js）。
   * **拉式**：渲染层只对首页可见的几张卡按需调用，刻意不进 sessionList ——
   * 那是每次 run 边界都推的热路径，而这里要 stat + 解析会话文件尾部，
   * 读文件的开销不能挂上去。单个 path 失败不整体失败，记 {kind:"error"}
   * （首页还要渲染其余卡）。
   */
  sessionDigest: "session:digest",
  /**
   * 恢复指定历史会话为当前活动会话。path 来自 SessionSummary.path，
   * daemon 侧有路径守卫（限会话目录内的 .jsonl，防 ../ 穿越）。
   */
  sessionResume: "session:resume",
  /** 归档 / 取消归档会话（archive.json 索引，会话文件不动；详见 InvokeMap）。 */
  sessionArchive: "session:archive",
  /**
   * 置顶 / 取消置顶会话（pins.json 索引，会话文件不动；详见 InvokeMap）。
   * 置顶只影响侧栏列表的顺序与标记，不改会话本身的任何数据。
   */
  sessionPin: "session:pin",
  /** 重命名会话（写入 pi 的 session_info 条目）。path 定位，name 为新名。 */
  sessionRename: "session:rename",
  /**
   * 「重新开始」：把会话回退到锚点消息**之前**并继续，被放弃的后续
   * （若确有内容）抽成一条新会话留在侧栏，不丢东西。
   * 锚点用**用户消息序号（0 基）**而非条目 id：在线路径下渲染层的 user 消息
   * id 是 session-host 自己造的，与落盘条目 id 不一致，daemon 侧按序号
   * 用 `getUserMessagesForForking()` 解析真实条目 id（spec「实测修订」）。
   */
  sessionRestart: "session:restart",
  /**
   * 「分支出新会话」：从锚点消息（同样是用户消息序号）之前派生一条新会话，
   * 母会话原样不动（对比 sessionRestart 的「就地回退 + 抽枝」）。
   */
  sessionBranch: "session:branch",
  /** 删除会话文件。当前活动会话由 daemon 拒删（需先新建任务）。 */
  sessionDelete: "session:delete",
  /**
   * 把当前会话导出为单文件 HTML（pi 的 AgentSession.exportToHtml）。
   * path 来自 SessionSummary.path 定位会话；产物落在默认根 exports/ 下，
   * 返回导出文件的绝对路径。
   */
  sessionExport: "session:export",
  /**
   * 导出为 Markdown：把当前分支渲染成可移植文档，落在同一个 exports/ 目录下。
   * 与 sessionExport（HTML）同形：path 定位会话，返回 { outputPath }。
   */
  sessionExportMarkdown: "session:export-markdown",
  /** #463 第二十九轮 F2：会话纯文本全文（剪贴板用，不落盘）。 */
  sessionPlainText: "session:plain-text",
  /* #315 round12 F6：纯文本导出（.txt，剥 markdown 标记）。 */
  sessionExportTxt: "session:export-txt",
  /* #315 round12 F8：列出 exports/ 内的导出产物（设置→数据可视化用）。 */
  exportsList: "exports:list",
  /**
   * 资料库：汇总全部会话交付过的产物（跨会话去重，带来源会话与失效标记）。
   *
   * **拉式**：只在用户打开资料库页面时调用，不挂推送、不进 run 边界热路径
   *（否则每次 run 都要全量扫一遍会话文件）。返回
   * `{ artifacts: [{ path, name, kind, html, size, deliveredAt, exists, sessions }], truncated }`。
   */
  libraryList: "library:list",
  /**
   * 文件时光机（versions/ 索引）：Agent 用 write / edit 覆盖过的文件清单。
   *
   * **拉式**：只在用户打开「文件历史」页面时调用。返回
   * `{ files: [{ key, path, name, dir, count, skipped, lastAt, lastSessionId?, lastTool?, exists }], truncated }`
   *（`truncated` 与资料库同族 —— 超出上限要如实说出来，不静默截断）。
   */
  fileHistoryList: "versions:list",
  /**
   * 读一个文件的版本元数据 +（可选）某一版正文。入参 `{ key, id? }`。
   * 返回 `{ ok:true, path, versions, content?, contentAt? }` 或
   * `{ ok:false, reason, message }`（reason ∈ unknown / missing / no-such-version）。
   */
  fileHistoryRead: "versions:read",
  /**
   * 还原到某一版。入参 `{ key, id }`。成功先读当前内容留一版、再写回目标版本，
   * 写一条 `file/restored` 审计。返回 `{ ok:true, at, versions, unchanged }` 或
   * `{ ok:false, reason, message }`（失败一律返回值表达、不 reject）。
   */
  fileHistoryRestore: "versions:restore",
  /**
   * 文档对照台（#667）：「工作区文件」来源清单。入参无，返回
   * `{ files: [{ path, name, dir, size, mtime }], truncated, skipped }`。
   *
   * **拉式**：打开对照台、展开左侧来源选择器时才调用。只 stat 不读正文；
   * `truncated` 表示还有文件没列出来（上限 200 条），界面必须如实说明。
   * 工作区根取 daemon 的 `currentBucket.cwd`，**不接受渲染层传入**。
   */
  docCompareListFiles: "doc-compare:list-files",
  /**
   * 对照两份文档。入参 `{ left, right }`，两侧都是
   * `{ kind:"file", path } | { kind:"version", key, versionId }`；
   * 成功 `{ ok:true, result }`，失败 `{ ok:false, reason, message }`
   * （reason 是 `doc-compare.js` 的 FAILURE_REASONS 闭集，界面据此选文案）。
   *
   * 文件来源的工作区根同样取 daemon 的 `currentBucket.cwd` —— 渲染层传来的
   * 只有相对路径，越界与符号链接由引擎拒绝。
   *
   * 响应在此基础上多两个字段（#668）：`compareId`（对照记录 id，存不下则无）与
   * `compareSave`（`{ ok:true }` 或 `{ ok:false, reason, message }`，用于说明
   * 「文档过大，AI 变更说明不可用」）。
   */
  docCompare: "doc-compare:compare",
  /**
   * 列出一条对照已保存的 AI 变更说明（#668）。入参 `{ id }`，返回
   * `{ ok:true, explanations }` 或 `{ ok:false, reason, message }`（reason 仅
   * `unknown`：对照记录不存在 / 已被清理）。**拉式**：只在对照台展开说明面板、
   * 生成后轮询时调用。
   */
  docCompareExplanations: "doc-compare:explanations",
  /**
   * 把一条对照记录导出成 `.docx` 审阅单（#669）。入参 `{ id }`。
   *
   * 成功返回 `{ type:"doc_compare_export_result", path, bytes, hunkCount,
   * explanationCount }`；记录不存在 / 运行时未就绪 / 引擎失败都 **reject**
   * 一个带原因的错误（IPC 调用方用 toast 展示）。输出落在会话工作目录，
   * 重名追加 `（2）`、`（3）`……，不覆盖旧件。审计只记文件名与计数，不写正文。
   */
  docCompareExport: "doc-compare:export-review",
  /**
   * 变更审阅台（按**变更**列队，与按文件组织的文件历史互补）。
   *
   * **拉式**：用户打开「变更审阅」页面时才调用，不挂推送、不进 run 边界热路径。
   * 只读版本 meta、**不读任何文件正文**（页面打开要快，侧栏角标也要便宜）。
   * 返回 `{ entries: [{ key, path, name, dir, versionId, at, tool?, sessionId?,
   * added?, removed?, exists, reviewed }], pending, reviewed, truncated, skippedTotal }`
   * —— 按 `at` 降序；`truncated` 与 `skippedTotal` 都是「如实说出来」的一部分
   *（文件数超上限 / 二进制或超大被跳过的次数）。
   */
  reviewList: "review:list",
  /**
   * 读一条变更的「改前 / 现在」并算并排 diff。入参 `{ key, versionId }`。
   * 成功 `{ ok:true, hunks, before, after, added, removed, truncated }`，失败
   * `{ ok:false, reason }`（reason ∈ unknown / no-such-version / missing / binary /
   * too-large / no-after / symlink，**不 reject**）。
   * 当前文件的读取自限：256 KiB、二进制 sniff、符号链接不跟随（见 daemon/review.js）。
   */
  reviewRead: "review:read",
  /**
   * 标记某条变更已阅。入参 `{ key, versionId }`。
   *
   * `versionId` 必须仍是该文件**最新的**那一版，否则返回
   * `{ ok:false, reason:"stale" }` —— 防止「用户审的是旧版、标记却盖住了新改动」。
   * 成功返回 `{ ok:true, pending }`（新的待审阅计数，供侧栏角标即时更新）。
   * 幂等；审阅状态单独落在 `<config>/review-state.json`，坏了当空。
   */
  reviewMark: "review:mark",
  /**
   * 项目（projects.json 索引）：把「同一件正在推进的事」的会话装订成活页夹。
   * 与工作空间（磁盘目录）正交——项目不建目录、不动文件、不改会话 cwd，
   * 只是一层组织引用。**拉式**（打开项目视图时读，与 library 同口径）；
   * 归属变化复用 taskListChanged 推送（侧栏色点标记跟着列表走）。
   */
  projectsList: "projects:list",
  /** 建项目（name 非空，trim 后）。色按现存数轮转分配。返回完整项目对象。 */
  projectsCreate: "projects:create",
  /** 改名（name 非空）。id 定位。 */
  projectsRename: "projects:rename",
  /**
   * 解散项目：**只解除组织引用**，会话与文件都不动（确认文案要说清这一点）。
   * 返回被解除的会话路径数组（调用方据此刷新列表）。
   */
  projectsDelete: "projects:delete",
  /** 换项目色（0..5 对应 --cat-1..6，越界拒绝）。 */
  projectsSetColor: "projects:set-color",
  /**
   * 常驻指令（≤2000 字，超限截断）：该项目每个用户会话每轮 systemPrompt
   * 的追加段。空串 = 无段（与未归入项目完全一致）。改完下一轮即生效。
   */
  projectsSetInstructions: "projects:set-instructions",
  /**
   * 会话归入 / 移出项目。sessionPath 为 resolve 后绝对路径（与 pin/archive
   * 同键口径）；projectId 为 null 表示移出。一个会话同时只属一个项目：
   * 归入新项目自动从旧项目移除（「换项目」语义）。
   */
  projectsAssignSession: "projects:assign-session",
  /** 拉取当前工作空间与可选列表（默认根 + 已有子目录）。 */
  workspaceSnapshot: "workspace:snapshot",
  /** 在默认根下新建工作空间并切换过去。返回生效的目录路径。 */
  createWorkspace: "workspace:create",
  /**
   * 切换到指定目录。目录经 daemon 校验（配置目录/应用目录会拒）。返回生效的目录路径。
   * 传空字符串表示临时任务待分配（不选命名空间，不建目录，首次执行才分配独立时间戳目录）。
   */
  setWorkspace: "workspace:set",
  /**
   * 弹出系统目录选择框。由 main 本地应答（要用 Electron dialog）。
   * 用户取消返回 undefined。
   */
  pickWorkspaceDirectory: "workspace:pick-directory",
  /**
   * 列某个目录的本地分支（含是否 git 仓库的一次性判定）。
   * 代码场景的 worktree 芯片用它填基准分支下拉；非 git 仓库时
   * isGitRepo=false 而**不是**报错 —— 用户选个普通文件夹是正常情形。
   */
  worktreeBranches: "worktree:branches",
  /**
   * 设置「下一次新建任务在哪个基准分支上建 worktree 副本」；undefined = 关闭。
   *
   * 与 workspace:set 同语义：只改**后续新建任务**的落点，既有会话原地不动
   *（副本一经创建就与会话终身绑定，换分支不是「改偏好」而是「换工作副本」，
   * 那需要重建会话，属另一件事）。新建任务时该意图被重置（对齐
   * newTask 重置工作空间选择的口径）。
   */
  setWorktreeBranch: "worktree:set-branch",
  /**
   * 空间分组元数据列表：侧栏「空间」区的组头信息。
   * 组集合由 daemon 从会话文件的 cwd 去重派生，这里只额外携带显示名覆盖。
   */
  workspaceGroups: "workspace:groups",
  /**
   * 重命名空间组。只写显示名覆盖（workspaces.json），不动真实目录——
   * 真实目录可能有会话/进程占用，改名会引发路径失效；显示名覆盖零风险。
   * 名称经 daemon 校验（validateDisplayName），非法时 reject 原因。
   */
  workspaceRename: "workspace:rename",
  /**
   * 从列表移除空间组：该 cwd 下全部会话文件移入回收目录（trash），
   * 同时清掉显示名覆盖。不删真实目录本身。
   */
  workspaceRemove: "workspace:remove",
  /**
   * 在系统文件管理器中打开空间目录（main 侧 shell.openPath）。
   *
   * 路径必须在 daemon 侧校验「是已知工作空间」后才能放行：
   * renderer 是半可信环境，若不校验，任意网页/XSS 都能让 main 对
   * 任意路径调 shell.openPath（弹 ~\.ssh、系统目录等）。校验放 daemon
   * 而不是 main，是因为「已知工作空间」的知识只在 daemon（会话文件集合）。
   */
  workspaceReveal: "workspace:reveal",
  /** #623 第四十三轮：交付物删除（路径须在交付物目录内）。 */
  artifactDelete: "artifact:delete",
  /** #623 第四十三轮：交付物重命名（同目录内改名）。 */
  artifactRename: "artifact:rename",
  /** #520 第三十三轮 B F7：工作区磁盘占用统计（异步 du）。 */
  workspaceDiskUsage: "workspace:disk-usage",
  /** 应答 daemon 发来的 UI 请求（确认框/选择框/输入框）。 */
  uiResponse: "ui:response",
  /** 应答权限审批。 */
  permissionResponse: "permission:response",
  /** 应答结构化提问（questionnaire 工具的问卷卡）。 */
  questionnaireResponse: "questionnaire:response",
  /** 在系统默认程序里打开产物文件。 */
  openArtifact: "artifact:open",
  /**
   * 弹出应用菜单的某一项（自绘标题栏用，§4.32 修正）。
   *
   * 为什么不让渲染层自己画下拉：菜单项与 role（撤销/复制/粘贴/最小化…）都在原生
   * `Menu` 里，重画一份等于把同一套命令实现两遍，而 macOS 的快捷键本就依赖原生菜单。
   * 渲染层只画三个**标签**，内容交给 `Menu.popup()`。
   */
  menuPopup: "app:menu-popup",
  /** 另存为。返回用户选择的路径，取消则返回 undefined。 */
  saveArtifactAs: "artifact:save-as",
  /**
   * 读产物文件内容（预览面板用）。路径限当前工作区内，
   * 返回大小与文本（二进制/超大不给文本）。
   */
  readArtifact: "artifact:read",
  /**
   * 路径存在性探测（对话正文行内 code 的路径徽章用）。
   * 只报存在性与文件/目录类型，不报内容，故不受 readArtifact 的工作区边界限制。
   */
  statPath: "artifact:stat",
  /**
   * 查询指定 cwd 的产物预览服务 base URL（http://127.0.0.1:端口，根=该目录）。
   *
   * PreviewServer 按 cwd 多实例（每 cwd 一个端口，懒建），renderer 按
   * 当前会话的 cwd 查询——不同 cwd 的会话预览互不影响。
   * 该 cwd 的服务未启动时返回 undefined：面板显示引导文案即可，不视为错误。
   * 形状在此钉死，daemon 多根实现（Task 2.7）与 renderer 取用（Task 3.4）并行不漂移。
   */
  previewBaseUrl: "preview:base-url",
  /* ── 设置 ─────────────────────────────────────────────────────── */
  /** 拉取服务商与模型列表。打开设置页时调用。 */
  settingsSnapshot: "settings:snapshot",
  /**
   * 存入某家服务商的 API Key。
   *
   * 密钥经 renderer → main → daemon 传递，最终由 pi 写进 auth.json（0600）。
   * main 是哑转发器、daemon 的请求日志只记通道名不记参数 —— 密钥不会落到任何日志里。
   */
  setApiKey: "settings:set-api-key",
  /** 删除某家服务商的 API Key（仅能删 auth.json 里的，环境变量删不掉）。 */
  removeApiKey: "settings:remove-api-key",
  /** 新增或更新自定义服务商。 */
  saveCustomProvider: "settings:save-custom-provider",
  /** 删除自定义服务商，连带清掉其凭据。 */
  deleteCustomProvider: "settings:delete-custom-provider",
  /** 读回自定义服务商配置，供编辑表单回填。 */
  readCustomProvider: "settings:read-custom-provider",
  /**
   * 往预置（内置）服务商追加/替换单个模型（「添加模型」弹层选预置的路径，
   * spec: rework-settings-layout）：落 models.json 但不写 baseUrl/api、不打
   * 归属标记（core/custom-providers.ts upsertProviderModel 的三点硬差异）。
   */
  addProviderModel: "settings:add-provider-model",
  /** 联网刷新模型目录。启动时不联网，只在用户主动点击时调。 */
  refreshCatalog: "settings:refresh-catalog",
  /**
   * 测试某个模型的连通性（设置-模型页卡片上的「测试」按钮）：
   * 发一个最小非流式请求，回答网络通不通 / Key 认不认 / 模型在不在。
   */
  testModel: "settings:test-model",
  /**
   * 测试**表单里还没保存**的服务商配置（自定义服务商表单右下角的「测试」按钮）。
   *
   * 与 testModel 的区别：那条从**已保存的目录**里解析模型，表单里刚填的
   * baseUrl / 模型 id 在保存前不在目录里 —— 用 testModel 一律报
   * 「目录里找不到该模型」。这条直接拿表单的当前值构造探测，所以用户能
   * 「填完就试」，不必先存一遍再回来改。
   */
  testDraftModel: "settings:test-draft-model",
  /**
   * 探测本机回环地址上的常见模型服务（首页上手清单第 2 步与设置→模型页共用）。
   *
   * **只探 `127.0.0.1` 上写死的那几个端口**（Ollama 11434 / LM Studio 1234 /
   * vLLM 8000 / LocalAI 8080 / Jan 1337），各发一次 `GET {base}/v1/models`；
   * 不扫网段、不遍历端口区间、不出网。候选表与归类规则收在
   * daemon/local-endpoints.js，本通道只负责把它交给界面。
   *
   * 入参：无。返回 `{ candidates, ignored }`。
   *   - `candidates: Array<{ id, label, baseUrl, state, models, detail? }>` ——
   *     顺序与候选表一致；`state` 是**四态互斥枚举**
   *     `"ready" | "empty" | "auth-required" | "unreachable"`，
   *     `models: Array<{ id, name }>`（非 ready 时为空数组）。
   *     `unreachable` 是**预期内的常态**（绝大多数用户没装本机服务），
   *     界面不得呈现为错误、不得计任何失败数；`empty`（服务在跑但零模型）
   *     与它必须可辨。
   *   - `ignored: Array<{ id, value, reason }>` —— 环境变量
   *     `ZEROWORK_LOCAL_ENDPOINTS` 里被忽略的片段（如实报出，不静默）。
   *
   * 不 throw：探测失败一律由 `state` 表达（可预期的失败用返回值表达，
   * 同 testModel 那条约定的理由）。
   */
  probeLocalEndpoints: "settings:probe-local-endpoints",
  /**
   * 接入一个**探测到的**本机模型服务（首页第 2 步的「接上」/设置页每行的「接入」）。
   *
   * 入参：`[candidateId, modelId]` —— **只接受候选表里的 candidateId**，
   * 渲染层塞不进任意 baseUrl（地址永远由 daemon 侧的候选表构造）。
   * daemon 会**重新探一次这个端点**取权威的模型清单，不信任渲染层传来的模型列表。
   *
   * 返回 `{ ok: true, providerId, modelKey }` 或 `{ ok: false, error }` ——
   * 失败同样用返回值表达，`error` 会写清是**哪一步**失败的（探测 / 写配置 / 选中）。
   * 成功时已写入服务商（复用 saveCustomProvider 这条既有写路径，含一个本机服务
   * 用的占位凭据 —— 不带任何凭据的模型会被判为不可用）并已选中 `modelKey`。
   *
   * 不写用户凭据：本机服务不需要 Key，占位值只是一张「让模型可被选中」的门票。
   */
  connectLocalEndpoint: "settings:connect-local-endpoint",
  /** 读回联网搜索配置（不含 key，只给 provider + 是否已配）。 */
  getWebSearchConfig: "settings:get-web-search-config",
  /** 保存联网搜索配置（服务商 + API Key，Key 落偏好文件）。 */
  setWebSearchConfig: "settings:set-web-search-config",
  /** 清除联网搜索配置。 */
  clearWebSearchConfig: "settings:clear-web-search-config",
  /** 测试联网搜索：用已存的配置真实搜索一次，返回可展示的结果。 */
  testWebSearch: "settings:test-web-search",
  /**
   * 读默认存储路径。effective 为生效根（env ZEROWORK_WORKSPACE_DIR > 设置项 > 内置默认
   * ~/ZeroWork，逐级回落）；custom 为用户设置项
   * （未设置时为 undefined）；isDefault 标记 effective 是否就是内置默认。
   */
  getDefaultWorkspacePath: "settings:get-default-workspace-path",
  /**
   * 设置默认存储路径。传空字符串 = 还原内置默认（清除设置项）。
   * 只影响之后新建的任务与工作空间，已有会话 cwd 不变
   * （修改后不影响已有数据）。
   */
  setDefaultWorkspacePath: "settings:set-default-workspace-path",
  /* ── 推理强度（全局默认） ─────────────────────────────────────────── */
  /** 读全局默认推理强度。未配置时 daemon 回 "medium"（与 pi 内置默认一致）。 */
  getThinkingLevelDefault: "settings:get-thinking-level-default",
  /** 写全局默认推理强度。只影响之后新建的会话，既有会话不回溯。 */
  setThinkingLevelDefault: "settings:set-thinking-level-default",
  /* ── 回复风格 ─────────────────────────────────────────────────── */
  /** 读回复风格配置（全部可选项 + 当前值）。未配置时 daemon 回默认风格 professional。 */
  getStyle: "settings:get-style",
  /** 写回复风格。传空串 = 关闭风格注入；只影响之后的新 run，不回溯既有会话。 */
  setStyle: "settings:set-style",
  /* ── 外观（主题三档） ─────────────────────────────────────────── */
  /**
   * 读外观主题档位（"system" | "light" | "dark"）。未配置时 daemon 回 "light"
   * 而不是 "system"：存量用户升级后界面保持浅色不变，「跟随系统」作为
   * 设置项里的显式选择（任务 design.md §6 的保守取舍）。
   */
  getThemePreference: "settings:get-theme",
  /**
   * 写外观主题档位。daemon 只负责校验与落盘——nativeTheme.themeSource 与
   * 渲染层 data-theme 的生效联动在 main / renderer（daemon 不碰 Electron API）。
   */
  setThemePreference: "settings:set-theme",
  /* ── 提示词模板（用户自己的开局） ───────────────────────────────── */
  /**
   * 读用户自定义的提示词模板。未配置时回空数组 —— 干净配置下首页与没有
   * 这个功能时一模一样（同 theme / paletteMemory 的缺省口径）。
   */
  getStarterPrompts: "settings:get-starter-prompts",
  /**
   * 写提示词模板。校验用 `shared/prompt-templates.js` 的 assertTemplateList，
   * 与读侧的 normalizeTemplateList 共用同一份上限与形状判据 —— 写进去的一定
   * 能原样读回来。
   */
  setStarterPrompts: "settings:set-starter-prompts",
  /* ── 命令面板的记忆（收藏 + 常用项） ───────────────────────────── */
  /**
   * 读命令面板的记忆（{ favorites, usage }）。未配置时 daemon 回空记忆 ——
   * 「干净配置下首屏与没有这个功能时一模一样」是刻意的（不改老用户的首屏）。
   */
  getPaletteMemory: "settings:get-palette-memory",
  /**
   * 写命令面板的记忆。daemon 只负责校验与落盘（读改写，不丢其他键）；
   * 非法形状一律抛错 —— 因为写进去的东西必须能原样读回来。
   */
  setPaletteMemory: "settings:set-palette-memory",
  /* ── 更新渠道与更新器（spec: update-channels） ─────────────────── */
  /** 读更新渠道偏好（"stable" | "beta"，缺省 stable——beta 是显式选择）。 */
  getUpdateChannel: "settings:get-update-channel",
  /** 写渠道偏好；daemon 落盘，main 侧同步重配 autoUpdater 并立即检查一次。 */
  setUpdateChannel: "settings:set-update-channel",
  /**
   * 读网络代理设置：{ mode, url, username, hasPassword }。
   * **不回传密码明文** —— 设置页只需要知道「有没有设过」。
   */
  getProxy: "settings:get-proxy",
  /**
   * 写网络代理设置（spec: proxy-settings）。daemon 只校验与落盘；
   * 生效（session.setProxy + 重启 daemon）由主进程的包装层负责。
   * password 缺省表示「保持不变」，空串表示「清除」。
   */
  setProxy: "settings:set-proxy",
  /* ── 确定性 hooks（spec: deterministic-hooks） ────────────────── */
  /**
   * 读 hooks 配置：用户级列表 + 当前工作区的只读视图（路径 / 是否存在 / 是否信任）。
   * 工作区 hooks 未信任时也在返回值里（只读展示），但不会执行。
   */
  getHooks: "hooks:get",
  /**
   * 写用户级 hooks。daemon 用 assertHookConfig 校验（与读侧共用一份判据），
   * 非法值一律抛可诊断错误 —— 写进去的必须能原样读回来。
   */
  setHooksUser: "hooks:set-user",
  /** 信任 / 取消信任某个工作区（按绝对路径记住）。工作区 hooks 默认不执行。 */
  setHooksTrusted: "hooks:set-trusted",
  /**
   * 试运行一条**已保存**的 hook（只传 id）：daemon 从用户级配置里取出那条命令，
   * 渲染层传来的 command / event 一律忽略 —— 试运行不该成为「执行任意命令」的
   * 第二条入口。返回载荷、退出码、stdout/stderr 与耗时；这是看完整输出的唯一入口。
   */
  testHook: "hooks:test",
  /**
   * 导入 hooks：`(text, apply)`。
   * `apply !== true` 只返回预览（`{ fatal?, mergedError?, incoming, merged, errors }`），
   * 不写盘。`errors` 是**文件里**逐条非法项（带原始 index）；`mergedError` 是
   * 合并后才成立的那类判据（条数上限），它不属于任何一条导入条目。
   * `apply === true` 时整份校验通过才与**当前已保存的**用户级列表按 id 合并并落盘。
   * 导入文件是不可信输入 —— 无论哪条路径都先校验，且**不执行**任何命令。
   */
  importHooks: "hooks:import",
  /**
   * 应用版本号（`app.getVersion()`）。**同步通道**（preload 用 sendSync 取值）——
   * 侧栏品牌行是同步渲染的，异步取会先显示错误值再跳变。见 preload 的用法注释。
   */
  appVersion: "app:get-version",
  /** 更新器状态：{ version, channel, state }。只读，不发网络请求。 */
  getUpdateState: "updates:get-state",
  /** 触发一次更新检查（结果经 updates:event 事件流回报）。 */
  checkForUpdates: "updates:check",
  /**
   * 安装已下载的更新（quitAndInstall）。仅 Windows：macOS 未签名应用
   * 不支持自动安装（Squirrel 限制），渲染层收到 { kind: "manual" } 后
   * 引导用户到 Release 页手动下载。
   */
  installUpdate: "updates:install",
  /**
   * macOS：应用内下载与当前版本对应的 .dmg。结果经 updates:event 事件流回报
   * （downloading → downloaded / error）—— 这里只触发，不返回最终状态。
   */
  downloadUpdate: "updates:download",
  /** macOS：打开已下载的 .dmg（下载完成后由「打开安装包」按钮触发）。 */
  openUpdateInstaller: "updates:open-installer",
  /* ── 记忆（spec: add-memory-system） ─────────────────────────── */
  /** 读记忆系统开关。未配置时 daemon 回 true（缺省开启）。 */
  getMemoryEnabled: "settings:get-memory-enabled",
  /** 写记忆系统开关；daemon 同时把内置「记忆整理」任务的启停对齐过来。 */
  setMemoryEnabled: "settings:set-memory-enabled",
  /* ── 团队协作开关（spec: add-team-foundations 批 5） ───────────── */
  /** 读团队协作开关。未配置时 daemon 回 false（缺省关闭，实验特性）。 */
  getAgentTeamsEnabled: "settings:get-agent-teams-enabled",
  /** 写团队协作开关。只影响之后新建的会话（工具注册发生在会话建立时）。 */
  setAgentTeamsEnabled: "settings:set-agent-teams-enabled",
  /* ── 团队成员会话操作（spec: add-team-foundations 批 8） ───────── */
  /** 向成员会话投一条消息（followUp 语义：idle 唤醒 / running 排队）。 */
  memberPrompt: "team:member-prompt",
  /** 中止成员当前轮（聚焦成员视图的停止键）。 */
  memberAbort: "team:member-abort",
  /** 读用户画像全文（PROFILE.md）。文件不存在回空串 —— 新用户本来就没有画像，不是错误。 */
  getProfile: "settings:get-profile",
  /** 覆盖写用户画像全文。下一轮对话生效（画像在 compose 时现读）。 */
  setProfile: "settings:set-profile",
  /** 清空用户画像（文件内容置空）。内置「记忆整理」任务下一轮蒸馏会重新生成。 */
  resetProfile: "settings:reset-profile",
  /**
   * 画像导入的「选文件 + 读内容」：弹系统文件框选 .md，返回其内容；
   * 取消返回 undefined。由 main 本地应答 —— 系统对话框与任意路径的文件字节
   * 只在 main 可得（同 pickInputFiles 的理由），daemon 不 import electron。
   * 注意不写 PROFILE.md：画像文件的唯一写点是 daemon 的 setProfile，
   * renderer 拿到内容后再调 setProfile 完成导入（两段组合，见设置页）。
   */
  importProfile: "settings:import-profile",
  /* ── 个性化（spec: rework-settings-layout） ──────────────────── */
  /** 读个性化六键（daemon 合并缺省：字符串回空串、两个 boolean `?? true`）。 */
  getPersonalization: "settings:get-personalization",
  /** 部分更新个性化（只动传入的键；字符串 trim 后为空 = 删该键）。 */
  setPersonalization: "settings:set-personalization",
  /** 读长期记忆全文（~/.zerowork/MEMORY.md）。不存在回空串，与 getProfile 同口径。 */
  getMemory: "settings:get-memory",
  /** 覆盖写长期记忆全文。下一轮对话生效（compose 时现读）。 */
  setMemory: "settings:set-memory",
  /* ── 提示词预览 ─────────────────────────────────────────────── */
  /**
   * 现场组装系统提示词供设置页预览：按 {场景, 模式, 风格, 专家} 走
   * composePromptWithMeta 同一条组装路径（不需要活会话），
   * 返回带来源标注的分段与总字数。scene/mode/style/expert 非法即 reject。
   */
  promptPreview: "prompt:preview",
  /* ── 权限 ─────────────────────────────────────────────────────── */
  /** 读回当前权限设置（沙箱模式 + 审批策略 + 强制力）。 */
  getPermissions: "settings:get-permissions",
  /**
   * 保存权限设置。旋钮是权威值，presetId 由 daemon 按旋钮反算，
   * 不信任前端传来的 —— 两者不一致时界面会显示成错误的档位。
   */
  setPermissions: "settings:set-permissions",
  /* ── 技能 ─────────────────────────────────────────────────────── */
  /** 已安装技能清单 + 启停状态 + 清单段成本（独立页面用，不再借道设置快照）。 */
  skillsSnapshot: "skills:snapshot",
  /**
   * 启用 / 停用一个技能（技能页卡片上的开关）。停用是**用户级覆盖**，不改 SKILL.md。
   * 返回**新的完整快照**：列表、已启用数与 token 数字一次到位，页面不必再拉一次。
   */
  setSkillEnabled: "skills:set-enabled",
  /**
   * 导入技能：把含 SKILL.md 的文件夹（或单个 .md）复制进用户技能目录。
   * 返回安装后的技能信息；同名已存在、缺 SKILL.md、frontmatter 不全都会报错。
   */
  importSkill: "skills:import",
  /**
   * 弹出系统目录选择框，供导入流程选技能文件夹。由 main 本地应答
   * （要用 Electron dialog），用户取消返回 undefined。
   */
  pickSkillDirectory: "skills:pick-directory",
  /* ── 能力包（zerowork-pack v1） ───────────────────────────────── */
  /**
   * 预览一个能力包（目录或 .zwpack）：返回将安装的专家摘要、技能清单、连接器
   * 声明、文件数与体积、冲突信息。**不写盘、不安装**；失败返回
   * `{ ok:false, errors:[{code,message,file?}] }`，渲染层逐条展示。
   */
  packInspect: "packs:inspect",
  /** 安装能力包（同名旧版本原子替换；同名非能力包目录拒绝覆盖）。 */
  packInstall: "packs:install",
  /** 卸载能力包（只接受带 _pack.json 的安装目录）。 */
  packUninstall: "packs:uninstall",
  /** 已安装能力包列表（id / version / name / installedAt / source）。 */
  packList: "packs:list",
  /** 把用户自己的专家或已安装能力包导出为 .zwpack（内置专家拒绝导出）。 */
  packExport: "packs:export",
  /**
   * 弹系统文件框选 `.zwpack`。由 main 本地应答（要用 Electron dialog），
   * 用户取消返回 undefined。
   */
  pickPackFile: "packs:pick-file",
  /** 弹保存框选导出目标（默认名由渲染层按 `<id>-<version>.zwpack` 给出）。 */
  pickPackSave: "packs:pick-save",
  /* ── MCP 连接器 ─────────────────────────────────────────────── */
  /**
   * MCP 配置快照：各 server 的运行态（连接状态 + 工具数）+ 生效层级 mcp.json
   * 的原文（JSONC，供 JSON 编辑器显示）。连接器设置页打开时调用。
   */
  mcpConfigGet: "mcp:config-get",
  /**
   * 整体写入 mcp.json（JSON 编辑器的保存）。daemon 写入前做 schema 校验，
   * 坏了拒写（reject 原因带回），写成功后触发扩展重连。
   * 写入层级：当前会话有工作区写项目级 <工作区>/.mcp.json，临时任务写用户级。
   */
  mcpConfigSet: "mcp:config-set",
  /**
   * 切换单个 server 的启用状态：在定义它的那级 mcp.json 里写 disabled 字段
   * （jsonc-parser 最小编辑，注释与格式保留），写成功后触发扩展重连。
   */
  mcpServerToggle: "mcp:server-toggle",
  /* ── 诊断 ─────────────────────────────────────────────────────── */
  /**
   * 拉取可观测性快照（累计用量、缓存命中率、run 记录、工具统计、上下文成分）。
   * 诊断页打开时调一次，之后随会话事件刷新，不配专用推送通道——
   * 会话事件本身就是「该刷新了」的信号，多开一条通道只是重复投递。
   */
  statsSnapshot: "stats:snapshot",
  /**
   * 拉取跨会话使用统计（spec: add-usage-stats）：全历史会话数/消息数/用量/
   * 连续活跃天数/每日活动与 token/模型与工具排行。统计页的数据源。
   *
   * 与 statsSnapshot 的分工：statsSnapshot 是「本进程 + 台账全历史」的运行侧
   * 聚合（轮次、缓存、时间线），这里读的是**会话文件全历史**的使用侧聚合
   * （含早于台账存在的旧会话）。无参数、无时间范围，
   * 与 `/api/v1/stats` 同口径。
   */
  usageStats: "stats:usage",
  /**
   * 保存使用统计分享卡（#288 第五轮十连）：渲染层把统计画成 1200×630 的
   * PNG（dataURL），主进程落盘到工作区 exports/ 目录，返回 { outputPath }。
   * 与会话导出同目录同一套命名规则，用户不必记两套规则。
   */
  statsShare: "stats:share",
  /** UI 缩放（#300 F10）：读写作 preferences.uiScale（整数百分比 80–150）。 */
  getUiScale: "settings:get-ui-scale",
  setUiScale: "settings:set-ui-scale",
  /**
   * 会话全文检索：检索页的数据源。按会话分组返回命中（含 entryId 与会话文件 path）。
   * 语义与 Agent 的 conversation_search 一致：空格分词、**所有词都要命中**，
   * 只扫最近 200 个会话（scannedLimit 随结果返回，界面要如实说明上限）。
   */
  sessionSearch: "sessions:search",
  /**
   * 拉取运行台账（run ledger）条目级数据：诊断页「会话时间线」的数据源。
   *
   * 与 statsSnapshot 的分工：快照是进程级聚合（算好的结果），这里是每会话
   * append-only 的原始台账（诊断页自己 fold 成泳道——fold 是渲染的一部分，
   * 口径钉在 renderer/run-timeline.ts）。sessionId 缺省 = 当前活动会话
   * （无活动会话时 daemon 退最新台账文件）；返回同时带全部台账会话 id
   * 列表，会话选择器不用再开一条通道。
   */
  runLedger: "stats:run-ledger",
  /**
   * 查询全局唤起热键的注册状态。由 main 本地应答，不转发 daemon：
   * globalShortcut 是 main 进程的独有状态，daemon 不知道也不该知道
   * （与 daemonStatus 同一条透出路径的理由）。
   */
  globalShortcutStatus: "app:global-shortcut-status",
  /**
   * 速令浮窗（#706）：显示/隐藏浮窗。由 main 本地应答 —— 窗口与全局热键
   * 都在主进程，daemon 不知道也不该知道（与 globalShortcutStatus 同一条理由）。
   */
  quickToggle: "quick:toggle",
  /**
   * 查询速令热键注册状态：`{ kind:"registered"|"failed"|"unsupported",
   * accelerator, reason? }`。由 main 本地应答。
   */
  quickShortcutStatus: "quick:shortcut-status",
  /**
   * 浮窗主动读一次当前剪贴板文本，返回 `{ text }`。只在唤起路径上由浮窗调用，
   * 不落盘、不写日志（剪贴板内容可能含敏感信息）。
   */
  quickClipboardRead: "quick:clipboard-read",
  /**
   * 速令一次性调用（#707）：当前模型做一次性回答，不挂工具、不写会话文件、
   * 不进侧栏 / 统计。入参 `{ text, action, instruction? }`，受理返回
   * `{ ok:true, runId }`；流式与终态经 PUSH.quickEvent 推送。
   * 可预期失败用 `{ ok:false, reason, message }` 表达（不 throw）。
   */
  quickRun: "quick:run",
  /**
   * 取消一次进行中的速令：入参 `{ runId }`，返回 `{ ok:true }`。
   * runId 不存在（已跑完 / 不认识）时是 no-op，不报错。
   */
  quickCancel: "quick:cancel",
  /**
   * 把一次速令的结果存入当前工作区 `速记/`：入参
   * `{ text, result, action, modelKey? }`，成功 `{ ok:true, path, bytes }`，
   * 失败 `{ ok:false, reason, message }`。重名追加 `（2）` 不覆盖。
   */
  quickSaveNote: "quick:save-note",
  /**
   * 从速令浮窗「在对话里继续」（#708）：入参 `{ text }`（非空字符串）。由 main
   * 本地应答 —— 显示主窗口、经 PUSH.appLaunch 以 `{ kind:"new-task", text }`
   * 预填首页输入框，并隐藏浮窗。成功返回 `{ ok:true }`，非法入参返回
   * `{ ok:false, reason, message }`。
   */
  quickContinue: "quick:continue",
  /**
   * 桌面行为偏好（关闭窗口到托盘 / 完成任务时通知 / 开机自启，#422）。
   * **由 main 本地应答**，读写的也是 main 独占的 `desktop.json` ——
   * 不转发 daemon：daemon 是 `preferences.json` 的唯一写入方，两份配置
   * 刻意分开，避免两个进程抢同一个文件（见 `src/main/desktop-preferences.js`）。
   *
   * `desktopPrefsGet` 同时返回能力标志（`notificationsSupported` /
   * `loginItemSupported` / `traySupported`），设置页据此**禁用并说明**，
   * 而不是让开关看起来能用、点了没反应。
   */
  desktopPrefsGet: "desktop:prefs-get",
  desktopPrefsSet: "desktop:prefs-set",
  /**
   * 查询 docx 引擎 venv 的四态状态（诊断页状态行）。
   * 只探测不安装 —— 诊断页不该有环境副作用；安装是**用户在设置页点「安装/重置」**的事
   *（core/runtimes/python.ts 的 installPythonRuntime；探测与安装/发布都走托管运行时内核）。
   * 转换前的 ensurePythonRuntime 从 2026-09-18 起也只探不装（纯按需，不自动下载）。
   */
  docxEnvStatus: "diagnostics:docx-env-status",
  /* ── 审计中心（spec: add-managed-runtimes 阶段 4） ─────────────── */
  /**
   * 拉取审计记录（拦截/放行留痕：命令安全 / 沙箱 / 运行时三类 + 审计管理动作）。
   *
   * 类别过滤与展示上限都在 daemon 侧的同一条查询里做（core/audit-log.ts 的
   * readAuditRecords），renderer 不再过滤一遍 —— 两处各筛一次就会出现
   * 「面板显示 3 条、导出 5 条」这类对不上。返回同时带过滤后的总数，
   * 面板据此如实说明「只显示了最近 N 条」。
   */
  auditList: "audit:list",
  /**
   * 清空全部审计记录（需面板侧二次确认后再调）。daemon 先删后补，
   * **清空动作本身**会成为清空后唯一的一条记录（spec Scenario: 清空记录）。
   * 返回清空后的新状态（含那条留痕），面板不必再拉一次。
   */
  auditClear: "audit:clear",
  /**
   * 导出全部审计记录到文本文件，返回文件绝对路径与条数（由 daemon 写盘，
   * 与面板同一条查询 + 同一份渲染；面板只负责把路径摆给用户）。
   */
  auditExport: "audit:export",
  /**
   * 托管运行时的开关与清单（设置页「内置运行时」一级分区，spec:
   * add-managed-runtimes 阶段 3）。只读磁盘事实、**不 spawn**：状态口径与模型侧
   * `python_env` 段是同一份（core/runtime-inventory.ts）——
   * 深度四态探测在 runtimeDiagnostics。
   */
  runtimesSnapshot: "runtimes:snapshot",
  /** 总开关（「内置运行时」那一级）。返回更新后的完整清单（开关立即生效，无需重启）。 */
  setRuntimeMaster: "runtimes:set-master",
  /** 逐运行时开关（false = 显式的「已禁用」标记）。返回更新后的完整清单。 */
  setRuntimeEnabled: "runtimes:set-enabled",
  /** 单个运行时的可复制诊断报告 + 落盘日志路径（按需 spawn 的深度探测）。 */
  runtimeDiagnostics: "runtimes:diagnostics",
  /**
   * 按需安装一个尚未安装的运行时（阶段 7：三运行时纯按需，**没有任何静默自动下载**）。
   * 需联网、按体积量级下载；进度经 PUSH.runtimeInstallProgress 推送，可中途取消。
   * 返回更新后的完整清单；失败 reject（原因带相位与底层错误，供界面给可执行原因）。
   */
  runtimeInstall: "runtimes:install",
  /** 取消进行中的安装（下一次推进前生效，见 core/runtime-inventory.ts 的取消语义）。 */
  runtimeCancelInstall: "runtimes:cancel-install",
  /** 重置并重新安装（内核的幂等链路，需联网、可能几分钟）。返回更新后的完整清单。 */
  runtimeReset: "runtimes:reset",
  /* ── 工作区剧本（Playbook，#719）──────────────────────────────── */
  /**
   * 列出当前工作区的剧本：`{ ok:true, playbooks, skipped, root, hasWorkspace:true }`。
   * 无工作区时返回 `{ ok:false, reason:"no-workspace", message }`，不静默读默认目录。
   */
  playbookList: "playbook:list",
  /**
   * 保存（新建或覆盖）一份剧本：入参 `{ id?, name, description, quick, inputs, body }`。
   * 成功返回 `{ ok:true, playbook }`；失败 `{ ok:false, reason, message }`。
   */
  playbookSave: "playbook:save",
  /** 删除一份剧本：入参 `{ id }`，成功 `{ ok:true, id }`。 */
  playbookDelete: "playbook:delete",
  /** 内置示例（3 个，不写盘）：`{ ok:true, samples }`。 */
  playbookSamples: "playbook:samples",
  /**
   * 校验输入并组装剧本提示词：入参 `{ id, inputs }`，
   * 成功 `{ ok:true, prompt, playbook:{ id, name } }`。
   */
  playbookCompose: "playbook:compose",
  /**
   * 在当前工作区新建任务并运行剧本：入参 `{ id, inputs }`，
   * 成功 `{ ok:true, sessionId, playbook:{ id, name } }`。
   * 模型不可用 / 剧本缺失 / 输入不合法一律 `{ ok:false, reason, message }`（不 throw）。
   */
  playbookRun: "playbook:run",
  /* ── 批量文档工作台（#735/#736）─────────────────────────────────── */
  /**
   * 列出当前工作区可批量处理的文档（`.docx/.md/.markdown/.txt`）。
   * 工作区根只取 daemon 的 `currentBucket.cwd`；空工作区 / 临时任务目录回
   * `{ ok:false, reason:"no-workspace", message }`，不静默读默认目录。
   */
  batchDocsListFiles: "batch-docs:list-files",
  /**
   * 开始一次批量任务：入参 `{ paths, mode, instruction?, playbook?: { id, inputs } }`。
   * 若带 `playbook`，先用 `composePlaybookRun` 组装提示词作为指令；受理即返回
   * `{ ok:true, jobId, job }`，逐份进度经 PUSH.batchDocsEvent 推送。
   * 可预期失败（无工作区 / 无模型 / busy / 校验不通过）一律 `{ ok:false, reason, message }`。
   */
  batchDocsStart: "batch-docs:start",
  /** 读取批量任务状态：入参 `{ jobId? }`，返回 `{ ok:true, job, jobs, activeJobId? }`。 */
  batchDocsState: "batch-docs:state",
  /** 取消进行中的批量任务：入参 `{ jobId }`，不存在回 `{ ok:false, reason:"not-found" }`。 */
  batchDocsCancel: "batch-docs:cancel",
  /**
   * 接受逐份或全部已完成的结果：入参 `{ jobId, index?, all? }`。
   * 文本先存旧版本再原子写回；哈希不等标 `stale` 不写；docx 生成新文件不改原版；
   * report 模式只改状态不写盘。
   */
  batchDocsAccept: "batch-docs:accept",
  /** 拒绝逐份或全部结果：入参 `{ jobId, index?, all? }`；不碰磁盘，已接受不可撤回。 */
  batchDocsReject: "batch-docs:reject",
  /** 导出 report 模式的汇总 Markdown 到工作区：入参 `{ jobId }`。 */
  batchDocsExport: "batch-docs:export",
  /* ── 文档模板工坊（#755）─────────────────────────────────────────── */
  /**
   * 列出当前工作区的模板：`{ ok:true, templates, unloaded, warnings, root, hasWorkspace }`。
   * 空工作区 / 临时任务目录回 `{ ok:false, reason:"no-workspace", message }`。
   */
  templatesList: "templates:list",
  /**
   * 读取一份模板（含字段与正文/提取文本）：入参 `{ id }`。
   * 成功 `{ ok:true, template }`；失败 `{ ok:false, reason, message }`。
   */
  templatesRead: "templates:read",
  /**
   * 新建或编辑模板：入参 `{ id?, name, description?, outputPattern?, fields?, ext?, body? }`。
   * 文本模板可写正文；已有模板编辑正文前先存旧版本；`.docx` 模板只更新元数据。
   */
  templatesSave: "templates:save",
  /** 从工作区导入 `.docx/.md/.txt` 作为模板：入参 `{ sourcePath, name?, description?, outputPattern? }`。 */
  templatesImport: "templates:import",
  /** 删除模板正文与侧车元数据：入参 `{ id }`；不动已生成文件与版本历史。 */
  templatesDelete: "templates:delete",
  /** 文本预览：入参 `{ id, values }`，成功 `{ ok:true, text }`（docx 为文本预览，不是版式预览）。 */
  templatesPreview: "templates:preview",
  /**
   * 从模板生成：入参 `{ id, source?:"manual"|"csv", values?, csvText?, outputDir?, pattern? }`。
   * 先校验全部行 → 暂存渲染 → 排他提交；失败不留半成品、不覆盖已有文件。
   */
  templatesGenerate: "templates:generate",
  /* ── 资料抽取台（#771）───────────────────────────────────────────── */
  /**
   * 列出当前工作区可抽取的文档（`.pdf/.docx/.md/.markdown/.txt`）。
   * 工作区根只取 daemon 的 `currentBucket.cwd`；空工作区 / 临时任务目录回
   * `{ ok:false, reason:"no-workspace", message }`，不静默读默认目录。
   */
  extractListFiles: "extract:list-files",
  /**
   * 列出抽取方案与内置示例：`{ ok:true, schemas, unloaded, samples, root }`。
   * 内置示例只读返回、不自动写盘；坏文件进 `unloaded` 不拖垮列表。
   */
  extractListSchemas: "extract:list-schemas",
  /**
   * 新建或编辑抽取方案：入参 `{ id?, name, description?, instruction?, fields }`。
   * 新建重名自动编号；原子写盘；成功 `{ ok:true, updated, schema }`。
   */
  extractSaveSchema: "extract:save-schema",
  /** 删除抽取方案：入参 `{ id }`；只删 `.zerowork/extractors/<id>.json`，不动导出结果。 */
  extractDeleteSchema: "extract:delete-schema",
  /**
   * 开始一次资料抽取：入参 `{ paths, schema?, schemaId?, instruction? }`。
   * 可预期失败（无工作区 / 无模型 / busy / 校验不通过）一律 `{ ok:false, reason, message }`；
   * 受理即返回 `{ ok:true, jobId, job }`，逐份进度经 PUSH.extractEvent 推送。
   */
  extractStart: "extract:start",
  /** 读取抽取任务状态：入参 `{ jobId? }`，返回 `{ ok:true, job, jobs, activeJobId? }`（按工作区隔离）。 */
  extractState: "extract:state",
  /** 取消进行中的抽取任务：入参 `{ jobId }`；已完成的行仍可编辑 / 导出。 */
  extractCancel: "extract:cancel",
  /**
   * 手动修改结果单元格：入参 `{ jobId, rowIndex, fieldKey, value }`。
   * 仅作业非 running 时允许；值 trim / 截断 2000 字，状态置 edited 并保留引文。
   */
  extractUpdateCell: "extract:update-cell",
  /** 勾选 / 取消勾选一行是否纳入导出：入参 `{ jobId, rowIndex, included }`。 */
  extractSetIncluded: "extract:set-included",
  /**
   * 导出抽取结果到工作区（默认 `抽取结果/`）：入参 `{ jobId, format?:"csv"|"xlsx", outputDir? }`。
   * 只导出勾选行；文件名重名追加编号、排他写不覆盖；失败不留半成品。
   */
  extractExport: "extract:export",
  /* ── 文档审阅规则台（#783）─────────────────────────────────────── */
  /**
   * 列出当前工作区可审阅的文档（`.pdf/.docx/.md/.markdown/.txt`）。
   * 空工作区 / 临时任务目录回 `{ ok:false, reason:"no-workspace", message }`。
   */
  reviewListFiles: "review:list-files",
  /**
   * 列出审阅规则包与内置示例：`{ ok:true, rulesets, unloaded, samples, root }`。
   * 内置示例只读返回、不自动写盘；坏文件进 `unloaded` 不拖垮列表。
   */
  reviewListRulesets: "review:list-rulesets",
  /**
   * 新建或编辑审阅规则包：入参 `{ id?, name, description?, instruction?, rules }`。
   * 新建重名自动编号；原子写盘；成功 `{ ok:true, updated, ruleset }`。
   */
  reviewSaveRuleset: "review:save-ruleset",
  /** 删除审阅规则包：入参 `{ id }`；只删 `.zerowork/review-rules/<id>.json`，不动已导出报告。 */
  reviewDeleteRuleset: "review:delete-ruleset",
  /**
   * 开始一次文档审阅：入参 `{ paths, ruleset?, rulesetId?, instruction? }`。
   * 可预期失败（无工作区 / 无模型 / busy / 校验不通过）一律 `{ ok:false, reason, message }`；
   * 受理即返回 `{ ok:true, jobId, job }`，逐份进度经 PUSH.reviewEvent 推送。
   */
  reviewStart: "review:start",
  /** 读取审阅任务状态：入参 `{ jobId? }`，返回 `{ ok:true, job, jobs, activeJobId? }`（按工作区隔离）。 */
  reviewState: "review:state",
  /** 取消进行中的审阅任务：入参 `{ jobId }`；已完成的文档仍可采纳 / 忽略与导出。 */
  reviewCancel: "review:cancel",
  /**
   * 逐条采纳 / 忽略发现：入参 `{ jobId, fileIndex, findingIndex, included }`。
   * 仅作业非 running 时允许；返回更新后的公开状态。
   */
  reviewSetFindingIncluded: "review:set-finding-included",
  /**
   * 导出 Markdown 审阅报告到工作区（默认 `审阅报告/`）：入参 `{ jobId, outputDir? }`。
   * 只输出已采纳发现正文；文件名重名追加编号、排他写不覆盖；失败不留半成品。
   */
  reviewExport: "review:export",
  /* ── 脱敏工作台（#798）────────────────────────────────────────── */
  /** 列出当前工作区可脱敏的文档（`.docx/.md/.markdown/.txt`）。 */
  redactionListFiles: "redaction:list-files",
  /** 列出脱敏方案与内置示例：`{ ok:true, profiles, unloaded, samples, root }`。 */
  redactionListProfiles: "redaction:list-profiles",
  /** 新建或编辑脱敏方案：入参 `{ id?, name, description?, categories, customTerms }`。 */
  redactionSaveProfile: "redaction:save-profile",
  /** 删除脱敏方案：入参 `{ id }`；只删 `.zerowork/redaction-profiles/<id>.json`。 */
  redactionDeleteProfile: "redaction:delete-profile",
  /** 开始一次本地扫描：入参 `{ paths, profile }`；受理即返回 `{ ok:true, jobId, job }`。 */
  redactionStart: "redaction:start",
  /** 读取脱敏任务状态：入参 `{ jobId? }`，按工作区隔离。 */
  redactionState: "redaction:state",
  /** 取消进行中的脱敏任务：入参 `{ jobId }`。 */
  redactionCancel: "redaction:cancel",
  /** 逐条切换命中决策：入参 `{ jobId, fileIndex, hitIndex, action }`（action 为 redact / keep）。 */
  redactionSetHitAction: "redaction:set-hit-action",
  /** 批量设置命中决策：入参 `{ jobId, fileIndex?, action }`。 */
  redactionSetAllHits: "redaction:set-all-hits",
  /** 导出脱敏副本到工作区（默认 `脱敏结果/`）：入参 `{ jobId, outputDir? }`。 */
  redactionExport: "redaction:export",
  /* ── 双语对照翻译台（#817）────────────────────────────────────── */
  /** 列出当前工作区可翻译的文档（`.docx/.md/.markdown/.txt`）。 */
  translationListFiles: "translation:list-files",
  /** 列出术语表与内置示例：`{ ok:true, glossaries, unloaded, samples, root }`。 */
  translationListGlossaries: "translation:list-glossaries",
  /** 新建或编辑术语表：入参 `{ id?, name, description?, entries }`。 */
  translationSaveGlossary: "translation:save-glossary",
  /** 删除术语表：入参 `{ id }`；只删 `.zerowork/glossaries/<id>.json`。 */
  translationDeleteGlossary: "translation:delete-glossary",
  /** 开始一次翻译：入参 `{ paths, targetLanguage, sourceLanguage?, glossary?, instruction? }`；受理即返回 `{ ok:true, jobId, job }`。 */
  translationStart: "translation:start",
  /** 读取翻译任务状态：入参 `{ jobId? }`，按工作区隔离。 */
  translationState: "translation:state",
  /** 取消进行中的翻译任务：入参 `{ jobId }`。 */
  translationCancel: "translation:cancel",
  /** 保存手动编辑的译文：入参 `{ jobId, fileIndex, paragraphId, text }`。 */
  translationUpdateParagraph: "translation:update-paragraph",
  /** 重译单个段落：入参 `{ jobId, fileIndex, paragraphId }`。 */
  translationRetranslateParagraph: "translation:retranslate-paragraph",
  /** 导出双语文档到工作区（默认 `双语结果/`）：入参 `{ jobId, outputDir? }`。 */
  translationExport: "translation:export",
  /* ── 定时任务 ─────────────────────────────────────────────────── */
  /** 全部定时任务（管理页列表）。 */
  automationList: "automation:list",
  /**
   * 新建或编辑定时任务（AutomationSaveInput：新建不带 id，编辑带 id）。
   * 返回落盘后的完整任务（status / nextRunAt / 时间戳由 daemon 算好）。
   */
  automationSave: "automation:save",
  /** 删除定时任务。正在运行（含排队中）的任务由 daemon 拒删。 */
  automationDelete: "automation:delete",
  /** 启停切换（active ↔ paused；missed 重新启用走这里）。返回切换后的任务。 */
  automationToggle: "automation:toggle",
  /** 立即运行一次（进同一串行队列，不影响既有 nextRunAt 的周期语义）。 */
  automationRunNow: "automation:run-now",
  /**
   * 预览文件触发器当前会匹配到哪些文件（入参 `{ cwd, fileTrigger }`）。
   * 纯只读遍历，不写盘、不读文件正文、不触发运行；返回
   * `{ ok:true, files, scanned, truncated }` 或 `{ ok:false, reason, message }`。
   */
  automationPreviewWatch: "automation:preview-watch",
  /* ── 模型对比（一问多答）───────────────────────────────────────── */
  /**
   * 开始一轮对比：同一个问题**并行**问 2–4 个模型（入参 `[models, prompt]`，
   * models 是模型 key 数组）。
   *
   * **受理即返回**（`{ ok:true, runId }`），答案不在这条通道的返回值里 ——
   * 各列的流式与终态全部经 PUSH.compareEvent 推。理由：一轮对比要跑几十秒，
   * 挂在 invoke 上等于让渲染层干等；而列与列之间必须能各自到达、各自失败，
   * 逐列事件才是它们的自然载体（同 session:prompt 的「结果走推送」口径）。
   *
   * 可预期的失败（模型个数越界 / 重复模型 / 问题为空）**用返回值表达**
   * （`{ ok:false, error }`），不 throw —— 口径同 settings:test-model。
   */
  compareStart: "compare:start",
  /**
   * 取消一轮对比（入参 `[runId]`），**同时收掉所有列**（含还在排队等空位的）。
   * runId 不认识时如实报 `{ ok:false, error }`（多半是已经跑完了）。
   */
  compareAbort: "compare:abort",
  /**
   * 把对比里满意的一列「留为会话」（入参 `[runId, columnId]`，只对**已答完**
   * （done）的列受理）。返回 `{ ok:true, path, title } | { ok:false, error }` ——
   * 与本组其它通道同口径，可预期的失败（记录不在了 / 已留过 / 正在留）用返回值
   * 表达，不 throw。
   *
   * daemon 做四件事（顺序与理由见任务 prereq 的「推荐实现路径」）：从该列的
   * 会话文件分叉到 leaf → **剔除 `compare_run` 标记并重接 parentId**（标记会随
   * pi 的分叉整链复制，不剔除则新会话被列表与统计双重过滤；它还是第一条 user
   * 消息的父节点，只删不重接会令链断、resume 时静默丢对话）→ 改写 header.cwd
   * 为用户当前工作空间（compare 目录不是合法工作空间）→ 起标题
   * `{模型名} · {问题摘要}` 并记 parentSession。成功后新会话经既有的
   * PUSH.taskListChanged 进侧栏（对比列本身依旧即弃，「不进历史」的承诺不变）。
   *
   * **为什么不借道 PUSH.compareEvent**：那是 daemon→renderer 的**列事件流**，
   * 方向反了 —— 「留为会话」是 renderer 发起的请求-响应动作，需要同步拿到
   * path / title（「去这条会话 →」要拿 path 去 resumeSession）；往列事件通道里
   * 加 keep 结果还会触发 kind 清单契约测试的两端同步要求，无谓扩大面。
   */
  compareKeep: "compare:keep",
  /* ── 计划书（Plan Book）────────────────────────────────────────── */
  /**
   * 读当前会话的计划书。`(sessionId)` → 计划对象或 `null`。
   *
   * 计划书是本机产物：`<configDir>/plans/<sessionId>.json`。不存在 / 损坏 /
   * 形状不符一律回 `null`（界面显示空态），**不 reject** —— 读失败不该打断界面。
   * 形状：`{ sessionId, title, steps: [{ id, text, done }], capturedEntryId?,
   * updatedAt, approvedAt?, approvedVersionId?, versions: [...] }`。
   */
  getPlan: "plans:get",
  /**
   * 保存一份计划书。`(sessionId, input)` → 保存后的完整计划。
   *
   * `input = { title?, steps: [{ id?, text, done? }], capturedEntryId?, source }`，
   * `source` ∈ `agent`（自动捕获） / `manual`（手动编辑）。
   * daemon 校验后**把快照追加进 versions**（最多 20 版，丢最旧）。
   * 非法输入（sessionId 带路径分隔符 / 空步骤 / 正文超 500 字 / 步骤超 50 /
   * 未知 source）**抛错并带原因** —— 写进去的必须能原样读回来。
   */
  savePlan: "plans:save",
  /**
   * 批准当前（或指定）版本。`(sessionId, versionId?)` → 更新后的计划。
   * 计划书或指定版本不存在时抛错（批准一个不存在的东西是配置错误）。
   */
  approvePlan: "plans:approve",
  /** 删除一份计划书。`(sessionId)` → `{ ok: true }`。幂等。 */
  deletePlan: "plans:delete",
  /**
   * #342 第十七轮 F6：上次退出是否干净。main 侧 handler 读 last-exit.json
   * （上次 before-quit 写下的 clean 标记），返回 { unclean } 并消费标记。
   * 挂 INVOKE：这是一次查询动作（渲染层首启拉一次），不是推送。
   */
  lastExit: "app:last-exit",
  /**
   * #354 第十九轮 F6：复制会话。daemon 侧复制 jsonl 文件、重写 header 的
   * id/title（标题加「 (副本)」），返回新会话 path。副本是独立文件，
   * 原会话不受影响。
   */
  sessionCopy: "session:copy",
  /**
   * #354 第十九轮 F7：空会话清理。count 查询（确认摘要数据源）与
   * purge 执行（渲染层确认后才调）两段式；purge 只删传入清单里
   * 仍然满足「空 + 临时 + 未归档」的，服务端二次校验。
   */
  emptySessionsCount: "session:empty-count",
  purgeEmptySessions: "session:purge-empty",
  /**
   * #390 第二十三轮 F1/F2：会话数据备份与恢复。归档格式 .zwbackups =
   * JSON Lines（每行 {name, content}，name 为 sessions/ 下的相对路径）——
   * 零依赖（Node 无内置 tar/zip），纯文本可读、可 grep、可部分恢复。
   *   backupSessions()   → { archivePath, count }（写 CONFIG_DIR/backups/）
   *   restoreSessions(p) → { restored, skipped }（同名跳过，预览后确认调用）
   *   listBackups()      → [{ name, size, mtime }]
   */
  backupSessions: "session:backup",
  restoreSessions: "session:restore",
  listBackups: "session:backups-list",
  /** #662 第四十八轮 F3：删除指定备份（路径须在 backups/ 目录内）。 */
  deleteBackup: "session:backups-delete",
  /**
   * #390 第二十三轮 F3：导入外部会话 jsonl（校验 header.type==="session"）。
   *   importSession(sourcePath) → { path, title }
   */
  importSession: "session:import",
  importSessionContent: "session:import-content",
  /**
   * #390 第二十三轮 F4/F5：全量 Markdown 导出与数据体检。
   *   exportAllMarkdown()      → { ok, failed, dir }
   *   dataHealth()             → { total, empty, oversized, corrupt, unnamed }
   */
  exportAllMarkdown: "session:export-all",
  dataHealth: "session:health",
  /**
   * #390 第二十三轮 F6：sessions/ 目录绝对路径（数据管理页显示 + 打开）。
   * main 本地应答（getSessionsDir 是 daemon 内部函数，路径本机语义）。
   */
  sessionsDir: "session:dir"
};
const PUSH = {
  /** 会话事件流。payload 为 SessionEventEnvelope（sessionId 路由键 + 事件本体）。 */
  sessionEvent: "session:event",
  /**
   * 任务列表有变更（run 开始/结束、会话增删改），payload 为**完整最新列表**
   * （与 INVOKE.sessionList 同元素类型），renderer 收到直接替换本地 state。
   *
   * 为什么新推一条而不是沿用旧机制：现状是 renderer 在 run_finished 事件里
   * 重新 invoke sessionList 拉取（拉式），run 开始/结束都要刷新 running 标记后，
   * 拉式得在两类事件里各挂一次重拉、每个 run 边界多一次往返，且刷新时机
   * 依赖 renderer 记得订阅；daemon 是列表真相的持有者，变了就推是单向数据流。
   * 为什么全量而非增量：列表条数小（几十到几百条小对象），增量协议要为
   * 增/删/改/排序各写一套；daemon 已把 title/current/running 组装好，
   * 全量替换与重拉等价但少一次往返。首屏仍走 invoke 主动拉一次。
   */
  taskListChanged: "session:list-changed",
  /** daemon 请求 UI 交互，需要 renderer 用 INVOKE.uiResponse 应答。 */
  uiRequest: "ui:request",
  /** 主进程 → 渲染层：second-instance 携带的启动参数（如 --new "提问"）。 */
  appLaunch: "app:launch",
  /**
   * 主进程 → 渲染层：用户点了「任务完成」的系统通知（#422）。
   * payload 为 `{ sessionId }` —— **不含会话标题或正文**（主进程旁路不读会话
   * 文件）。窗口此时已由主进程显示并聚焦，渲染层只需按 id/path 找到任务并恢复。
   */
  notificationClick: "desktop:notification-click",
  /** 权限审批请求，需要用 INVOKE.permissionResponse 应答。 */
  permissionRequest: "permission:request",
  /** 结构化提问请求（questionnaire 工具），需要用 INVOKE.questionnaireResponse 应答。 */
  questionnaireRequest: "questionnaire:request",
  /** daemon 就绪。renderer 收到后才拉 snapshot。 */
  daemonReady: "daemon:ready",
  /**
   * daemon 挂了。UI 应进入不可用态并提示重启。
   * 不做自动重连——试用阶段静默重连会掩盖真问题（让它响亮地失败）。
   */
  daemonDown: "daemon:down",
  /** 定时任务事件（数据变更 / 一次运行结束），payload 为 AutomationEvent。 */
  automationEvent: "automation:event",
  /**
   * 托管运行时安装进度（payload 为 RuntimeInstallProgress）。
   * 安装跑在 daemon、可能持续几分钟；进度走推送而非 invoke 返回值，
   * 于是用户切走设置页再切回来仍能看到「正在安装」，终态也由推送触发回读清单。
   */
  runtimeInstallProgress: "runtimes:install-progress",
  /**
   * 模型对比的列事件流。payload 为 `{ runId, columnId?, kind, ... }`。
   *
   * ### 为什么不复用 PUSH.sessionEvent
   *
   * 把对比会话接进 `sessionEvent` 是最省事的路（事件、状态归约、渲染全都白拿），
   * **必须拒绝**。三条后果都有 `file:line` 支撑（见 `.trellis/tasks/` 的本任务
   * design.md §二）：
   *
   * ① **用量统计串台**：`ObservabilityStore.currentRun` 是**单槽**
   *    （observability.js:162）——`run_started` 无条件覆写、`assistant_done` 归属
   *    「最后一个 run_started 的会话」、`finishRun` 无条件清空（:409 / :418 / :482）。
   *    N 列并行时后起的列会抢走先起列的归属，**先收尾的列会把别的列永远留在
   *    `status: "running"`** —— 而这正好出现在「比较用量」这个功能自己的面板上。
   * ② **全局副作用对每列各跑一次**：`pushTaskListChanged()`、**`evictIdleHosts()`**
   *    （会真的 dispose 掉**别的桶**的宿主）、`teamRegistry.settleRunningMembers`、
   *    `emitSessionStats`（session-files.js:1883-1902）。
   * ③ **渲染层不会重渲染**：后台会话的事件被折进 `viewCacheRef`（**ref**，
   *    app.js:68491 / 68572），症状是「跑完了、屏幕上一动不动」。
   *
   * 代价如实说明：对比列**没有** `session_stats` / 上下文用量 / 诊断面板，
   * 耗时与用量由渲染层按列自算（数据本就在事件里）—— v1 接受。
   *
   * ### kind 取值清单（渲染层靠它归约，加新值要同步 renderer 的归约器）
   *
   *   column_queued     该列已登记，等并发空位（**不带秒数**：排队不计入耗时）
   *   column_started    该列真的开始跑了 —— 耗时从这一刻起算，不含排队
   *   text_delta        正文增量 `{ delta, messageId }`
   *   thinking_delta    思考增量 `{ delta, messageId }`
   *   assistant_done    该列出答案了 `{ message: { text, thinking?, usage?, at } }`
   *   column_failed     该列失败 `{ error }`（含超时、模型不可用、没有产出）
   *   column_cancelled  该列被取消（含排队中被整体取消的那一种）
   *   run_finished      整轮收尾（**不带 columnId**）`{ outcome, elapsedMs, columns }`
   *
   * 每列**恰好一条**终态（`assistant_done` / `column_failed` / `column_cancelled`）
   * 是编排层的契约：界面上不存在「一直转、收不掉」的列。
   */
  compareEvent: "compare:event",
  /**
   * 主进程 → 浮窗：唤起时读到的剪贴板文本 `{ text }`。
   * 只在浮窗显示那一刻推一次；不做后台监听、不推送历史。
   */
  quickClipboard: "quick:clipboard",
  /**
   * 速令事件流（daemon → 渲染层）：`{ runId, type:"delta"|"done"|"error"|"cancelled",
   * text?, message? }`。与 compareEvent 同一条边界：**不走 sessionEvent**
   * （理由见 compareEvent 上方），一次性调用不碰会话状态、用量与台账。
   */
  quickEvent: "quick:event",
  /**
   * 批量文档事件流（daemon → 渲染层）：`{ type:"file", jobId, index, file }` 与
   * `{ type:"job", jobId, status, counts }`。与 quickEvent / compareEvent 同一条
   * 边界：**不走 sessionEvent**（一次性调用不碰会话状态、用量与台账）。
   * 公开载荷不含 absPath / originalText / 文档正文审计。
   */
  batchDocsEvent: "batch-docs:event",
  /**
   * 资料抽取事件流（daemon → 渲染层）：`{ type:"file", jobId, index, file }` 与
   * `{ type:"job", jobId, status, counts }`。与 batchDocsEvent 同一条边界：
   * **不走 sessionEvent**（一次性调用不碰会话状态、用量与台账）。
   * 公开载荷不含 absPath / 原文；审计与事件日志不记字段值。
   */
  extractEvent: "extract:event",
  /**
   * 文档审阅事件流（daemon → 渲染层）：`{ type:"file", jobId, index, file }` 与
   * `{ type:"job", jobId, status, counts }`。与 extractEvent 同一条边界：
   * **不走 sessionEvent**（一次性调用不碰会话状态、用量与台账）。
   * 公开载荷不含 absPath / 原文；审计与事件日志不记引文 / 评论 / 建议。
   */
  reviewEvent: "review:event",
  /**
   * 脱敏事件流（daemon → 渲染层）：`{ type:"file", jobId, index, file }` 与
   * `{ type:"job", jobId, status, counts }`。不走 sessionEvent；公开载荷不含
   * 绝对路径与原文。
   */
  redactionEvent: "redaction:event",
  /**
   * 双语对照翻译台事件流（daemon → 渲染层）：`{ type:"file", jobId, index, file }` 与
   * `{ type:"job", jobId, status, counts }`。不走 sessionEvent；公开载荷不含
   * 绝对路径与 sha256；审计与事件日志不记原文 / 译文 / 术语正文 / 补充要求。
   */
  translationEvent: "translation:event"
};
const DEFAULT_GLOBAL_SHORTCUT = "Shift+Alt+W";
/** 速令浮窗的默认全局热键（#706）：与主窗口唤起键 `Shift+Alt+W` 刻意错开。 */
const DEFAULT_QUICK_SHORTCUT = "Shift+Alt+Q";
export {
  DEFAULT_GLOBAL_SHORTCUT,
  DEFAULT_QUICK_SHORTCUT,
  INVOKE,
  LEGACY_DOC_EXTENSIONS,
  OFFICE_EXTENSIONS,
  PDF_EXTENSION,
  PUSH,
  docKindOf,
};
