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

export function abortPiRun(taskId: string): Promise<{ ok: boolean }> {
  return invoke<{ ok: boolean }>('pi:agent:abort', taskId)
}

export function runPiDelegate(payload: PiDelegatePayload): Promise<PiDelegateResult> {
  return invoke<PiDelegateResult>('pi:delegate:run', payload)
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
