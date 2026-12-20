/**
 * pi-coding-agent 引擎的渲染侧 IPC 封装（阶段 2B：唯一引擎）。
 *
 * 与 ai-backend.ts 同构：业务代码只通过这里访问 window.electronAPI，
 * 不直接碰 IPC、更不能在渲染进程里 import ESM-only 的 pi SDK（主进程专属）。
 * 流式事件 / 工具反向请求 / 写闸门建议由主进程 webContents.send 推送，用订阅接收。
 *
 * 通道全部在 preload 的三个白名单里；旧 ai:chat:* / ai:sessions:* 已删除。
 * 所有 pi:* 通道的 args / result 单一真源是 `src/shared/ipc/contract.ts` 的
 * `IpcInvokeSignatures`（DTO 在 `src/shared/ipc/pi-types.ts`）：`invoke` 泛型按通道名
 * 推导参数与返回类型，本文件不再手写 `invoke<T>(...)` 断言；DTO 原样重导出以保持
 * 既有 `@/core/pi-backend` import 路径。
 */
import type { ElectronAPI } from '../types/electron-api'
import type {
  IpcInvokeArgs,
  IpcInvokeChannel,
  IpcInvokeResult,
  IpcReceiveChannel,
} from '../shared/ipc/contract'
import type {
  AiSessionDeleteResult,
  AiSessionListResult,
  AiSessionRecord,
  AiSessionSummary,
} from '../shared/ipc/ai-types'
import type {
  AiSessionView,
  PiAbortResult,
  PiAgentEvent,
  PiAgentStatus,
  PiContextAssetsResult,
  PiContextCompactPayload,
  PiContextCompactResult,
  PiContextInspectPayload,
  PiContextInspectResult,
  PiContextUserInstructionsResult,
  PiDelegatePayload,
  PiDelegateResult,
  PiForkPayload,
  PiForkPointsPayload,
  PiForkPointsResult,
  PiForkResult,
  PiPatchCommitPayload,
  PiPatchCommitResult,
  PiPatchDecisionPayload,
  PiPatchDecisionResult,
  PiPatchRequest,
  PiPolicyGrantRevokePayload,
  PiPolicyGrantsResult,
  PiQueueClearResult,
  PiRunEventsAppendPayload,
  PiRunEventsAppendResult,
  PiSessionAppendUserPayload,
  PiSessionCreatePayload,
  PiSessionEntryDetail,
  PiSessionTreeSnapshot,
  PiStartPayload,
  PiStartResult,
  PiSteerPayload,
  PiSteerResult,
  PiToolRequest,
  PiToolResponse,
  PiToolResponseResult,
  PiWindowProbeResult,
} from '../shared/ipc/pi-types'

export type { AiContextLayerId, AiContextManifest, AiContextManifestLayer } from '../shared/ipc/pi-types'

export type {
  PiResourceInjection,
  PiResourceKind,
  PiResourceRef,
  PiResourceStorage,
} from '../shared/ipc/pi-types'

