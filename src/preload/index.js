import { contextBridge, ipcRenderer, webUtils } from "electron";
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
   * 应用退出前的统一收尾。**只是与 shared/ipc.js 保持逐条一致的表项**
   * （两份手工副本由单测钉住）；这里**不提供 API 方法** —— 它只由 main 的
   * `before-quit` 直接调用，渲染层不该能触发批量关闭会话。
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
   * 停用 / 恢复一位专家（#426）：用户级偏好，不改专家定义、不删文件。
   * payload `[expertId, disabled]`，返回新的完整停用清单。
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
   * 开启后 write / edit 变成待审建议（不落盘），阻塞原因见 daemon/doc-edits.js。
   */
  setDocEditMode: "session:set-doc-edit-mode",
  /** 待审修订建议列表（元数据，按创建时间倒序）。 */
  listDocEdits: "session:list-doc-edits",
  /** 读一条完整建议（before / after / ops / hunks）。入参 id。 */
  readDocEdit: "session:read-doc-edit",
  /**
   * 接受一条待审建议并按选中的 hunk 写回（#458）。payload `[id, hunkIds]`。
   * 原文已变化、或写前留不下旧版本时**不写文件**（见 shared/ipc.js 同名字段）。
   */
  applyDocEdit: "session:apply-doc-edit",
  /** 拒绝一条待审建议：丢弃整条建议、不碰目标文件。入参 id。 */
  rejectDocEdit: "session:reject-doc-edit",
  /** 删除一条建议。入参 id。 */
  deleteDocEdit: "session:delete-doc-edit",
  /** 成稿工作台（#617）：来源包与草稿。全文不跨 IPC。 */
  collectReportSources: "reports:collect-sources",
  listReportDrafts: "reports:list",
  readReportDraft: "reports:read",
  updateReportDraft: "reports:update",
  composeReportDraft: "reports:compose",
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
   * 首页「继续推进」的交接摘要（拉式，刻意不进 sessionList 热路径 —— 那是
   * 每次 run 边界都推的通道，读文件的开销不能挂上去）。与 shared/ipc.js 的
   * 注释同源（两份手工副本，ipc 单测守一致性）。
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
  sessionExportTxt: "session:export-txt",
  exportsList: "exports:list",
  /** 使用统计分享卡：渲染层把 canvas 生成的 PNG（dataURL）落进 exports/ 目录。 */
  statsShare: "stats:share",
  /** UI 缩放（#300 F10）：读写 preferences.uiScale（80–150 整数百分比）。 */
  getUiScale: "settings:get-ui-scale",
  setUiScale: "settings:set-ui-scale",
  /**
   * 导出为 Markdown：把当前分支渲染成可移植文档，落在同一个 exports/ 目录下。
   * 与 sessionExport（HTML）同形：path 定位会话，返回 { outputPath }。
   */
  sessionExportMarkdown: "session:export-markdown",
  sessionPlainText: "session:plain-text",
  /**
   * 资料库：汇总全部会话交付过的产物（跨会话去重，带来源会话与失效标记）。
   * **拉式**：只在用户打开资料库页面时调用。
   */
  libraryList: "library:list",
  /**
   * 文件时光机：Agent 用 write / edit 覆盖过的文件清单 / 某一版正文 / 还原。
   * **拉式**（打开「文件历史」页面时读）。与 shared/ipc.js 的注释同源
   *（两份手工副本，ipc 单测守一致性）。
   */
  fileHistoryList: "versions:list",
  /** 读一个文件的版本元数据 +（可选）某一版正文。入参 `{ key, id? }`。 */
  fileHistoryRead: "versions:read",
  /** 还原到某一版。入参 `{ key, id }`。 */
  fileHistoryRestore: "versions:restore",
  /**
   * 文档对照台（#667）：工作区文件来源清单 / 对照两份文档。
   * 工作区根由 daemon 取 `currentBucket.cwd`，渲染层只传相对路径。
   * 与 shared/ipc.js 的注释同源（两份手工副本，ipc 单测守一致性）。
   */
  docCompareListFiles: "doc-compare:list-files",
  docCompare: "doc-compare:compare",
  /** 列出一条对照已保存的 AI 变更说明。入参 `{ id }`，失败用 ok:false 表达。 */
  docCompareExplanations: "doc-compare:explanations",
  /** 把一条对照记录导出成 .docx 审阅单。入参 `{ id }`。 */
  docCompareExport: "doc-compare:export-review",
  /**
   * 变更审阅台：按**变更**列队（文件历史按文件）。**拉式**（打开页面时读），
   * 只读版本 meta、不读正文。与 shared/ipc.js 的注释同源（两份手工副本，
   * ipc 单测守一致性）。
   */
  reviewList: "review:list",
  /** 读一条变更的改前/现在并算 diff。入参 `{ key, versionId }`，失败用 ok:false 表达。 */
  reviewRead: "review:read",
  /** 标记已阅。入参 `{ key, versionId }`；版本已过期返回 `{ ok:false, reason:"stale" }`。 */
  reviewMark: "review:mark",
  /**
   * 项目（projects.json 索引）：会话 + 产物 + 常驻指令的活页夹，与工作空间
   * （磁盘目录）正交。**拉式**（打开项目视图时读）；归属变化复用
   * taskListChanged 推送。与 shared/ipc.js 的注释同源（两份手工副本，ipc 单测
   * 守一致性）。
   */
  projectsList: "projects:list",
  /** 建项目（name 非空）。色按现存数轮转。返回完整项目对象。 */
  projectsCreate: "projects:create",
  /** 改名（name 非空）。id 定位。 */
  projectsRename: "projects:rename",
  /** 解散项目：只解除组织引用，会话与文件都不动。返回被解除的会话路径。 */
  projectsDelete: "projects:delete",
  /** 换项目色（0..5 对应 --cat-1..6，越界拒绝）。 */
  projectsSetColor: "projects:set-color",
  /** 常驻指令（≤2000 字）：该项目每个用户会话每轮 systemPrompt 的追加段。 */
  projectsSetInstructions: "projects:set-instructions",
  /** 会话归入 / 移出项目（projectId 为 null = 移出；跨项目自动迁移）。 */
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
  artifactDelete: "artifact:delete",
  artifactRename: "artifact:rename",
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
   * 读外观主题档位（"system" | "light" | "dark"）。未配置时 daemon 回 "light"：
   * 存量用户升级后界面保持浅色不变，「跟随系统」是设置项里的显式选择。
   * 注意：本表与 src/shared/ipc.js 是两份手工同步的副本（preload 不 import
   * shared 模块的既有架构），改通道名两处都要改。
   */
  getThemePreference: "settings:get-theme",
  /** 写外观档位。落盘（daemon）与 nativeTheme 生效（main）在一次 invoke 内完成。 */
  setThemePreference: "settings:set-theme",
  /* ── 提示词模板（与 shared/ipc.js 手工同步的副本表） ──────────── */
  /** 读用户自定义的开局模板；未配置时为空数组（干净配置下首屏不变）。 */
  getStarterPrompts: "settings:get-starter-prompts",
  /** 写开局模板；非法形状由 daemon 拒绝（写进去的必须能原样读回来）。 */
  setStarterPrompts: "settings:set-starter-prompts",
  /* ── 命令面板的记忆（与 shared/ipc.js 手工同步的副本表） ──────── */
  /** 读命令面板的收藏与常用分（{ favorites, usage }）；未配置时为空记忆。 */
  getPaletteMemory: "settings:get-palette-memory",
  /** 写命令面板的记忆；非法形状由 daemon 拒绝（写进去的必须能原样读回来）。 */
  setPaletteMemory: "settings:set-palette-memory",
  /* ── 更新渠道与更新器（与 shared/ipc.js 手工同步的副本表） ────── */
  getUpdateChannel: "settings:get-update-channel",
  setUpdateChannel: "settings:set-update-channel",
  getProxy: "settings:get-proxy",
  setProxy: "settings:set-proxy",
  /* ── 确定性 hooks（与 shared/ipc.js 手工同步的副本表） ─────────── */
  getHooks: "hooks:get",
  setHooksUser: "hooks:set-user",
  setHooksTrusted: "hooks:set-trusted",
  testHook: "hooks:test",
  importHooks: "hooks:import",
  appVersion: "app:get-version",
  getUpdateState: "updates:get-state",
  checkForUpdates: "updates:check",
  installUpdate: "updates:install",
  downloadUpdate: "updates:download",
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
  /** 预览能力包（目录或 .zwpack）：不写盘、不安装，失败返回逐条 errors。 */
  packInspect: "packs:inspect",
  /** 安装能力包（同名旧版本原子替换；同名非能力包目录拒绝覆盖）。 */
  packInstall: "packs:install",
  /** 卸载能力包（只接受带 _pack.json 的安装目录）。 */
  packUninstall: "packs:uninstall",
  /** 已安装能力包列表。 */
  packList: "packs:list",
  /** 导出用户专家或已安装能力包为 .zwpack（内置专家拒绝）。 */
  packExport: "packs:export",
  /** 弹系统文件框选 .zwpack；用户取消返回 undefined。 */
  pickPackFile: "packs:pick-file",
  /** 弹保存框选导出目标；用户取消返回 undefined。 */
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
  /** 速令浮窗（#706）：显示/隐藏浮窗（main 本地应答）。 */
  quickToggle: "quick:toggle",
  /** 速令热键注册状态：`{ kind, accelerator, reason? }`（main 本地应答）。 */
  quickShortcutStatus: "quick:shortcut-status",
  /** 浮窗主动读一次当前剪贴板文本，返回 `{ text }`（不落盘、不写日志）。 */
  quickClipboardRead: "quick:clipboard-read",
  /** 速令一次性调用（#707）：入参 `{ text, action, instruction? }`，受理回 runId。 */
  quickRun: "quick:run",
  /** 取消一次进行中的速令（入参 `{ runId }`；不存在时 no-op）。 */
  quickCancel: "quick:cancel",
  /** 把速令结果存入当前工作区 `速记/`（入参 `{ text, result, action, modelKey? }`）。 */
  quickSaveNote: "quick:save-note",
  /** 从速令浮窗跳到主窗口新任务并预填（main 本地应答）。 */
  quickContinue: "quick:continue",
  /**
   * 桌面行为偏好（关闭窗口到托盘 / 完成任务时通知 / 开机自启，#422）。
   * main 本地应答，读写 main 独占的 desktop.json（与 preferences.json 分开）。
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
  /* ── 工作区剧本（Playbook，#719）—— 与 shared/ipc.js 手工副本同步 ── */
  /** 列出当前工作区的剧本（无工作区返回 no-workspace 失败）。 */
  playbookList: "playbook:list",
  /** 保存（新建或覆盖）一份剧本。 */
  playbookSave: "playbook:save",
  /** 删除一份剧本（入参 `{ id }`）。 */
  playbookDelete: "playbook:delete",
  /** 内置示例（不写盘）。 */
  playbookSamples: "playbook:samples",
  /** 校验输入并组装剧本提示词。 */
  playbookCompose: "playbook:compose",
  /** 在当前工作区新建任务并运行剧本（失败用 `{ ok:false, reason, message }`）。 */
  playbookRun: "playbook:run",
  /* ── 批量文档工作台（与 shared/ipc.js 手工副本同步）────────────── */
  /** 列出当前工作区可批量处理的文档（无工作区回 no-workspace 失败）。 */
  batchDocsListFiles: "batch-docs:list-files",
  /** 开始一次批量任务（受理即返回 jobId，进度走 onBatchDocsEvent）。 */
  batchDocsStart: "batch-docs:start",
  /** 读取批量任务状态（入参 `{ jobId? }`）。 */
  batchDocsState: "batch-docs:state",
  /** 取消进行中的批量任务（入参 `{ jobId }`）。 */
  batchDocsCancel: "batch-docs:cancel",
  /** 接受逐份或全部已完成的结果（入参 `{ jobId, index?, all? }`）。 */
  batchDocsAccept: "batch-docs:accept",
  /** 拒绝逐份或全部结果（入参 `{ jobId, index?, all? }`）。 */
  batchDocsReject: "batch-docs:reject",
  /** 导出 report 模式的汇总 Markdown 到工作区（入参 `{ jobId }`）。 */
  batchDocsExport: "batch-docs:export",
  /* ── 文档模板工坊（与 shared/ipc.js 手工副本同步）──────────────── */
  /** 列出当前工作区模板（无工作区回 no-workspace 失败）。 */
  templatesList: "templates:list",
  /** 读取一份模板（含字段与提取文本）。 */
  templatesRead: "templates:read",
  /** 新建或编辑模板（文本模板可写正文；docx 只更新元数据）。 */
  templatesSave: "templates:save",
  /** 从工作区导入文档作为模板。 */
  templatesImport: "templates:import",
  /** 删除模板正文与元数据。 */
  templatesDelete: "templates:delete",
  /** 文本预览（docx 为提取文本预览）。 */
  templatesPreview: "templates:preview",
  /** 从模板批量生成文档（先校验 → 暂存 → 排他提交）。 */
  templatesGenerate: "templates:generate",
  /* ── 资料抽取台（与 shared/ipc.js 手工副本同步）────────────────── */
  /** 列出当前工作区可抽取的文档（无工作区回 no-workspace 失败）。 */
  extractListFiles: "extract:list-files",
  /** 列出抽取方案与内置示例。 */
  extractListSchemas: "extract:list-schemas",
  /** 新建或编辑抽取方案（原子写，重名新建自动编号）。 */
  extractSaveSchema: "extract:save-schema",
  /** 删除抽取方案。 */
  extractDeleteSchema: "extract:delete-schema",
  /** 开始一次资料抽取（受理即返回 jobId，进度走 onExtractEvent）。 */
  extractStart: "extract:start",
  /** 读取抽取任务状态（入参 `{ jobId? }`）。 */
  extractState: "extract:state",
  /** 取消进行中的抽取任务（入参 `{ jobId }`）。 */
  extractCancel: "extract:cancel",
  /** 手动修改结果单元格（入参 `{ jobId, rowIndex, fieldKey, value }`）。 */
  extractUpdateCell: "extract:update-cell",
  /** 勾选 / 取消勾选一行是否纳入导出（入参 `{ jobId, rowIndex, included }`）。 */
  extractSetIncluded: "extract:set-included",
  /** 导出抽取结果为 CSV / XLSX（入参 `{ jobId, format?, outputDir? }`）。 */
  extractExport: "extract:export",
  /* ── 文档审阅规则台（与 shared/ipc.js 手工副本同步）────────────── */
  /** 列出当前工作区可审阅的文档（无工作区回 no-workspace 失败）。 */
  reviewListFiles: "review:list-files",
  /** 列出审阅规则包与内置示例。 */
  reviewListRulesets: "review:list-rulesets",
  /** 新建或编辑审阅规则包（原子写，重名新建自动编号）。 */
  reviewSaveRuleset: "review:save-ruleset",
  /** 删除审阅规则包。 */
  reviewDeleteRuleset: "review:delete-ruleset",
  /** 开始一次文档审阅（受理即返回 jobId，进度走 onReviewEvent）。 */
  reviewStart: "review:start",
  /** 读取审阅任务状态（入参 `{ jobId? }`）。 */
  reviewState: "review:state",
  /** 取消进行中的审阅任务（入参 `{ jobId }`）。 */
  reviewCancel: "review:cancel",
  /** 逐条采纳 / 忽略发现（入参 `{ jobId, fileIndex, findingIndex, included }`）。 */
  reviewSetFindingIncluded: "review:set-finding-included",
  /** 导出 Markdown 审阅报告（入参 `{ jobId, outputDir? }`）。 */
  reviewExport: "review:export",
  /* ── 脱敏工作台（与 shared/ipc.js 手工副本同步）────────────────── */
  redactionListFiles: "redaction:list-files",
  redactionListProfiles: "redaction:list-profiles",
  redactionSaveProfile: "redaction:save-profile",
  redactionDeleteProfile: "redaction:delete-profile",
  redactionStart: "redaction:start",
  redactionState: "redaction:state",
  redactionCancel: "redaction:cancel",
  redactionSetHitAction: "redaction:set-hit-action",
  redactionSetAllHits: "redaction:set-all-hits",
  redactionExport: "redaction:export",
  /* ── 双语对照翻译台（与 shared/ipc.js 手工副本同步）────────────── */
  translationListFiles: "translation:list-files",
  translationListGlossaries: "translation:list-glossaries",
  translationSaveGlossary: "translation:save-glossary",
  translationDeleteGlossary: "translation:delete-glossary",
  translationStart: "translation:start",
  translationState: "translation:state",
  translationCancel: "translation:cancel",
  translationUpdateParagraph: "translation:update-paragraph",
  translationRetranslateParagraph: "translation:retranslate-paragraph",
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
  automationPreviewWatch: "automation:preview-watch",
  /**
   * 模型对比（一问多答）：开始一轮（入参 `[models, prompt]`，**受理即返回**
   * `{ ok:true, runId }`，各列结果经 PUSH.compareEvent 推）。
   * 本表是 `src/shared/ipc.js` 的**手工副本**，改通道名两处都要改
   * （tests/unit/ipc.test.mjs 有一条断言盯着两份表逐条一致）。
   */
  compareStart: "compare:start",
  /** 取消一轮对比（入参 `[runId]`），同时收掉所有列。 */
  compareAbort: "compare:abort",
  /**
   * 把对比里满意的一列留为一条普通会话（入参 `[runId, columnId]`，只对已答完
   * 的列受理）。返回 `{ ok:true, path, title } | { ok:false, error }`。
   * 也在上面的手工副本表里 —— 改通道名两处都要改。
   */
  compareKeep: "compare:keep",
  /* ── 计划书（Plan Book）—— 与 shared/ipc.js 的手工副本表同步 ────── */
  /** 读当前会话的计划书；不存在 / 损坏回 null，不 reject。 */
  getPlan: "plans:get",
  /** 保存计划书（daemon 校验 + 版本化 + 原子落盘）。 */
  savePlan: "plans:save",
  /** 批准当前（或指定）版本。 */
  approvePlan: "plans:approve",
  /** 删除计划书（幂等）。 */
  deletePlan: "plans:delete",
  /** #342 F6：上次退出是否干净（查询一次后标记已读）。 */
  lastExit: "app:last-exit",
  /** #354 F6：复制会话（副本为独立文件，标题加「(副本)」）。 */
  sessionCopy: "session:copy",
  /** #354 F7：空会话统计 / 清理。 */
  emptySessionsCount: "session:empty-count",
  purgeEmptySessions: "session:purge-empty",
  /** #390 第二十三轮：备份/恢复/导入/体检/全量导出。 */
  backupSessions: "session:backup",
  restoreSessions: "session:restore",
  listBackups: "session:backups-list",
  deleteBackup: "session:backups-delete",
  importSession: "session:import",
  importSessionContent: "session:import-content",
  exportAllMarkdown: "session:export-all",
  dataHealth: "session:health",
  sessionsDir: "session:dir"
};
const PUSH = {
  /** 会话事件流。payload 为 SessionEventEnvelope（sessionId 路由键 + 事件本体）。 */
  sessionEvent: "session:event",
  /** 更新器事件流（updates:*）：检查中/有新版本/已是最新/下载进度/已就绪/出错。 */
  updatesEvent: "updates:event",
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
  /** 主进程 → 渲染层：second-instance 启动参数（--new "提问" / 托盘「打开自动化」）。 */
  appLaunch: "app:launch",
  /** 主进程 → 渲染层：用户点了完成通知（payload `{ sessionId }`，#422）。 */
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
   * 模型对比的列事件流（payload `{ runId, columnId?, kind, ... }`）。
   * **为什么不复用 sessionEvent**：三条硬后果（用量统计单槽串台 / 每次列收尾
   * 都会触发 evictIdleHosts 一类全局副作用 / 渲染层把后台会话折进 ref 不重渲染），
   * 完整理由与 file:line 写在 `src/shared/ipc.js` 的同名常量上方。
   */
  compareEvent: "compare:event",
  /** 主进程 → 浮窗：唤起时读到的剪贴板文本 `{ text }`（只推一次，不做后台监听）。 */
  quickClipboard: "quick:clipboard",
  /** 速令事件流（`{ runId, type:"delta"|"done"|"error"|"cancelled", ... }`）。 */
  quickEvent: "quick:event",
  /** 批量文档事件流（`{ type:"file"|"job", jobId, ... }`，不含正文与绝对路径）。 */
  batchDocsEvent: "batch-docs:event",
  /** 资料抽取事件流（`{ type:"file"|"job", jobId, ... }`，不含原文与绝对路径）。 */
  extractEvent: "extract:event",
  /** 文档审阅事件流（`{ type:"file"|"job", jobId, ... }`，不含原文与绝对路径）。 */
  reviewEvent: "review:event",
  /** 脱敏事件流（`{ type:"file"|"job", jobId, ... }`，不含原文与绝对路径）。 */
  redactionEvent: "redaction:event",
  /** 双语对照翻译台事件流（`{ type:"file"|"job", jobId, ... }`，不含绝对路径与 sha256）。 */
  translationEvent: "translation:event"
};
function subscribe(channel, listener) {
  const wrapped = (_event, payload) => listener(payload);
  ipcRenderer.on(channel, wrapped);
  return () => ipcRenderer.off(channel, wrapped);
}
const bridge = {
  daemonStatus: () => ipcRenderer.invoke(INVOKE.daemonStatus),
  snapshot: (sessionId) => ipcRenderer.invoke(INVOKE.snapshot, sessionId),
  prompt: (request) => ipcRenderer.invoke(INVOKE.prompt, request),
  abort: () => ipcRenderer.invoke(INVOKE.abort),
  hiddenContext: () => ipcRenderer.invoke(INVOKE.hiddenContext),
  rewriteQueue: (queued) => ipcRenderer.invoke(INVOKE.queueRewrite, queued),
  newTask: (cwd) => ipcRenderer.invoke(INVOKE.newTask, cwd),
  completions: () => ipcRenderer.invoke(INVOKE.completions),
  pickInputFiles: () => ipcRenderer.invoke(INVOKE.pickInputFiles),
  // File 的路径只能在 preload 取（webUtils 不进 renderer），同步返回。
  getFilePath: (file) => webUtils.getPathForFile(file),
  setScene: (sceneId) => ipcRenderer.invoke(INVOKE.setScene, sceneId),
  setInteraction: (interactionId) => ipcRenderer.invoke(INVOKE.setInteraction, interactionId),
  setExpert: (expertId) => ipcRenderer.invoke(INVOKE.setExpert, expertId),
  listExperts: () => ipcRenderer.invoke(INVOKE.listExperts),
  setExpertDisabled: (expertId, disabled) => ipcRenderer.invoke(INVOKE.setExpertDisabled, expertId, disabled),
  getTeamTasks: () => ipcRenderer.invoke(INVOKE.getTeamTasks),
  setModel: (modelId) => ipcRenderer.invoke(INVOKE.setModel, modelId),
  setThinkingLevel: (level) => ipcRenderer.invoke(INVOKE.setThinkingLevel, level),
  setDocEditMode: (enabled) => ipcRenderer.invoke(INVOKE.setDocEditMode, enabled),
  listDocEdits: () => ipcRenderer.invoke(INVOKE.listDocEdits),
  readDocEdit: (id) => ipcRenderer.invoke(INVOKE.readDocEdit, id),
  applyDocEdit: (id, hunkIds) => ipcRenderer.invoke(INVOKE.applyDocEdit, id, hunkIds),
  rejectDocEdit: (id) => ipcRenderer.invoke(INVOKE.rejectDocEdit, id),
  deleteDocEdit: (id) => ipcRenderer.invoke(INVOKE.deleteDocEdit, id),
  collectReportSources: (paths) => ipcRenderer.invoke(INVOKE.collectReportSources, paths),
  listReportDrafts: () => ipcRenderer.invoke(INVOKE.listReportDrafts),
  readReportDraft: (id) => ipcRenderer.invoke(INVOKE.readReportDraft, id),
  updateReportDraft: (id, patch) => ipcRenderer.invoke(INVOKE.updateReportDraft, id, patch),
  composeReportDraft: (id) => ipcRenderer.invoke(INVOKE.composeReportDraft, id),
  knowledgeStatus: () => ipcRenderer.invoke(INVOKE.knowledgeStatus),
  buildKnowledgeIndex: () => ipcRenderer.invoke(INVOKE.buildKnowledgeIndex),
  listKnowledgeAnswers: () => ipcRenderer.invoke(INVOKE.listKnowledgeAnswers),
  readKnowledgeAnswer: (id) => ipcRenderer.invoke(INVOKE.readKnowledgeAnswer, id),
  listSessions: () => ipcRenderer.invoke(INVOKE.sessionList),
  // 首页「继续推进」的交接摘要：paths 是 SessionSummary.path 数组（首页可见的几张卡）。
  sessionDigest: (paths) => ipcRenderer.invoke(INVOKE.sessionDigest, paths),
  resumeSession: (path) => ipcRenderer.invoke(INVOKE.sessionResume, path),
  renameSession: (path, name) => ipcRenderer.invoke(INVOKE.sessionRename, path, name),
  restartSessionFrom: (path, anchorEntryId, options) => ipcRenderer.invoke(INVOKE.sessionRestart, path, anchorEntryId, options),
  branchSessionFrom: (path, anchorEntryId, options) => ipcRenderer.invoke(INVOKE.sessionBranch, path, anchorEntryId, options),
  deleteSession: (path) => ipcRenderer.invoke(INVOKE.sessionDelete, path),
  archiveSession: (path, archived) => ipcRenderer.invoke(INVOKE.sessionArchive, path, archived),
  /** #354 F6：复制会话为独立副本。 */
  copySession: (path) => ipcRenderer.invoke(INVOKE.sessionCopy, path),
  /** #354 F7：空会话统计 / 清理。 */
  emptySessionsCount: () => ipcRenderer.invoke(INVOKE.emptySessionsCount),
  purgeEmptySessions: (paths) => ipcRenderer.invoke(INVOKE.purgeEmptySessions, paths),
  /** #390 第二十三轮：备份/恢复/导入/体检/全量导出。 */
  backupSessions: () => ipcRenderer.invoke(INVOKE.backupSessions),
  restoreSessions: (p) => ipcRenderer.invoke(INVOKE.restoreSessions, p),
  listBackups: () => ipcRenderer.invoke(INVOKE.listBackups),
  /** #662 第四十八轮 F3：删除指定备份。 */
  deleteBackup: (name) => ipcRenderer.invoke(INVOKE.deleteBackup, name),
  importSession: (p) => ipcRenderer.invoke(INVOKE.importSession, p),
  importSessionContent: (content, name) => ipcRenderer.invoke(INVOKE.importSessionContent, content, name),
  exportAllMarkdown: () => ipcRenderer.invoke(INVOKE.exportAllMarkdown),
  dataHealth: () => ipcRenderer.invoke(INVOKE.dataHealth),
  sessionsDir: () => ipcRenderer.invoke(INVOKE.sessionsDir),
  pinSession: (path, pinned) => ipcRenderer.invoke(INVOKE.sessionPin, path, pinned),
  exportSession: (path) => ipcRenderer.invoke(INVOKE.sessionExport, path),
  shareStatsCard: (base64Png, kind, ext) => ipcRenderer.invoke(INVOKE.statsShare, base64Png, kind, ext),
  exportSessionMarkdown: (path) => ipcRenderer.invoke(INVOKE.sessionExportMarkdown, path),
  /** #463 第二十九轮 F2：会话纯文本全文。 */
  sessionPlainText: (path) => ipcRenderer.invoke(INVOKE.sessionPlainText, path),
  exportSessionTxt: (path) => ipcRenderer.invoke(INVOKE.sessionExportTxt, path),
  listExports: () => ipcRenderer.invoke(INVOKE.exportsList),
  listLibrary: () => ipcRenderer.invoke(INVOKE.libraryList),
  // 文件时光机：入参统一是 `{ key, id? }`（design.md §3.1），返回值里失败用 ok:false 表达。
  listFileHistory: () => ipcRenderer.invoke(INVOKE.fileHistoryList),
  readFileHistory: (input) => ipcRenderer.invoke(INVOKE.fileHistoryRead, input),
  restoreFileHistory: (input) => ipcRenderer.invoke(INVOKE.fileHistoryRestore, input),
  // 文档对照台（#667）：来源清单只 stat；对照入参 `{ left, right }`，
  // 失败用 `{ ok:false, reason, message }` 表达（reason 是引擎闭集）。
  listCompareFiles: () => ipcRenderer.invoke(INVOKE.docCompareListFiles),
  compareDocuments: (input) => ipcRenderer.invoke(INVOKE.docCompare, input),
  listCompareExplanations: (input) => ipcRenderer.invoke(INVOKE.docCompareExplanations, input),
  exportCompareReview: (input) => ipcRenderer.invoke(INVOKE.docCompareExport, input),
  // 变更审阅台：入参统一是 `{ key, versionId }`；失败用 `{ ok:false, reason }` 表达。
  listReviewChanges: () => ipcRenderer.invoke(INVOKE.reviewList),
  readReviewChange: (input) => ipcRenderer.invoke(INVOKE.reviewRead, input),
  markReviewChange: (input) => ipcRenderer.invoke(INVOKE.reviewMark, input),
  listProjects: () => ipcRenderer.invoke(INVOKE.projectsList),
  createProject: (name) => ipcRenderer.invoke(INVOKE.projectsCreate, name),
  renameProject: (id, name) => ipcRenderer.invoke(INVOKE.projectsRename, id, name),
  deleteProject: (id) => ipcRenderer.invoke(INVOKE.projectsDelete, id),
  setProjectColor: (id, colorIndex) => ipcRenderer.invoke(INVOKE.projectsSetColor, id, colorIndex),
  setProjectInstructions: (id, text) => ipcRenderer.invoke(INVOKE.projectsSetInstructions, id, text),
  assignProjectSession: (sessionPath, projectId) => ipcRenderer.invoke(INVOKE.projectsAssignSession, sessionPath, projectId),
  workspaceSnapshot: () => ipcRenderer.invoke(INVOKE.workspaceSnapshot),
  createWorkspace: (name) => ipcRenderer.invoke(INVOKE.createWorkspace, name),
  setWorkspace: (path) => ipcRenderer.invoke(INVOKE.setWorkspace, path),
  pickWorkspaceDirectory: () => ipcRenderer.invoke(INVOKE.pickWorkspaceDirectory),
  listWorkspaceGroups: () => ipcRenderer.invoke(INVOKE.workspaceGroups),
  renameWorkspace: (cwd, name) => ipcRenderer.invoke(INVOKE.workspaceRename, cwd, name),
  removeWorkspace: (cwd) => ipcRenderer.invoke(INVOKE.workspaceRemove, cwd),
  revealWorkspace: (cwd) => ipcRenderer.invoke(INVOKE.workspaceReveal, cwd),
  /** #623 第四十三轮：交付物删除 / 重命名。 */
  deleteArtifact: (path2) => ipcRenderer.invoke(INVOKE.artifactDelete, path2),
  renameArtifact: (path2, newName) => ipcRenderer.invoke(INVOKE.artifactRename, path2, newName),
  /** #520 第三十三轮 B F7：工作区磁盘占用。 */
  workspaceDiskUsage: (cwd) => ipcRenderer.invoke(INVOKE.workspaceDiskUsage, cwd),
  worktreeBranches: (cwd) => ipcRenderer.invoke(INVOKE.worktreeBranches, cwd),
  setWorktreeBranch: (branch) => ipcRenderer.invoke(INVOKE.setWorktreeBranch, branch),
  respondToUi: (response) => ipcRenderer.invoke(INVOKE.uiResponse, response),
  respondToPermission: (response) => ipcRenderer.invoke(INVOKE.permissionResponse, response),
  questionnaireResponse: (response) => ipcRenderer.invoke(INVOKE.questionnaireResponse, response),
  openArtifact: (path) => ipcRenderer.invoke(INVOKE.openArtifact, path),
  menuPopup: (id, x, y) => ipcRenderer.invoke(INVOKE.menuPopup, id, x, y),
  readArtifact: (path) => ipcRenderer.invoke(INVOKE.readArtifact, path),
  statPath: (path) => ipcRenderer.invoke(INVOKE.statPath, path),
  saveArtifactAs: (request) => ipcRenderer.invoke(INVOKE.saveArtifactAs, request),
  previewBaseUrl: (cwd) => ipcRenderer.invoke(INVOKE.previewBaseUrl, cwd),
  settingsSnapshot: () => ipcRenderer.invoke(INVOKE.settingsSnapshot),
  setApiKey: (providerId, apiKey) => ipcRenderer.invoke(INVOKE.setApiKey, providerId, apiKey),
  removeApiKey: (providerId) => ipcRenderer.invoke(INVOKE.removeApiKey, providerId),
  saveCustomProvider: (input, apiKey) => ipcRenderer.invoke(INVOKE.saveCustomProvider, input, apiKey),
  addProviderModel: (providerId, model) => ipcRenderer.invoke(INVOKE.addProviderModel, providerId, model),
  deleteCustomProvider: (providerId) => ipcRenderer.invoke(INVOKE.deleteCustomProvider, providerId),
  readCustomProvider: (providerId) => ipcRenderer.invoke(INVOKE.readCustomProvider, providerId),
  refreshCatalog: () => ipcRenderer.invoke(INVOKE.refreshCatalog),
  testModel: (modelKey) => ipcRenderer.invoke(INVOKE.testModel, modelKey),
  testDraftModel: (draft, modelId, apiKey) => ipcRenderer.invoke(INVOKE.testDraftModel, draft, modelId, apiKey),
  probeLocalEndpoints: () => ipcRenderer.invoke(INVOKE.probeLocalEndpoints),
  connectLocalEndpoint: (candidateId, modelId) => ipcRenderer.invoke(INVOKE.connectLocalEndpoint, candidateId, modelId),
  getWebSearchConfig: () => ipcRenderer.invoke(INVOKE.getWebSearchConfig),
  setWebSearchConfig: (input) => ipcRenderer.invoke(INVOKE.setWebSearchConfig, input),
  clearWebSearchConfig: () => ipcRenderer.invoke(INVOKE.clearWebSearchConfig),
  testWebSearch: () => ipcRenderer.invoke(INVOKE.testWebSearch),
  getDefaultWorkspacePath: () => ipcRenderer.invoke(INVOKE.getDefaultWorkspacePath),
  setDefaultWorkspacePath: (path) => ipcRenderer.invoke(INVOKE.setDefaultWorkspacePath, path),
  getThinkingLevelDefault: () => ipcRenderer.invoke(INVOKE.getThinkingLevelDefault),
  setThinkingLevelDefault: (level) => ipcRenderer.invoke(INVOKE.setThinkingLevelDefault, level),
  getUiScale: () => ipcRenderer.invoke(INVOKE.getUiScale),
  setUiScale: (scale) => ipcRenderer.invoke(INVOKE.setUiScale, scale),
  getStyle: () => ipcRenderer.invoke(INVOKE.getStyle),
  setStyle: (styleId) => ipcRenderer.invoke(INVOKE.setStyle, styleId),
  getThemePreference: () => ipcRenderer.invoke(INVOKE.getThemePreference),
  // 落盘（daemon）与 nativeTheme.themeSource 生效（main）在同一次 invoke 里完成，
  // 渲染层不需要先 set 再 apply 的两步时序（见任务 design.md §2.3）。
  setThemePreference: (theme) => ipcRenderer.invoke(INVOKE.setThemePreference, theme),
  getStarterPrompts: () => ipcRenderer.invoke(INVOKE.getStarterPrompts),
  setStarterPrompts: (starters) => ipcRenderer.invoke(INVOKE.setStarterPrompts, starters),
  getPaletteMemory: () => ipcRenderer.invoke(INVOKE.getPaletteMemory),
  setPaletteMemory: (memory) => ipcRenderer.invoke(INVOKE.setPaletteMemory, memory),
  getUpdateChannel: () => ipcRenderer.invoke(INVOKE.getUpdateChannel),
  setUpdateChannel: (channel) => ipcRenderer.invoke(INVOKE.setUpdateChannel, channel),
  getProxy: () => ipcRenderer.invoke(INVOKE.getProxy),
  setProxy: (input) => ipcRenderer.invoke(INVOKE.setProxy, input),
  getHooks: () => ipcRenderer.invoke(INVOKE.getHooks),
  setHooksUser: (hooks) => ipcRenderer.invoke(INVOKE.setHooksUser, hooks),
  setHooksTrusted: (cwd, trusted) => ipcRenderer.invoke(INVOKE.setHooksTrusted, cwd, trusted),
  // 只传 id：命令由 daemon 从已保存的配置里取，渲染层无法指定要跑什么。
  testHook: (id) => ipcRenderer.invoke(INVOKE.testHook, id),
  // 导入分两步：先预览（不写盘），用户确认后才落盘。校验在 daemon 侧，两端不是同一个判据。
  previewHooksImport: (text) => ipcRenderer.invoke(INVOKE.importHooks, text),
  importHooks: (text) => ipcRenderer.invoke(INVOKE.importHooks, text, true),
  getUpdateState: () => ipcRenderer.invoke(INVOKE.getUpdateState),
  /*
   * 版本号是**同步**取值（不是 invoke）：侧栏品牌行在首帧就渲染，
   * 异步拿到再回填会先显示构建期注入的旧值、再跳变成真值——而「版本显示错」
   * 正是本轮用户困惑的来源之一（beta 包的 __APP_VERSION__ 恒为仓库版本号）。
   * sendSync 只在这一处、只取一个短字符串，代价可忽略。
   */
  appVersion: ipcRenderer.sendSync(INVOKE.appVersion),
  checkForUpdates: () => ipcRenderer.invoke(INVOKE.checkForUpdates),
  installUpdate: () => ipcRenderer.invoke(INVOKE.installUpdate),
  downloadUpdate: () => ipcRenderer.invoke(INVOKE.downloadUpdate),
  openUpdateInstaller: () => ipcRenderer.invoke(INVOKE.openUpdateInstaller),
  getMemoryEnabled: () => ipcRenderer.invoke(INVOKE.getMemoryEnabled),
  setMemoryEnabled: (enabled) => ipcRenderer.invoke(INVOKE.setMemoryEnabled, enabled),
  getAgentTeamsEnabled: () => ipcRenderer.invoke(INVOKE.getAgentTeamsEnabled),
  setAgentTeamsEnabled: (enabled) => ipcRenderer.invoke(INVOKE.setAgentTeamsEnabled, enabled),
  memberPrompt: (memberSessionId, text) => ipcRenderer.invoke(INVOKE.memberPrompt, memberSessionId, text),
  memberAbort: (memberSessionId) => ipcRenderer.invoke(INVOKE.memberAbort, memberSessionId),
  getProfile: () => ipcRenderer.invoke(INVOKE.getProfile),
  setProfile: (content) => ipcRenderer.invoke(INVOKE.setProfile, content),
  resetProfile: () => ipcRenderer.invoke(INVOKE.resetProfile),
  importProfile: () => ipcRenderer.invoke(INVOKE.importProfile),
  getPersonalization: () => ipcRenderer.invoke(INVOKE.getPersonalization),
  setPersonalization: (patch) => ipcRenderer.invoke(INVOKE.setPersonalization, patch),
  getMemory: () => ipcRenderer.invoke(INVOKE.getMemory),
  setMemory: (content) => ipcRenderer.invoke(INVOKE.setMemory, content),
  promptPreview: (request) => ipcRenderer.invoke(INVOKE.promptPreview, request),
  getPermissions: () => ipcRenderer.invoke(INVOKE.getPermissions),
  setPermissions: (settings) => ipcRenderer.invoke(INVOKE.setPermissions, settings),
  skillsSnapshot: () => ipcRenderer.invoke(INVOKE.skillsSnapshot),
  setSkillEnabled: (name, enabled) => ipcRenderer.invoke(INVOKE.setSkillEnabled, name, enabled),
  importSkill: (sourcePath) => ipcRenderer.invoke(INVOKE.importSkill, sourcePath),
  pickSkillDirectory: () => ipcRenderer.invoke(INVOKE.pickSkillDirectory),
  inspectPack: (sourcePath) => ipcRenderer.invoke(INVOKE.packInspect, sourcePath),
  installPack: (sourcePath) => ipcRenderer.invoke(INVOKE.packInstall, sourcePath),
  uninstallPack: (id) => ipcRenderer.invoke(INVOKE.packUninstall, id),
  listPacks: () => ipcRenderer.invoke(INVOKE.packList),
  exportPack: (request) => ipcRenderer.invoke(INVOKE.packExport, request),
  pickPackFile: () => ipcRenderer.invoke(INVOKE.pickPackFile),
  pickPackSave: (suggestedName) => ipcRenderer.invoke(INVOKE.pickPackSave, suggestedName),
  mcpConfigGet: () => ipcRenderer.invoke(INVOKE.mcpConfigGet),
  mcpConfigSet: (configJson) => ipcRenderer.invoke(INVOKE.mcpConfigSet, configJson),
  mcpServerToggle: (serverName, enabled) => ipcRenderer.invoke(INVOKE.mcpServerToggle, serverName, enabled),
  statsSnapshot: () => ipcRenderer.invoke(INVOKE.statsSnapshot),
  usageStats: () => ipcRenderer.invoke(INVOKE.usageStats),
  searchSessions: (query, options) => ipcRenderer.invoke(INVOKE.sessionSearch, query, options),
  runLedger: (sessionId) => ipcRenderer.invoke(INVOKE.runLedger, sessionId),
  globalShortcutStatus: () => ipcRenderer.invoke(INVOKE.globalShortcutStatus),
  /** 速令浮窗（#706）：显示/隐藏浮窗（命令面板/托盘/E2E 用）。 */
  quickToggle: () => ipcRenderer.invoke(INVOKE.quickToggle),
  /** 速令热键注册状态（热键失败/平台不支持时界面据此说明，而不是假装可用）。 */
  quickShortcutStatus: () => ipcRenderer.invoke(INVOKE.quickShortcutStatus),
  /** 浮窗主动读一次当前剪贴板文本（不落盘、不写日志）。 */
  quickClipboardRead: () => ipcRenderer.invoke(INVOKE.quickClipboardRead),
  /** 速令一次性调用：受理返回 `{ ok:true, runId }`，流式与终态走 `onQuickEvent`。 */
  quickRun: (input) => ipcRenderer.invoke(INVOKE.quickRun, input),
  /** 取消一次进行中的速令（入参 `{ runId }`；不存在时 no-op）。 */
  quickCancel: (input) => ipcRenderer.invoke(INVOKE.quickCancel, input),
  /** 把速令结果存入当前工作区 `速记/`；失败用 `{ ok:false, reason, message }` 表达。 */
  quickSaveNote: (input) => ipcRenderer.invoke(INVOKE.quickSaveNote, input),
  /** 在对话里继续：主进程显示主窗口、预填新任务并隐藏浮窗。 */
  quickContinue: (input) => ipcRenderer.invoke(INVOKE.quickContinue, input),
  /** #422：桌面行为偏好（main 本地应答）。返回值含能力标志，设置页据此禁用开关。 */
  getDesktopPrefs: () => ipcRenderer.invoke(INVOKE.desktopPrefsGet),
  setDesktopPrefs: (patch) => ipcRenderer.invoke(INVOKE.desktopPrefsSet, patch),
  docxEnvStatus: () => ipcRenderer.invoke(INVOKE.docxEnvStatus),
  auditList: (category) => ipcRenderer.invoke(INVOKE.auditList, category),
  auditClear: () => ipcRenderer.invoke(INVOKE.auditClear),
  auditExport: () => ipcRenderer.invoke(INVOKE.auditExport),
  runtimesSnapshot: () => ipcRenderer.invoke(INVOKE.runtimesSnapshot),
  setRuntimeMaster: (enabled) => ipcRenderer.invoke(INVOKE.setRuntimeMaster, enabled),
  setRuntimeEnabled: (id, enabled) => ipcRenderer.invoke(INVOKE.setRuntimeEnabled, id, enabled),
  runtimeDiagnostics: (id) => ipcRenderer.invoke(INVOKE.runtimeDiagnostics, id),
  runtimeInstall: (id) => ipcRenderer.invoke(INVOKE.runtimeInstall, id),
  runtimeCancelInstall: (id) => ipcRenderer.invoke(INVOKE.runtimeCancelInstall, id),
  runtimeReset: (id) => ipcRenderer.invoke(INVOKE.runtimeReset, id),
  /** 工作区剧本：列表 / 保存 / 删除 / 示例 / 组装 / 运行（失败均用返回值表达）。 */
  playbookList: () => ipcRenderer.invoke(INVOKE.playbookList),
  playbookSave: (input) => ipcRenderer.invoke(INVOKE.playbookSave, input),
  playbookDelete: (input) => ipcRenderer.invoke(INVOKE.playbookDelete, input),
  playbookSamples: () => ipcRenderer.invoke(INVOKE.playbookSamples),
  playbookCompose: (input) => ipcRenderer.invoke(INVOKE.playbookCompose, input),
  playbookRun: (input) => ipcRenderer.invoke(INVOKE.playbookRun, input),
  /** 批量文档工作台：列表 / 开始 / 状态 / 取消 / 接受 / 拒绝 / 导出。 */
  batchDocsListFiles: () => ipcRenderer.invoke(INVOKE.batchDocsListFiles),
  batchDocsStart: (input) => ipcRenderer.invoke(INVOKE.batchDocsStart, input),
  batchDocsState: (input) => ipcRenderer.invoke(INVOKE.batchDocsState, input),
  batchDocsCancel: (input) => ipcRenderer.invoke(INVOKE.batchDocsCancel, input),
  batchDocsAccept: (input) => ipcRenderer.invoke(INVOKE.batchDocsAccept, input),
  batchDocsReject: (input) => ipcRenderer.invoke(INVOKE.batchDocsReject, input),
  batchDocsExport: (input) => ipcRenderer.invoke(INVOKE.batchDocsExport, input),
  templatesList: () => ipcRenderer.invoke(INVOKE.templatesList),
  templatesRead: (input) => ipcRenderer.invoke(INVOKE.templatesRead, input),
  templatesSave: (input) => ipcRenderer.invoke(INVOKE.templatesSave, input),
  templatesImport: (input) => ipcRenderer.invoke(INVOKE.templatesImport, input),
  templatesDelete: (input) => ipcRenderer.invoke(INVOKE.templatesDelete, input),
  templatesPreview: (input) => ipcRenderer.invoke(INVOKE.templatesPreview, input),
  templatesGenerate: (input) => ipcRenderer.invoke(INVOKE.templatesGenerate, input),
  /** 资料抽取台：文件 / 方案 / 开始 / 状态 / 取消 / 编辑 / 纳入 / 导出。 */
  extractListFiles: () => ipcRenderer.invoke(INVOKE.extractListFiles),
  extractListSchemas: () => ipcRenderer.invoke(INVOKE.extractListSchemas),
  extractSaveSchema: (input) => ipcRenderer.invoke(INVOKE.extractSaveSchema, input),
  extractDeleteSchema: (input) => ipcRenderer.invoke(INVOKE.extractDeleteSchema, input),
  extractStart: (input) => ipcRenderer.invoke(INVOKE.extractStart, input),
  extractState: (input) => ipcRenderer.invoke(INVOKE.extractState, input),
  extractCancel: (input) => ipcRenderer.invoke(INVOKE.extractCancel, input),
  extractUpdateCell: (input) => ipcRenderer.invoke(INVOKE.extractUpdateCell, input),
  extractSetIncluded: (input) => ipcRenderer.invoke(INVOKE.extractSetIncluded, input),
  extractExport: (input) => ipcRenderer.invoke(INVOKE.extractExport, input),
  /** 文档审阅规则台：文件 / 规则包 / 开始 / 状态 / 取消 / 采纳状态 / 导出。 */
  reviewListFiles: () => ipcRenderer.invoke(INVOKE.reviewListFiles),
  reviewListRulesets: () => ipcRenderer.invoke(INVOKE.reviewListRulesets),
  reviewSaveRuleset: (input) => ipcRenderer.invoke(INVOKE.reviewSaveRuleset, input),
  reviewDeleteRuleset: (input) => ipcRenderer.invoke(INVOKE.reviewDeleteRuleset, input),
  reviewStart: (input) => ipcRenderer.invoke(INVOKE.reviewStart, input),
  reviewState: (input) => ipcRenderer.invoke(INVOKE.reviewState, input),
  reviewCancel: (input) => ipcRenderer.invoke(INVOKE.reviewCancel, input),
  reviewSetFindingIncluded: (input) => ipcRenderer.invoke(INVOKE.reviewSetFindingIncluded, input),
  reviewExport: (input) => ipcRenderer.invoke(INVOKE.reviewExport, input),
  /** 脱敏工作台：文件 / 方案 / 开始 / 状态 / 取消 / 命中决策 / 导出。 */
  redactionListFiles: () => ipcRenderer.invoke(INVOKE.redactionListFiles),
  redactionListProfiles: () => ipcRenderer.invoke(INVOKE.redactionListProfiles),
  redactionSaveProfile: (input) => ipcRenderer.invoke(INVOKE.redactionSaveProfile, input),
  redactionDeleteProfile: (input) => ipcRenderer.invoke(INVOKE.redactionDeleteProfile, input),
  redactionStart: (input) => ipcRenderer.invoke(INVOKE.redactionStart, input),
  redactionState: (input) => ipcRenderer.invoke(INVOKE.redactionState, input),
  redactionCancel: (input) => ipcRenderer.invoke(INVOKE.redactionCancel, input),
  redactionSetHitAction: (input) => ipcRenderer.invoke(INVOKE.redactionSetHitAction, input),
  redactionSetAllHits: (input) => ipcRenderer.invoke(INVOKE.redactionSetAllHits, input),
  redactionExport: (input) => ipcRenderer.invoke(INVOKE.redactionExport, input),
  /** 双语对照翻译台：文件 / 术语表 / 翻译 / 状态 / 取消 / 编辑 / 重译 / 导出。 */
  translationListFiles: () => ipcRenderer.invoke(INVOKE.translationListFiles),
  translationListGlossaries: () => ipcRenderer.invoke(INVOKE.translationListGlossaries),
  translationSaveGlossary: (input) => ipcRenderer.invoke(INVOKE.translationSaveGlossary, input),
  translationDeleteGlossary: (input) => ipcRenderer.invoke(INVOKE.translationDeleteGlossary, input),
  translationStart: (input) => ipcRenderer.invoke(INVOKE.translationStart, input),
  translationState: (input) => ipcRenderer.invoke(INVOKE.translationState, input),
  translationCancel: (input) => ipcRenderer.invoke(INVOKE.translationCancel, input),
  translationUpdateParagraph: (input) => ipcRenderer.invoke(INVOKE.translationUpdateParagraph, input),
  translationRetranslateParagraph: (input) => ipcRenderer.invoke(INVOKE.translationRetranslateParagraph, input),
  translationExport: (input) => ipcRenderer.invoke(INVOKE.translationExport, input),
  listAutomations: () => ipcRenderer.invoke(INVOKE.automationList),
  saveAutomation: (input) => ipcRenderer.invoke(INVOKE.automationSave, input),
  deleteAutomation: (id) => ipcRenderer.invoke(INVOKE.automationDelete, id),
  toggleAutomation: (id) => ipcRenderer.invoke(INVOKE.automationToggle, id),
  runAutomationNow: (id) => ipcRenderer.invoke(INVOKE.automationRunNow, id),
  previewAutomationWatch: (input) => ipcRenderer.invoke(INVOKE.automationPreviewWatch, input),
  /**
   * 开始一轮模型对比。**受理即返回** runId —— 各列的流式与终态经
   * `onCompareEvent` 逐条送达（理由见 src/shared/ipc.js 的 compareStart）。
   */
  compareStart: (models, prompt) => ipcRenderer.invoke(INVOKE.compareStart, models, prompt),
  /** 取消一轮对比（同时收掉所有列，含还在排队的）。 */
  compareAbort: (runId) => ipcRenderer.invoke(INVOKE.compareAbort, runId),
  /**
   * 把对比里满意的一列留为一条普通会话（只对已答完的列受理）。
   * 成功返回 `{ ok:true, path, title }` —— path 供「去这条会话 →」resumeSession 用。
   */
  compareKeep: (runId, columnId) => ipcRenderer.invoke(INVOKE.compareKeep, runId, columnId),
  /** 计划书：读当前会话的计划（不存在 / 损坏回 null，不 reject）。 */
  getPlan: (sessionId) => ipcRenderer.invoke(INVOKE.getPlan, sessionId),
  /** 计划书：保存 `{ title?, steps, capturedEntryId?, source }`（daemon 校验并追加版本）。 */
  savePlan: (sessionId, input) => ipcRenderer.invoke(INVOKE.savePlan, sessionId, input),
  /** 计划书：批准当前（或指定 versionId）版本。 */
  approvePlan: (sessionId, versionId) => ipcRenderer.invoke(INVOKE.approvePlan, sessionId, versionId),
  /** 计划书：删除（幂等）。 */
  deletePlan: (sessionId) => ipcRenderer.invoke(INVOKE.deletePlan, sessionId),
  onSessionEvent: (listener) => subscribe(PUSH.sessionEvent, listener),
  onCompareEvent: (listener) => subscribe(PUSH.compareEvent, listener),
  onUpdateEvent: (listener) => subscribe(PUSH.updatesEvent, listener),
  onTaskListChanged: (listener) => subscribe(PUSH.taskListChanged, listener),
  onUiRequest: (listener) => subscribe(PUSH.uiRequest, listener),
  /** second-instance 启动参数（--new "提问" 等）与托盘「打开自动化」。 */
  onAppLaunch: (listener) => subscribe(PUSH.appLaunch, listener),
  /** 用户点了完成通知（窗口已由主进程显示并聚焦；payload `{ sessionId }`）。 */
  onNotificationClick: (listener) => subscribe(PUSH.notificationClick, listener),
  onPermissionRequest: (listener) => subscribe(PUSH.permissionRequest, listener),
  onQuestionnaireRequest: (listener) => subscribe(PUSH.questionnaireRequest, listener),
  onDaemonReady: (listener) => subscribe(PUSH.daemonReady, () => listener()),
  onDaemonDown: (listener) => subscribe(PUSH.daemonDown, listener),
  onAutomationEvent: (listener) => subscribe(PUSH.automationEvent, listener),
  onRuntimeInstallProgress: (listener) => subscribe(PUSH.runtimeInstallProgress, listener),
  /** 浮窗：唤起时主进程推来的剪贴板文本 `{ text }`。返回取消订阅函数。 */
  onQuickClipboard: (listener) => subscribe(PUSH.quickClipboard, listener),
  /** 速令事件流：`{ runId, type:"delta"|"done"|"error"|"cancelled", ... }`。返回取消订阅函数。 */
  onQuickEvent: (listener) => subscribe(PUSH.quickEvent, listener),
  /** 批量文档事件流（`{ type:"file"|"job", jobId, ... }`）。返回取消订阅函数。 */
  onBatchDocsEvent: (listener) => subscribe(PUSH.batchDocsEvent, listener),
  /** 资料抽取事件流（`{ type:"file"|"job", jobId, ... }`）。返回取消订阅函数。 */
  onExtractEvent: (listener) => subscribe(PUSH.extractEvent, listener),
  /** 文档审阅事件流（`{ type:"file"|"job", jobId, ... }`）。返回取消订阅函数。 */
  onReviewEvent: (listener) => subscribe(PUSH.reviewEvent, listener),
  /** 脱敏事件流（`{ type:"file"|"job", jobId, ... }`）。返回取消订阅函数。 */
  onRedactionEvent: (listener) => subscribe(PUSH.redactionEvent, listener),
  /** 双语对照翻译台事件流（`{ type:"file"|"job", jobId, ... }`）。返回取消订阅函数。 */
  onTranslationEvent: (listener) => subscribe(PUSH.translationEvent, listener)
};
contextBridge.exposeInMainWorld("kami", bridge);
/* UI 缩放（#300 F10）：preload 阶段就应用持久化的缩放，首帧不闪变。
 * webFrame 只在 preload 可达；渲染层改缩放走 setUiScale IPC 落盘后，
 * 由渲染层自己调 webFrame —— 不行，渲染层拿不到 webFrame，所以这里
 * 轮询不上钩；改用 kami.setUiScale 成功后由**这层**应用：包一层。 */
try {
  const { webFrame } = require("electron");
  ipcRenderer.invoke(INVOKE.getUiScale).then((result) => {
    const scale = typeof result?.scale === "number" && result.scale >= 80 && result.scale <= 150 ? result.scale : 100;
    webFrame.setZoomFactor(scale / 100);
  }).catch(() => {});
  bridge.setUiScale = async (scale) => {
    const result = await ipcRenderer.invoke(INVOKE.setUiScale, scale);
    const applied = typeof result?.scale === "number" ? result.scale : scale;
    webFrame.setZoomFactor(applied / 100);
    return result;
  };
} catch {
  /* webFrame 不可用的环境（测试 harness 注入的假 preload）：缩放退化为仅存盘 */
}
