/**
 * pi-coding-agent 引擎（pi:*）的共享 DTO —— 单一真源。
 *
 * 供 IPC 契约（src/shared/ipc/contract.ts）与渲染侧 core/pi-backend.ts 共同消费；
 * 既有 `@/core/pi-backend` 的类型 import 仍由 pi-backend.ts 原样重导出。
 * 主进程 electron/services/pi-agent-host.js / pi-session-store.js 的返回形状
 * 必须与此文件一一对应。
 *
 * 本文件只允许出现可擦除的 TS 语法（type / interface）。
 */
import type { AiChatAgentPayload, AiReference, AiToolDefinition } from './ai-types'

export interface PiAgentStatus {
  enabled: boolean
  engine: 'pi' | 'native'
  initialized: boolean
}

/** 主进程宿主离线探针（pi:agent:probe）：结构化元数据，不含会话正文。 */
export interface PiProbeResult {
  ok: boolean
  engine: 'pi'
  error?: string
  piVersion?: string
  node?: string
  electron?: string
  callableTools?: string[]
  eventTypes?: string[]
  reply?: string
  agentDir?: string
}

/** 运行中插话 / 排队的投递方式：steer = 当前轮工具跑完后立刻送达；followUp = 收尾后再问。 */
export type PiSteerMode = 'steer' | 'followUp'

export interface PiSteerPayload {
  taskId: string
  text: string
  mode?: PiSteerMode
  /** 可选图片附件（P1-2 多模态输入）。 */
  images?: PiImageAttachment[]
}

export interface PiSteerResult {
  ok: boolean
  /** pi 返回的处置结果：queued = 已进队列；handled = 被扩展命令直接处理。 */
  disposition?: 'handled' | 'queued'
  mode?: PiSteerMode
  pending?: number
  code?: string
  message?: string
}

export interface PiQueueClearResult {
  ok: boolean
  steering: string[]
  followUp: string[]
}

/** pi:agent:abort 返回值：中止成功时带回未送达队列的原文，供输入框回填。 */
export interface PiAbortResult {
  ok: boolean
  restored?: PiQueueClearResult
  reason?: string
}

/** 图片附件：data URL 形式，宿主转成 pi 的 ImageContent。 */
export interface PiImageAttachment {
  /** 形如 data:image/png;base64,... */
  dataUrl: string
  mimeType?: string
  name?: string
}

/**
 * Phase 3：统一资源模型（§5.5）的元数据投影。
 * 只含定位与来源字段；图片 / 文件正文（dataUrl / text）永不进 IPC 载荷（C10）。
 */
export type PiResourceKind =
  | 'image'
  | 'file'
  | 'document'
  | 'node'
  | 'block'
  | 'room'
  | 'url'
  | 'selection'
  | 'skill'

export type PiResourceStorage = 'memory' | 'workspace' | 'cos'

export type PiResourceInjection = 'inline_text' | 'image' | 'ref_only'

export interface PiResourceRef {
  id: string
  kind: PiResourceKind
  /** 指向工作区 / 知识库实体的 id 或临时上传的 blob id。 */
  refId: string
  label: string
  mime?: string
  bytes?: number
  storage: PiResourceStorage
  injection?: PiResourceInjection
}

/**
 * Phase 1：随 run 下发的工作区上下文快照。
 * 主进程工具运行时据此定位房间 / 选中对象，不再实时回查渲染层 store；
 * 字段全部只含 id / 标题 / 短片段，绝不携带磁盘路径或文档全文。
 */
export interface PiWorkspaceSelectionPayload {
  documentId?: string | null
  documentTitle?: string
  documentNodeId?: string | null
  nodeIds?: string[]
  nodeLabels?: string[]
  containerDocs?: Array<{ nodeId: string; containerType: string; documentId: string }>
  blockIds?: string[]
  blockExcerpt?: string
  pinned?: Array<{
    kind: string
    id: string
    label: string
    docId?: string
    nodeIds?: string[]
    blockIds?: string[]
    excerpt?: string
  }>
}

export interface PiWorkspaceContextPayload {
  activeTabId?: string
  roomPath?: string
  selectedNodeIds?: string[]
  activeDocumentId?: string | null
  selection?: PiWorkspaceSelectionPayload
  viewport?: { x?: number; y?: number; zoom?: number }
}