export type {
  AiApprovalSummary,
  AiFailureClass,
  AiFailureRetryPolicy,
  AiRunEventInput,
  AiRunStatus,
  AiRunSummary,
  AiRunTimelineEntry,
  AiSessionActiveRun,
  AiSessionApproval,
  AiSessionPendingProposal,
  AiSessionRecovery,
  AiSessionView,
  AiTaskRecord,
  AiTaskStatus,
  AiTimelineNoteEntry,
  AiTimelineTextEntry,
  AiTimelineThinkingEntry,
  AiTimelineToolEntry,
  PiAbortResult,
  PiAgentEvent,
  PiAgentStatus,
  PiContextAssetsResult,
  PiContextBucket,
  PiContextBucketId,
  PiContextCategory,
  PiContextCompactPayload,
  PiContextCompactResult,
  PiContextInspectPayload,
  PiContextInspectResult,
  PiContextInstructionsSnapshot,
  PiContextSessionSummary,
  PiContextSkillItem,
  PiContextUsage,
  PiContextUserInstructionsResult,
  PiContextWindowSource,
  PiDelegatePayload,
  PiDelegateResult,
  PiForkPayload,
  PiForkPoint,
  PiForkPointsPayload,
  PiForkPointsResult,
  PiForkResult,
  PiImageAttachment,
  PiPatchCommitDocument,
  PiPatchCommitIssue,
  PiPatchCommitPayload,
  PiPatchCommitResult,
  PiPatchDecisionPayload,
  PiPatchDecisionResult,
  PiPatchPolicyPayload,
  PiPatchRequest,
  PiPermissionMode,
  PiPolicyGrant,
  PiPolicyGrantRevokePayload,
  PiPolicyGrantsResult,
  PiProbeResult,
  PiQueueClearResult,
  PiRunEventsAppendPayload,
  PiRunEventsAppendResult,
  PiSessionAppendUserPayload,
  PiSessionCreatePayload,
  PiSessionEntryDetail,
  PiSessionEntryRequest,
  PiSessionStats,
  PiSessionTokens,
  PiSessionTreeNode,
  PiSessionTreeSnapshot,
  PiSessionTreeStats,
  PiSessionUserMessageInput,
  PiStartPayload,
  PiStartResult,
  PiSteerMode,
  PiSteerPayload,
  PiSteerResult,
  PiToolRequest,
  PiToolResponse,
  PiToolResponseResult,
  PiWindowProbeResult,
} from '../shared/ipc/pi-types'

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

function invoke<C extends IpcInvokeChannel>(channel: C, ...args: IpcInvokeArgs<C>): Promise<IpcInvokeResult<C>> {
  const raw = requireApi().invoke as (channel: IpcInvokeChannel, ...invokeArgs: unknown[]) => Promise<unknown>
  return raw(channel, ...(args as unknown[])) as Promise<IpcInvokeResult<C>>
}

export function getPiAgentStatus(): Promise<PiAgentStatus> {
  return invoke('pi:agent:status')
}

export function startPiRun(payload: PiStartPayload): Promise<PiStartResult> {
  return invoke('pi:agent:start', payload)
}

export function abortPiRun(taskId: string): Promise<PiAbortResult> {
  return invoke('pi:agent:abort', taskId)
}

/** 运行中插话 / 排队：走 pi 官方 AgentSession.steer() / followUp()。 */
export function steerPiRun(payload: PiSteerPayload): Promise<PiSteerResult> {
  return invoke('pi:agent:steer', payload)
}

/** 列出当前分支上可回溯的提问点（只读）。 */
export function listPiForkPoints(payload: PiForkPointsPayload): Promise<PiForkPointsResult> {
  return invoke('pi:session:fork:points', payload)
}

/** 回到某个提问点重新提问（pi 官方 navigateTree，不删历史）。 */
export function forkPiSession(payload: PiForkPayload): Promise<PiForkResult> {
  return invoke('pi:session:fork', payload)
}

/** 撤回全部待发消息，原文交还渲染层回填输入框。 */
export function clearPiQueue(taskId: string): Promise<PiQueueClearResult> {
  return invoke('pi:agent:queue:clear', taskId)
}

export function runPiDelegate(payload: PiDelegatePayload): Promise<PiDelegateResult> {
  return invoke('pi:delegate:run', payload)
}

/** 只读检视当前会话的上下文窗口占用（不 prompt、不写盘）。 */
export function inspectPiContext(payload: PiContextInspectPayload): Promise<PiContextInspectResult> {
  return invoke('pi:context:inspect', payload)
}

/** 手动压缩当前会话上下文；完全走 pi 官方的 AgentSession.compact()。 */
export function compactPiContext(payload: PiContextCompactPayload): Promise<PiContextCompactResult> {
  return invoke('pi:context:compact', payload)
}

