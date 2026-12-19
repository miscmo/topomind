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
import type { AiChatAgentPayload, AiToolDefinition } from './ai-types'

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
  /** 是否开启 pi 官方自动压缩（阈值触发）；缺省视为开启。 */
  autoCompact?: boolean
  /** pi 官方 prompt 缓存预热档位；缺省不改动 SDK 默认。 */
  cacheWarming?: 'off' | 'streaming' | 'idle'
  /** P1-2：随本轮外发的图片附件（data URL），主进程再校验一次后转成 pi 的 ImageContent。 */
  images?: PiImageAttachment[]
  /** P1-3：重工具延迟暴露（配合 pi 官方 tool_search 按需加载）。 */
  deferHeavyTools?: boolean
}

/** 上下文占用的单个分类。 */
export interface PiContextCategory {
  id: 'system' | 'tools' | 'messages' | 'toolResults' | 'thinking'
  label: string
  tokens: number
  /** 占上下文窗口的比例（0..1）。 */
  ratio: number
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
  seq: number
  type: string
  delta?: string
  text?: string
  code?: string
  message?: string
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
}

export interface PiToolRequest {
  requestId: string
  taskId: string
  name: string
  params: Record<string, unknown>
}

export interface PiPatchRequest {
  requestId: string
  taskId: string
  ops: unknown[]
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