/**
 * Phase 2：写入权限档位。
 *  - plan：只读，写建议只附在回答里，不产生可提交 Patch；
 *  - ask（默认）：每次写入先展示变更预览等用户确认；
 *  - accept_edits：低风险可逆写入自动提交，中高风险仍询问；
 *  - full_auto：显式开启后所有非破坏性写入自动提交（破坏性能力仍拒绝）。
 */
export type PiPermissionMode = 'plan' | 'ask' | 'accept_edits' | 'full_auto'

/** Phase 2：主进程策略引擎对整批变更建议的决策，随 pi:patch:request 下发。 */
export interface PiPatchPolicyPayload {
  action: 'auto' | 'ask' | 'deny'
  mode: PiPermissionMode
  reason: string
  /** 可复用授权键（tool:<capabilityId>）。 */
  approvalKey?: string
  /**
   * Phase 2：本次提案涉及的可授予工具授权键（仅 action=ask 时携带）。
   * 渲染层据此展示「记住这些工具的授权」，用户显式勾选后随提交回传；
   * 主进程只接受本次提案声明过的键，无法借此授予 never / 只读 / 未知能力。
   */
  approvalKeys?: string[]
}

export interface PiStartPayload {
  taskId: string
  /** 当前激活会话 id；主进程据此定位 pi JSONL 文件。 */
  sessionId: string
  /** 用户原文，写进会话真源。 */
  text: string
  /** 含选中信封的本轮外发文本；只在 LLM 请求里注入，绝不落盘。 */
  outboundText?: string
  agentSnapshot?: AiChatAgentPayload
  modelId?: string
  toolDefinitions?: AiToolDefinition[]
  allowedToolIds?: string[]
  maxToolRounds?: number
  /** Phase 2：写入权限档位；缺省 ask（每次写入先确认）。 */
  permissionMode?: PiPermissionMode
  /** 是否开启 pi 官方自动压缩（阈值触发）；缺省视为开启。 */
  autoCompact?: boolean
  /** pi 官方 prompt 缓存预热档位；缺省不改动 SDK 默认。 */
  cacheWarming?: 'off' | 'streaming' | 'idle'
  /** P1-2：随本轮外发的图片附件（data URL），主进程再校验一次后转成 pi 的 ImageContent。 */
  images?: PiImageAttachment[]
  /**
   * Phase 3：本轮统一资源引用元数据（图片 / 纯文本文件 / 文档、节点、块引用）。
   * 只含定位字段；文件正文与图片 dataUrl 走外发信封 / images 通道，绝不在此重复携带。
   */
  resources?: PiResourceRef[]
  /** P1-3：重工具延迟暴露（配合 pi 官方 tool_search 按需加载）。 */
  deferHeavyTools?: boolean
  /** Phase 1：本轮工作区上下文（主进程工具执行据此定位房间与选中上下文）。 */
  workspaceContext?: PiWorkspaceContextPayload
  /**
   * Phase 1 过渡开关：`main`（缺省）在主进程执行工具，`renderer` 回退旧的反向请求链路。
   */
  toolRuntime?: 'main' | 'renderer'
  /**
   * Phase 3：本轮由渲染层 ContextAssembler 产出的上下文清单。
   * 主进程在 run 开始时落 `context_manifest` 事件（宿主事件，renderer 不可伪造）。
   */
  contextManifest?: AiContextManifest
}

/** 上下文占用的单个分类。 */
export interface PiContextCategory {
  id: 'system' | 'tools' | 'messages' | 'toolResults' | 'thinking'
  label: string
  tokens: number
  /** 占上下文窗口的比例（0..1）。 */
  ratio: number
}

/** 上下文分项桶 id：与产品固定 6 分项一一对应（旧 categories 仍保留给历史消费者）。 */
export type PiContextBucketId =
  | 'system'
  | 'history'
  | 'documents'
  | 'tools'
  | 'thinking'
  | 'output'

/** 上下文占用的分项明细（token 由 used 按字符权重最大余数分摊，Σ tokens === used）。 */
export interface PiContextBucket {
  id: PiContextBucketId
  label: string
  tokens: number
}

/** 上下文窗口数值的来源；UI 必须展示，否则用户无法判断这个数字该不该信。 */
export type PiContextWindowSource = 'configured' | 'gateway' | 'known' | 'fallback'