/** Phase 3 §5.6：本轮上下文资产（Instructions / Skills 索引 / 压缩摘要），发问前装配用。 */
export function getPiContextAssets(sessionId: string = ''): Promise<PiContextAssetsResult> {
  return invoke('pi:context:assets', sessionId)
}

/** Phase 3 §5.6：保存用户级全局指令（写入 agentDir/AGENTS.md 并返回最新快照）。 */
export function setPiUserInstructions(text: string): Promise<PiContextUserInstructionsResult> {
  return invoke('pi:context:user-instructions:set', text)
}

/** 向网关探测模型真实上下文窗口（GET /models，Ollama 再试 POST /api/show）。 */
export function probePiContextWindow(modelId?: string): Promise<PiWindowProbeResult> {
  return invoke('pi:model:probe-window', modelId)
}

export function respondPiTool(payload: PiToolResponse): Promise<PiToolResponseResult> {
  return invoke('pi:tool:response', payload)
}

export function respondPiPatch(payload: PiPatchDecisionPayload): Promise<PiPatchDecisionResult> {
  return invoke('pi:patch:decision', payload)
}
/** Phase 1：审批结论提交给主进程执行（主进程持有 patch/plan 并直接落库）。 */
export function respondPiPatchCommit(payload: PiPatchCommitPayload): Promise<PiPatchCommitResult> {
  return invoke('pi:patch:commit', payload)
}

/** Phase 2：读取 SQLite 审批记忆里已记住的工具授权（设置页展示）。 */
export function listPiPolicyGrants(): Promise<PiPolicyGrantsResult> {
  return invoke('pi:policy:grants:list')
}

/** Phase 2：撤销一条工具授权（返回撤销后的最新列表）。 */
export function revokePiPolicyGrant(payload: PiPolicyGrantRevokePayload): Promise<PiPolicyGrantsResult> {
  return invoke('pi:policy:grants:revoke', payload)
}

/** 会话真源门面：历史会话读写 + 投影 / 事件上报；写入只保留两个正式窄命令。 */
export const piSessions = {
  list: (): Promise<AiSessionListResult> => invoke('pi:sessions:list'),
  get: (id: string): Promise<AiSessionRecord | null> => invoke('pi:sessions:get', id),
  createSession: (payload: PiSessionCreatePayload): Promise<AiSessionSummary> => invoke('pi:sessions:create', payload),
  appendUserMessage: (payload: PiSessionAppendUserPayload): Promise<AiSessionSummary> => invoke('pi:sessions:append-user', payload),
  delete: (id: string): Promise<AiSessionDeleteResult> => invoke('pi:sessions:delete', id),
}

/** 不解析 JSONL：树结构一律由主进程 SDK 给；这里的载荷只含摘要与截断后的原文行。 */
export function getPiSessionTree(sessionId: string): Promise<PiSessionTreeSnapshot> {
  return invoke('pi:session:tree:get', sessionId)
}

/** 右侧详情按需取整条 entry 的裁剪副本，避免打开窗口就把全部正文拉进 renderer。 */
export function getPiSessionEntry(sessionId: string, entryId: string): Promise<PiSessionEntryDetail> {
  return invoke('pi:session:entry:get', { sessionId, entryId })
}

/** Phase 0：会话可 hydrate 投影（JSONL 消息 + 事件表时间线 / 审批 / 活跃运行）。 */
export function getPiSessionView(sessionId: string): Promise<AiSessionView | null> {
  return invoke('pi:session:view:get', sessionId)
}

/** Phase 0：renderer 上报过程事件（工具入参 / 结果 / 计划 / 委托 / 引用 / 审批决策）。 */
export function appendPiRunEvents(payload: PiRunEventsAppendPayload): Promise<PiRunEventsAppendResult> {
  return invoke('pi:run:events:append', payload)
}

/**
 * 订阅主进程推送的通道，返回取消订阅函数。
 * 采用模块级单例注册，不随组件挂载反复订阅。
 */
export function subscribePiChannel<T>(channel: IpcReceiveChannel, handler: (payload: T) => void): () => void {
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
