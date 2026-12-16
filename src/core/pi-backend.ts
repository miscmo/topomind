/**
 * pi-coding-agent 引擎的渲染侧 IPC 封装（阶段 2B：唯一引擎）。
 *
 * 与 ai-backend.ts 同构：业务代码只通过这里访问 window.electronAPI，
 * 不直接碰 IPC、更不能在渲染进程里 import ESM-only 的 pi SDK（主进程专属）。
 * 流式事件 / 工具反向请求 / 写闸门建议由主进程 webContents.send 推送，用订阅接收。
 *
 * 通道全部在 preload 的三个白名单里；旧 ai:chat:* / ai:sessions:* 已删除。
 */
import type { ElectronAPI } from '../types/electron-api'
import type {
  AiChatAgentPayload,
  AiSessionDeleteResult,
  AiSessionListResult,
  AiSessionRecord,
  AiSessionSummary,
  AiToolDefinition,
} from './ai-types'

const getApi = (): ElectronAPI | null => {
  const w = window as Window
  return (w.electronAPI ?? null) as ElectronAPI | null
}

function requireApi(): ElectronAPI {
  const api = getApi()
  if (!api || typeof api.invoke !== 'function') {
    throw new Error('pi 引擎 IPC 不可用：需要 Electron 桌面环境')
  }
  return api
}

function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  return requireApi().invoke(channel, ...args) as Promise<T>
}

export interface PiAgentStatus {
  enabled: boolean
  engine: 'pi' | 'native'
  initialized: boolean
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

export function getPiAgentStatus(): Promise<PiAgentStatus> {
  return invoke<PiAgentStatus>('pi:agent:status')
}

export function startPiRun(payload: PiStartPayload): Promise<PiStartResult> {
  return invoke<PiStartResult>('pi:agent:start', payload)
}

export function abortPiRun(taskId: string): Promise<{ ok: boolean; restored?: PiQueueClearResult }> {
  return invoke<{ ok: boolean; restored?: PiQueueClearResult }>('pi:agent:abort', taskId)
}

/** 运行中插话 / 排队：走 pi 官方 AgentSession.steer() / followUp()。 */
export function steerPiRun(payload: PiSteerPayload): Promise<PiSteerResult> {
  return invoke<PiSteerResult>('pi:agent:steer', payload)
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

/** 列出当前分支上可回溯的提问点（只读）。 */
export function listPiForkPoints(payload: PiForkPointsPayload): Promise<PiForkPointsResult> {
  return invoke<PiForkPointsResult>('pi:session:fork:points', payload)
}

/** 回到某个提问点重新提问（pi 官方 navigateTree，不删历史）。 */
export function forkPiSession(payload: PiForkPayload): Promise<PiForkResult> {
  return invoke<PiForkResult>('pi:session:fork', payload)
}

/** 撤回全部待发消息，原文交还渲染层回填输入框。 */
export function clearPiQueue(taskId: string): Promise<PiQueueClearResult> {
  return invoke<PiQueueClearResult>('pi:agent:queue:clear', taskId)
}

export function runPiDelegate(payload: PiDelegatePayload): Promise<PiDelegateResult> {
  return invoke<PiDelegateResult>('pi:delegate:run', payload)
}

/** 只读检视当前会话的上下文窗口占用（不 prompt、不写盘）。 */
export function inspectPiContext(payload: PiContextInspectPayload): Promise<PiContextInspectResult> {
  return invoke<PiContextInspectResult>('pi:context:inspect', payload)
}

/** 手动压缩当前会话上下文；完全走 pi 官方的 AgentSession.compact()。 */
export function compactPiContext(payload: PiContextCompactPayload): Promise<PiContextCompactResult> {
  return invoke<PiContextCompactResult>('pi:context:compact', payload)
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

/** 向网关探测模型真实上下文窗口（GET /models，Ollama 再试 POST /api/show）。 */
export function probePiContextWindow(modelId?: string): Promise<PiWindowProbeResult> {
  return invoke<PiWindowProbeResult>('pi:model:probe-window', modelId)
}

export function respondPiTool(payload: PiToolResponse): Promise<{ ok: boolean }> {
  return invoke<{ ok: boolean }>('pi:tool:response', payload)
}

export function respondPiPatch(payload: { requestId: string; approved: boolean; selectedOpIds?: string[] }): Promise<{ ok: boolean }> {
  return invoke<{ ok: boolean }>('pi:patch:decision', payload)
}

/** 会话真源门面：与 ai-backend 的四个函数同签名，engineRouter 据此无感切换。 */
export const piSessions = {
  list: (): Promise<AiSessionListResult> => invoke<AiSessionListResult>('pi:sessions:list'),
  get: (id: string): Promise<AiSessionRecord | null> => invoke<AiSessionRecord | null>('pi:sessions:get', id),
  upsert: (record: AiSessionRecord): Promise<AiSessionSummary> => invoke<AiSessionSummary>('pi:sessions:upsert', record),
  delete: (id: string): Promise<AiSessionDeleteResult> => invoke<AiSessionDeleteResult>('pi:sessions:delete', id),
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

/** 不解析 JSONL：树结构一律由主进程 SDK 给；这里的载荷只含摘要与截断后的原文行。 */
export function getPiSessionTree(sessionId: string): Promise<PiSessionTreeSnapshot> {
  return invoke<PiSessionTreeSnapshot>('pi:session:tree:get', sessionId)
}

/** 右侧详情按需取整条 entry 的裁剪副本，避免打开窗口就把全部正文拉进 renderer。 */
export function getPiSessionEntry(sessionId: string, entryId: string): Promise<PiSessionEntryDetail> {
  return invoke<PiSessionEntryDetail>('pi:session:entry:get', { sessionId, entryId })
}

/**
 * 订阅主进程推送的通道，返回取消订阅函数。
 * 采用模块级单例注册，不随组件挂载反复订阅。
 */
export function subscribePiChannel<T>(channel: string, handler: (payload: T) => void): () => void {
  const api = getApi()
  if (!api || typeof api.on !== 'function' || typeof api.off !== 'function') return () => undefined
  const listener = ((...args: unknown[]) => {
    const payload = args[0]
    if (payload && typeof payload === 'object') handler(payload as T)
  }) as (...args: unknown[]) => void
  api.on(channel, listener)
  return () => api.off(channel, listener)
}

export function subscribePiEvent(handler: (payload: PiAgentEvent) => void): () => void {
  return subscribePiChannel<PiAgentEvent>('pi:agent:event', handler)
}

export function subscribePiToolRequest(handler: (payload: PiToolRequest) => void): () => void {
  return subscribePiChannel<PiToolRequest>('pi:tool:request', handler)
}

export function subscribePiPatchRequest(handler: (payload: PiPatchRequest) => void): () => void {
  return subscribePiChannel<PiPatchRequest>('pi:patch:request', handler)
}