/** pi 官方 getSessionStats() 的 token 汇总（覆盖整个会话，含已压缩掉的历史）。 */
export interface PiSessionTokens {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
}

/** 用量与成本统计：会话累计 + 本轮增量。 */
export interface PiSessionStats {
  session: PiSessionTokens & {
    cost: number
    toolCalls: number
    userMessages: number
    assistantMessages: number
  }
  /** 本轮增量（收尾值 − 开跑基线）；只读检视时可能缺省。 */
  run?: PiSessionTokens
}

/** 一次会话的上下文窗口占用快照。 */
export interface PiContextUsage {
  contextWindow: number
  used: number
  free: number
  categories: PiContextCategory[]
  /**
   * 6 个固定分项（System Prompt / 对话历史 / 附加文档/RAG / 工具定义 & 工具返回 / 推理内容 / 模型输出）。
   * 可选：兼容缺少该字段的旧投影与历史快照，缺省时由 UI 从 categories 回退映射。
   */
  buckets?: PiContextBucket[]
  /** 窗口来自：手动配置 / 网关自报 / 内置表 / 估算默认值。 */
  contextWindowSource?: PiContextWindowSource
  /** pi 官方用量与成本统计。 */
  stats?: PiSessionStats
}

export interface PiContextInspectPayload {
  sessionId: string
  agentSnapshot?: AiChatAgentPayload
  modelId?: string
  toolDefinitions?: AiToolDefinition[]
  allowedToolIds?: string[]
}

export interface PiContextInspectResult {
  ok: boolean
  usage?: PiContextUsage
  autoCompactionEnabled?: boolean
  isCompacting?: boolean
  /** pi 缓存预热当前状态：inactive / scheduled / refreshing。 */
  cacheWarming?: 'inactive' | 'scheduled' | 'refreshing'
  code?: string
  message?: string
}

export interface PiContextCompactPayload extends PiContextInspectPayload {
  /** 可选的压缩侧重点，交给 pi 的 compact(customInstructions)。 */
  instructions?: string
}

export interface PiContextCompactResult {
  ok: boolean
  summary?: string
  tokensBefore?: number
  tokensAfter?: number
  usage?: PiContextUsage
  code?: string
  message?: string
}

/** §5.6 资产作用域：工作区级（workDir）优先于用户级（agentDir）。 */
export type PiContextAssetScope = 'workspace' | 'user'

export interface PiContextInstructionFile {
  scope: PiContextAssetScope
  fileName: string
  chars: number
}

/** 本轮装配读到的 Instructions 快照（纯文本提示，不改权限；hash 进 manifest 来源）。 */
export interface PiContextInstructionsSnapshot {
  text: string
  hash: string
  workspaceText: string
  userText: string
  files: PiContextInstructionFile[]
  truncated: boolean
}

/** 技能索引项：只含元数据，正文经 skill.read 按需读取（渐进披露，C10 不存正文）。 */
export interface PiContextSkillItem {
  name: string
  description: string
  trigger?: string
  scope: PiContextAssetScope
  disableModelInvocation: boolean
}

/** 最新压缩摘要：只作 manifest 记账 / 展示（pi 自身已把它投影进会话上下文）。 */
export interface PiContextSessionSummary {
  text: string
  hash: string
  tokensBefore?: number
}

/** `pi:context:assets` 结果：发问前装配用的三类事实来源。 */
export interface PiContextAssetsResult {
  ok: boolean
  instructions: PiContextInstructionsSnapshot
  skills: PiContextSkillItem[]
  sessionSummary: PiContextSessionSummary | null
  code?: string
  message?: string
}

/** `pi:context:user-instructions:set` 结果：保存后重新读取的快照（供设置页刷新）。 */
export interface PiContextUserInstructionsResult {
  ok: boolean
  instructions?: PiContextInstructionsSnapshot
  truncated?: boolean
  code?: string
  message?: string
}

export interface PiStartResult {
  ok: boolean
  taskId?: string
  engine?: string
  disabled?: boolean
  code?: string
  message?: string
}

export interface PiAgentEvent {
  taskId: string
  /** 运行事件归属的会话 id；渲染层据此只更新当前活跃会话的 store（Phase 0）。 */
  sessionId?: string
  seq: number
  type: string
  delta?: string
  text?: string
  code?: string
  message?: string
  /** Phase 4（§5.8）：error 事件携带的七分类失败分类（宿主按单一真源归类）。 */
  failureClass?: AiFailureClass
  aborted?: boolean
  writeGate?: boolean
  toolName?: string
  toolCallId?: string
  toolCount?: number
  turnIndex?: number
  /** pi 官方队列事件：待发的插话 / 排队消息原文；被消费后列表变短。 */
  steering?: string[]
  followUp?: string[]
  /** settled 时主进程顺带推的上下文占用快照。 */
  usage?: PiContextUsage
  /**
   * settled：本轮输出被 max_tokens 截断（stopReason === 'length'）。
   * 有正文时旧实现静默收尾，用户只看到「回答一半突然没了」；现在必须可见。
   */
  truncated?: boolean
  /** settled：本轮实际输出 token 数（含深度思考的 reasoning token）。 */
  outputTokens?: number
  /** settled：本轮下发的输出预算（max_tokens）。 */
  outputBudget?: number
  /** settled：窗口 − 输入 − 4096 后的剩余输出余量；窗口未知时为 null。 */
  outputHeadroom?: number | null
  /** settled：余量已不足最小可用输出预算，说明是输入把窗口挤没了，该先压缩上下文。 */
  outputStarved?: boolean
  /** 压缩事件的摘要与前后 token 数。 */
  tokensBefore?: number
  tokensAfter?: number
  /**
   * Phase 1：主进程工具执行的实时镜像（renderer 不再收到 pi:tool:request 时，
   * 时间线 / 引用 / 计划仍靠这些字段实时更新；权威来源仍是 SQLite 事件表）。
   */
  callId?: string
  toolId?: string
  args?: string
  outcome?: string
  result?: string
  ops?: unknown[]
  durationMs?: number
  references?: unknown[]
  plan?: unknown[]
}

export interface PiToolRequest {
  requestId: string
  taskId: string
  /** 归属会话 id；子委托无会话 id 时缺省。 */
  sessionId?: string
  name: string
  params: Record<string, unknown>
}

export interface PiPatchRequest {
  requestId: string
  taskId: string
  /** 归属会话 id；渲染层据此判断是否给当前活跃会话挂 PatchPreview。 */
  sessionId?: string
  ops: unknown[]
  /**
   * Phase 1：主进程已完成 normalize + dryRun，把结果随请求一起下发；
   * 渲染层只负责展示与收集审批结论，不再重复计算或上报 proposal_created。
   */
  patch?: unknown
  plan?: unknown
  /**
   * Phase 2：整批变更建议的策略决策（auto 自动应用 / ask 等待确认 / deny 已拦截）。
   * 缺省视为 ask（兼容旧宿主）。
   */
  policy?: PiPatchPolicyPayload
}

export interface PiToolResponse {
  requestId: string
  content: string
  isError: boolean
  ops?: unknown[]
}

export interface PiToolResponseResult {
  ok: boolean
  reason?: string
}

export interface PiPatchDecisionPayload {
  requestId: string
  approved: boolean
  selectedOpIds?: string[]
}

export interface PiPatchDecisionResult {
  ok: boolean
  requestId: string
}

/**
 * Phase 1：审批结论提交给主进程执行。主进程持有待提交的 patch/plan 与快照，
 * 通过 digest 校验后用 commitAgentPatch 直接落 SQLite（图 + 文档）。
 */
export interface PiPatchCommitPayload {
  requestId: string
  /** false = 放弃本次建议（仅清理待提交记录并留痕）。 */
  approved: boolean
  selectedOpIds?: string[]
  /**
   * Phase 2：用户显式勾选「记住这些工具的授权」时携带的授权键。
   * 主进程只在提交成功且属于本次提案 approvalKeys 时写入 SQLite 审批记忆。
   */
  rememberKeys?: string[]
}

export interface PiPatchCommitIssue {
  opId?: string
  code?: string
  message: string
}

export interface PiPatchCommitDocument {
  documentId: string
  cardPath: string
  content: unknown
}

export interface PiPatchCommitResult {
  ok: boolean
  requestId: string
  /** 是否真的写入了数据（空勾选或放弃时为 false）。 */
  applied?: boolean
  code?: string
  message?: string
  appliedOpIds?: string[]
  skippedOpIds?: string[]
  issues?: PiPatchCommitIssue[]
  undoSteps?: number
  warnings?: string[]
  /** 已写入的文档最新内容（渲染层据此广播外部写入，刷新右栏编辑器）。 */
  documents?: PiPatchCommitDocument[]
  /** Phase 2：本次成功写入 SQLite 审批记忆的授权键（未记住时缺省）。 */
  rememberedKeys?: string[]
}

/** Phase 2：一条已记住的工具授权（SQLite ai_policy_grants 行）。 */
export interface PiPolicyGrant {
  /** 授权键，形如 tool:<capabilityId>。 */
  key: string
  capabilityId: string
  grantedAt: number
  sourceSessionId?: string
  sourceRunId?: string
}

/** Phase 2：授权记忆列表 / 撤销的统一返回。 */
export interface PiPolicyGrantsResult {
  ok: boolean
  grants: PiPolicyGrant[]
  /** 仅撤销通道返回：是否确实删掉了一条授权。 */
  removed?: boolean
}

export interface PiPolicyGrantRevokePayload {
  key: string
}

/** S3 子委托：一次性 inMemory pi 会话，不落盘、不发 UI 流式事件。 */
export interface PiDelegatePayload {
  taskId: string
  /** 委托任务原文，作为子会话唯一 user message。 */
  text: string
  /** 子 Agent 自己渲染后的 systemPrompt / 采样 / 推理配置。 */
  agentSnapshot?: AiChatAgentPayload
  modelId?: string
  toolDefinitions?: AiToolDefinition[]
  allowedToolIds?: string[]
  maxToolRounds?: number
  /** Phase 1.5：子委托工具默认也在主进程执行（只读白名单）；显式 'renderer' 回退旧反向通道。 */
  toolRuntime?: 'main' | 'renderer'
  workspaceContext?: PiWorkspaceContextPayload
}

export interface PiDelegateResult {
  ok: boolean
  text: string
  rounds: number
  toolIds: string[]
  code?: string
  message?: string
}

/** 当前分支上的一个可回溯提问点。 */
export interface PiForkPoint {
  entryId: string
  text: string
}

/** 提问点列表与回溯共用同一份会话装配口径（模型 / 工具 / systemPrompt）。 */
export type PiForkPointsPayload = PiContextInspectPayload

export interface PiForkPointsResult {
  ok: boolean
  points?: PiForkPoint[]
  code?: string
  message?: string
}

export interface PiForkPayload extends PiContextInspectPayload {
  entryId: string
  /** 是否让 pi 把被放弃的分支总结成摘要（默认不总结，保留原分支）。 */
  summarize?: boolean
}

export interface PiForkResult {
  ok: boolean
  /** 目标提问的原文，由 pi 返回；渲染层回填输入框供改写。 */
  editorText?: string
  code?: string
  message?: string
}

/** 探测模型真实上下文窗口的结果；只读，不写任何配置。 */
export interface PiWindowProbeResult {
  ok: boolean
  /** 网关自报的窗口；网关不自报时为 null。 */
  probed?: number | null
  /** 按「手填 > 网关 > 内置表 > 兜底」解析出的最终窗口。 */
  contextWindow?: number
  source?: PiContextWindowSource
  /** 实际尝试过的接口，便于用户判断为什么没探到。 */
  tried?: string[]
  message?: string
}

/** 会话树可视化（一期只读）：主进程 SessionManager.getTree() 的摘要投影。 */
export interface PiSessionTreeNode {
  id: string
  parentId: string | null
  timestamp: string
  depth: number
  type: string
  preview: string
  chars: number
  role?: string
  model?: string
  tokens?: number
  cost?: number
  stopReason?: string
  toolCalls?: string[]
  firstKeptEntryId?: string
  label?: string
  childCount: number
  inPath: boolean
  /** 当前 leaf（不等于「没有子级」）；链尾判据请用 children.length === 0。 */
  isLeaf: boolean
  /** getEntries() 的写盘索引：lane 视图的行序真源，不依赖 timestamp。 */
  order: number
  children: PiSessionTreeNode[]
}

export interface PiSessionTreeStats {
  totalEntries: number
  nodeCount: number
  byType: Record<string, number>
  branchPoints: number
  maxDepth: number
  truncated: boolean
  messageCount: number
  totalTokens: number
  totalCost: number
}

export interface PiSessionTreeSnapshot {
  ok: boolean
  reason: string
  header: {
    id?: string
    timestamp?: string
    cwd?: string
    version?: number
    parentSession?: string
  } | null
  nodes: PiSessionTreeNode[]
  leafId: string | null
  branchIds: string[]
  rawLines: string[]
  rawTruncated: boolean
  filePath: string | null
  stats: PiSessionTreeStats
  message?: string
}

export interface PiSessionEntryDetail {
  ok: boolean
  reason: string
  entry: Record<string, unknown> | null
  json: string
  truncated: boolean
  filePath?: string
  message?: string
}

/** pi:session:entry:get 的入参。 */
export interface PiSessionEntryRequest {
  sessionId: string
  entryId: string
}

/** pi:sessions:create 的入参：只登记空会话元数据（写 sessions-index，不创建 JSONL）。 */
export interface PiSessionCreatePayload {
  id: string
  title?: string
}

/** pi:sessions:append-user 携带的单条用户提问（无 Key / 启动失败等 pi 未接管的降级路径）。 */
export interface PiSessionUserMessageInput {
  id: string
  content: string
  agentId?: string
  reasoningMode?: 'off' | 'on' | 'auto'
}

export interface PiSessionAppendUserPayload {
  sessionId: string
  message: PiSessionUserMessageInput
}

// ---------------------------------------------------------------------------
// Phase 0：应用运行事件真源（SQLite ai_runs / ai_run_events / ai_approvals）
// 与 SessionViewModel 投影。正文真源仍是 pi JSONL，这里只描述过程时间线、
// 审批与运行状态；渲染层切换 / 恢复会话时按这一份投影 hydrate。
// ---------------------------------------------------------------------------

export type AiRunStatus = 'running' | 'settled' | 'aborted' | 'failed'

/** Phase 4（§5.8）：七类运行失败分类（与 model/failureClass.ts 单一真源一致）。 */
export type AiFailureClass =
  | 'provider_error'
  | 'timeout'
  | 'length_truncated'
  | 'tool_error'
  | 'approval_denied'
  | 'cancelled'
  | 'engine_unavailable'

/** Phase 4（§5.8）：按失败分类决定的重试策略。 */
export type AiFailureRetryPolicy = 'retryable' | 'non_retryable' | 'degrade'

/** Phase 4（§5.7）：Task 服务任务状态（queued → running → 终态）。 */
export type AiTaskStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'

/** Phase 4（§5.7）：Task 服务只读任务记录（UI 投影，对应 model/agentTaskService TaskRecord）。 */
export interface AiTaskRecord {
  id: string
  status: AiTaskStatus
  parentTaskId?: string
  parentRunId?: string
  summary?: string
  agentId: string
  goal: string
  tools: string[]
  modelId?: string
  maxRounds: number
  isolation: 'in_memory' | 'fork'
  budgetMs?: number
  createdAt: number
  startedAt?: number
  finishedAt?: number
  elapsedMs?: number
  rounds?: number
  toolIds?: string[]
  failureClass?: AiFailureClass
  code?: string
  error?: string
}

export interface AiRunSummary {
  id: string
  sessionId: string
  status: AiRunStatus
  agentId?: string
  modelId?: string
  startedAt: number
  finishedAt?: number
  errorCode?: string
  errorMessage?: string
  /** Phase 4：失败分类（aborted / failed 时由 run_failed / run_aborted 事件投影）。 */
  failureClass?: AiFailureClass
}

/** renderer 上报单条过程事件（工具 / 计划 / 委托 / 引用 / 审批决策）。 */
export interface AiRunEventInput {
  type: string
  payload?: unknown
  at?: number
  turnIndex?: number
}

export interface AiApprovalSummary {
  opCount?: number
  opKinds?: string[]
  readyCount?: number
  blockedCount?: number
  message?: string
}

/** ai_approvals 投影：写闸门产出的变更建议（pending → approved / rejected / discarded）。 */
export interface AiSessionApproval {
  id: string
  sessionId: string
  runId: string
  kind: 'patch' | 'question'
  status: string
  requestId?: string
  createdAt: number
  resolvedAt?: number
  selectedOpIds?: string[]
  summary?: AiApprovalSummary | null
}

export interface AiTimelineThinkingEntry {
  id: string
  kind: 'thinking'
  round: number
  text: string
  at: number
  done: boolean
}

export interface AiTimelineTextEntry {
  id: string
  kind: 'text'
  round: number
  text: string
  at: number
}

export interface AiTimelineToolEntry {
  id: string
  kind: 'tool'
  round: number
  callId: string
  toolId: string
  args: string
  status: 'running' | 'done' | 'error'
  outcome: 'pending' | 'result' | 'patch' | 'error' | 'delegate'
  result: string
  ops: unknown[]
  at: number
  durationMs: number
}

export interface AiTimelineNoteEntry {
  id: string
  kind: 'note'
  round: number
  tone: 'approval' | 'plan' | 'delegation' | 'notice'
  text: string
  at: number
}

export type AiRunTimelineEntry =
  | AiTimelineThinkingEntry
  | AiTimelineTextEntry
  | AiTimelineToolEntry
  | AiTimelineNoteEntry

export interface AiSessionActiveRun {
  runId: string
  startedAt: number
  round: number
  timelineKey: string
}

/**
 * Phase 2（②）：跨进程持久化、重启后恢复的未决提案投影。
 * patch / plan 保持 unknown（由渲染层投影为 AgentPatch / PatchPlan），
 * 避免 shared 层反向依赖 application 层类型；恢复后一律人工确认，不携带 auto。
 */
export interface AiSessionPendingProposal {
  requestId: string
  sessionId: string
  runId: string
  approvalKeys?: string[]
  patch: unknown
  plan: unknown
  createdAt?: number
}

/**
 * Phase 3：Context Assembler 的分层上下文清单（§5.4）。
 * 只记来源 / token / 是否注入 / 未注入原因，绝不携带提示词、记忆或文档正文（C10）。
 */
export type AiContextLayerId =
  | 'agent_prompt'
  | 'workspace_instructions'
  | 'skills_index'
  | 'memory'
  | 'session_summary'
  | 'turn_resources'
  | 'retrieval'
  | 'tool_schemas'

export interface AiContextManifestLayer {
  id: AiContextLayerId
  source: string
  tokens: number
  included: boolean
  droppedReason?: string
}

export interface AiContextManifest {
  turnId: string
  layers: AiContextManifestLayer[]
  totalTokens: number
  budget: number
  createdAt?: number
}

/**
 * Phase 4（§5.8）：最小 checkpoint 恢复投影。
 * 进程重启或运行中断后，由 ai_runs + 未决审批 / 未决提案推导「上次停在哪」：
 * 已完成的步骤（timeline 条目数）、未决审批数、未决提案 requestId，以及能否继续。
 */
export interface AiSessionRecovery {
  runId: string
  status: AiRunStatus
  failureClass: AiFailureClass
  completedSteps: number
  pendingApprovals: number
  pendingProposalRequestId?: string
  resumable: boolean
  message?: string
}

/** 会话的可 hydrate 投影：消息由渲染层从 AiSessionRecord 取，其余由事件表重建。 */
export interface AiSessionView {
  sessionId: string
  runs: AiRunSummary[]
  /** messageId（或 `assistant-live-<runId>` / `assistant-archived-<runId>`）→ 过程条目。 */
  timelines: Record<string, AiRunTimelineEntry[]>
  approvals: AiSessionApproval[]
  pendingApprovals: AiSessionApproval[]
  /** Phase 2（②）：持久化的未决提案载荷（无 pending 提案时为 null / 缺省）。 */
  pendingProposal?: AiSessionPendingProposal | null
  /** Phase 3：最近一轮的上下文装配清单（由 context_manifest 事件投影，无则 null / 缺省）。 */
  contextManifest?: AiContextManifest | null
  /** Phase 4：最近一次中断 / 失败的恢复投影（无中断时为 null / 缺省）。 */
  recovery?: AiSessionRecovery | null
  references: AiReference[]
  activeRun: AiSessionActiveRun | null
}

/** pi:run:events:append 的入参：renderer 上报白名单内的过程事件。 */
export interface PiRunEventsAppendPayload {
  taskId: string
  sessionId?: string
  events: AiRunEventInput[]
}

export interface PiRunEventsAppendResult {
  ok: boolean
  appended: number
}
