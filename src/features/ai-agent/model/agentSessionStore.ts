/**
 * AI Agent 会话状态（P0 起，P2 扩展工具轮次与 Patch 预览）。
 *
 * 设计取舍（P4-S 修订）：本 store 仍是「当前活动会话」的运行时状态，
 * 不直接落盘、不进 localStorage（项目已有 base64 内容撑爆 localStorage 的
 * 历史教训）。历史会话由 agentSessionListStore 经 IPC 写主进程 sessions.json；
 * 正文只在磁盘，工具调用明细 / 变更预览 / 委托卡片 / 引用映射仍只保留在内存，
 * 不逐条写日志（C10 / C15）。切换会话时由 hydrate() 换入新快照。
 *
 * P2 新增：
 *  - pendingPatch / pendingPlan / selectedOpIds：写工具产出的变更预览。
 *
 * 时序化改造（参考 Claude Code / Codex 的回复形态）：
 *  - timeline：一次任务内**按到达顺序**排列的过程条目（思考块 / 回答正文 / 工具调用），
 *    每条带轮次序号与时间戳。深度思考与最终回答是两个不同 kind，绝不混在同一段文本里；
 *    工具调用带参数、完整返回与变更内容，面板可逐条展开复盘。
 *  - timeline 只在内存，不落盘、不进日志（C10 / C15）；历史会话 hydrate 后没有
 *    timeline，面板回退为渲染消息正文。
 */
import { create } from 'zustand'
import type { AiChatImage, AiChatMessage, AiErrorCode, AiReference, AiSessionMessage } from '@/core/ai-types'
import type { AiContextManifest, AiFailureClass, AiSessionApproval, AiSessionRecovery, AiSessionView, PiContextUsage } from '@/core/pi-backend'
import type { AgentPatch, PatchPlan } from '@/application/ai/patch/agentPatchTypes'
import type { AgentDelegateResult } from '../tools/toolTypes'
import type { ContextFingerprint } from './contextDrift'
import type { TaskPlanStep } from '../plan/taskPlan'
import { classifyFailure } from './failureClass'

/** 一次工具调用的终态；running 期间为 'pending'。 */
export type TimelineToolOutcome = 'pending' | 'result' | 'patch' | 'error' | 'delegate'

/** 深度思考块：与最终回答分开呈现，可折叠复盘。 */
export interface TimelineThinkingEntry {
  id: string
  kind: 'thinking'
  round: number
  text: string
  at: number
  /** thinking_end 到达后置 true；未结束时面板显示「思考中」。 */
  done: boolean
}

/** 一段回答正文；同一条消息里可以有多段（多轮工具调用之间会有中间结论）。 */
export interface TimelineTextEntry {
  id: string
  kind: 'text'
  round: number
  text: string
  at: number
}

export interface TimelineToolEntry {
  id: string
  kind: 'tool'
  round: number
  callId: string
  toolId: string
  /** 入参 JSON 字符串（展开详情时原样展示）。 */
  args: string
  status: 'running' | 'done' | 'error'
  outcome: TimelineToolOutcome
  /** 工具返回给模型的完整文本。 */
  result: string
  /** 写工具产出的变更 ops；只读工具恒为空数组。 */
  ops: unknown[]
  at: number
  durationMs: number
}

/** 过程备注的语义类别：审批 / 计划 / 委托 / 通知（Phase 0 事件投影用）。 */
export type TimelineNoteTone = 'approval' | 'plan' | 'delegation' | 'notice'

/** 过程备注：不产出正文、只陈述「发生过什么」（审批状态 / 计划更新 / 委托 / 提示）。 */
export interface TimelineNoteEntry {
  id: string
  kind: 'note'
  round: number
  tone: TimelineNoteTone
  text: string
  at: number
}

export type AgentTimelineEntry = TimelineThinkingEntry | TimelineTextEntry | TimelineToolEntry | TimelineNoteEntry

/** 当前待处理变更建议的归属：审批决策要回报到正确的 run / 会话（Phase 0）。 */
export interface PendingPatchMeta {
  sessionId: string
  runId: string
  requestId: string
  approvalId?: string
  /**
   * Phase 1：'runtime' = 变更建议由主进程提案并持有，应用时走 pi:patch:commit 由主进程落库；
   * 缺省（旧链路）= 渲染层直接 commitAgentPatch。
   */
  mode?: 'runtime' | 'ui'
  /**
   * Phase 2：策略决策为 auto 时挂起自动提交。为 true 时面板暂不渲染预览（防自动提交前闪烁）；
   * 自动应用因未保存草稿暂停后会清掉该标记并置 autoPaused，转为手动确认。
   */
  auto?: boolean
  /** 自动应用已暂停（文档存在未保存草稿），当前预览等待用户手动确认。 */
  autoPaused?: boolean
  /** 自动应用策略原因（诊断 / 提示用）。 */
  autoReason?: string
  /**
   * Phase 2：本次提案涉及的可授予工具授权键（tool:<capabilityId>，仅策略为 ask 时由主进程下发）。
   * 用户在预览里勾选「记住这些工具的授权」后，应用成功时随提交回传写入 SQLite 审批记忆。
   */
  approvalKeys?: string[]
}

/**
 * 任务进行到哪一步（供面板显示实时状态）。
 *
 * 没有它，用户在「模型慢」与「内部挂死」之间无法区分 —— 两者在 UI 上都是同一个空转圈。
 * 三个阶段都必须在面板上可见：等模型首 token、跑工具、正在吐字。
 */
export type AgentActivityPhase = 'idle' | 'waiting_model' | 'tool_running' | 'writing'

export interface AgentActivity {
  phase: AgentActivityPhase
  /** tool_running 时正在执行的工具 id。 */
  toolId?: string
  /** 本轮任务开始时间（ms）；面板据此显示「已等待 N 秒」。 */
  startedAt: number
  /** 最近一次收到主进程事件的时间；渲染层看门狗据此判「挂死」。 */
  lastEventAt: number
}

const IDLE_ACTIVITY: AgentActivity = { phase: 'idle', startedAt: 0, lastEventAt: 0 }

/** S3：一次子智能体委托的可复盘卡片。 */
export interface DelegationRecord extends AgentDelegateResult {
  id: string
  parentTaskId: string
  createdAt: number
}

/**
 * 一次「输出被 max_tokens 截断」的诊断快照（只在内存，不落盘）。
 *
 * stopReason:'length' 表示**输出预算**用完了，与上下文窗口是否还空无关；
 * 深度思考的 reasoning token 与正文共享同一个预算，是最常见的成因。
 * 主进程在 settled 时把截断事实与预算诊断一起推来，面板据此提示并给出「继续生成」。
 */
export interface AgentTruncation {
  /** 被截断的那条助手气泡 id。 */
  messageId: string | null
  /** 本轮实际输出 token 数（含 reasoning token）。 */
  outputTokens: number
  /** 本轮下发的输出预算（max_tokens）。 */
  outputBudget: number
  /** 窗口 − 输入 − 4096 后的剩余输出余量；窗口未知时为 null。 */
  outputHeadroom: number | null
  /** 余量已不足最小可用预算：属于「输入把窗口挤没了」，该先压缩上下文。 */
  outputStarved: boolean
}

interface AgentSessionState {
  messages: AiChatMessage[]
  status: 'idle' | 'streaming'
  taskId: string | null
  /** 已接收的最大 chunk 序号；重复或乱序推送直接丢弃。 */
  lastSeq: number
  /** 当前任务阶段与计时；面板的状态行与渲染层看门狗都读它。 */
  activity: AgentActivity
  /** Phase 4（§5.8）：错误附带七分类失败分类，面板错误条据此显示中文标签。 */
  error: { code: AiErrorCode; message: string; failureClass?: AiFailureClass } | null
  /**
   * 一次任务内按到达顺序排列的过程条目；只在内存，不落盘。
   * 深度思考 / 工具调用 / 回答正文各有 kind，面板据此分块并支持逐条展开。
   */
  timeline: AgentTimelineEntry[]
  /** timeline 归属的助手气泡 id；历史会话 hydrate 后为 null。 */
  timelineMessageId: string | null
  /** 当前轮次序号（pi 的 turnIndex，0 起）。 */
  timelineRound: number
  /**
   * 已收敛任务的时间线归档（messageId → 条目）。任务结束后详情仍可展开复盘，
   * 直到切换会话 / 新建会话；同样只在内存，不落盘。
   */
  timelines: Record<string, AgentTimelineEntry[]>
  /**
   * 当前会话的上下文窗口占用快照（分类 token + 空闲）。
   * 由主进程在 settled / 检视 / 压缩后推来；只在内存，不落盘。
   */
  contextUsage: PiContextUsage | null
  /** 正在向主进程检视上下文用量（环形指示器加载态；有旧读数时不回退）。 */
  contextUsageLoading: boolean
  /**
   * Phase 3：最近一轮的上下文装配清单（发送瞬间写入；换会话时由 session_view 投影恢复）。
   * 只记各层来源 / token / 是否注入，不含正文；面板占用条与漂移条直接读它。
   */
  contextManifest: AiContextManifest | null
  /**
   * Phase 4（§5.8）：会话投影带回的最小 checkpoint 恢复提示（上次运行中断 / 失败）。
   * 只在 hydrate 时由主进程投影写入，正常会话为 null；新一轮开始 / 清空 / 换会话时清掉。
   */
  recovery: AiSessionRecovery | null
  /**
   * 最近一次「输出被 max_tokens 截断」的诊断快照；未截断时为 null。
   * 只在内存、不落盘；新一轮任务开始 / 换会话 / 新建会话时清空。
   */
  truncation: AgentTruncation | null
  /**
   * 运行中插话 / 排队的待发消息（pi 官方 queue_update 事件同步）。
   * 只在内存；任务收敛 / 换会话时清空。
   */
  queue: { steering: string[]; followUp: string[] }
  /**
   * 本轮发问瞬间冻结的工作区上下文指纹（选中 / 房间 / 标签页）。
   * 只在内存：面板用它与实时上下文比对，提示「你换了选中，模型还不知道」。
   */
  sentContext: ContextFingerprint | null
  /**
   * 本轮任务计划（模型通过 plan.update 提交）。只在内存、不落盘、不进日志；
   * 换会话 / 新建会话时清空。任务结束后保留，方便用户复盘它到底做了哪几步。
   */
  taskPlan: TaskPlanStep[]
  pendingPatch: AgentPatch | null
  pendingPlan: PatchPlan | null
  /** 当前待处理变更建议的 run / 会话归属；由 piToolEndpoint 在提案时写入。 */
  pendingPatchMeta: PendingPatchMeta | null
  selectedOpIds: string[]
  /** Phase 2：用户是否勾选了「记住这些工具的授权」（仅对当前待应用提案有效）。 */
  rememberApproval: boolean
  /** 主进程投影的审批记录（open / 重开会话时重建）。 */
  approvals: AiSessionApproval[]
  pendingApprovals: AiSessionApproval[]
  /** S3：委托卡片跨消息保留，只在「新建会话」时清空。 */
  delegations: DelegationRecord[]
  /** P3：[ref:i] → docId 映射，只在内存；外发文本永远不含 docId / 磁盘路径。 */
  references: AiReference[]
  addUserMessage: (content: string, meta?: { agentId?: string; reasoningMode?: 'off' | 'on' | 'auto'; images?: AiChatImage[] }) => string
  /** 运行中插话：只追加用户气泡，绝不动工具状态与时间线（当前任务还在跑）。 */
  addSteerMessage: (content: string, images?: AiChatImage[]) => void
  /** 同步 pi 官方 queue_update 推来的待发队列。 */
  setQueue: (steering: readonly string[], followUp: readonly string[]) => void
  /** 冻结本轮发问时的工作区上下文指纹；换会话 / 新建会话时清空。 */
  setSentContext: (fingerprint: ContextFingerprint | null) => void
  /** 整份覆盖本轮任务计划（模型每次都提交完整清单）。 */
  setTaskPlan: (steps: readonly TaskPlanStep[]) => void
  startAssistant: (taskId: string) => void
  appendDelta: (taskId: string, seq: number | undefined, delta: string) => void
  /** 切换阶段（等模型 / 跑工具 / 吐字）；toolId 只在 tool_running 时传。 */
  setActivity: (phase: AgentActivityPhase, toolId?: string) => void
  /** 收到主进程任何事件时刷新心跳；看门狗靠它区分「慢」与「挂死」。 */
  noteActivityEvent: () => void
  /** 新一轮（pi turn_start）：更新轮次序号，并把上一个思考块收口。 */
  beginRound: (round: number) => void
  /** 深度思考块开始（pi thinking_start）。 */
  beginThinking: () => void
  /** 追加深度思考增量；连续增量归到同一个思考块。 */
  appendThinking: (delta: string) => void
  /** 深度思考块结束（pi thinking_end）。 */
  endThinking: () => void
  /** 工具开始执行：立刻入时间线，面板即时可见「正在调用 X」。 */
  startToolCall: (input: { callId: string; toolId: string; args: string }) => void
  /** 工具执行完毕：补齐返回结果、变更 ops 与耗时。 */
  finishToolCall: (
    callId: string,
    input: { outcome: Exclude<TimelineToolOutcome, 'pending'>; result: string; ops: unknown[]; durationMs: number },
  ) => void
  /** 把说明写进当前流式气泡（与 appendAssistantNote 的「另起一条」区分）。 */
  appendAssistantText: (content: string) => void
  appendAssistantNote: (content: string) => void
  /** 任务收敛；truncation 为主进程推来的截断诊断（未截断时省略或 truncated=false）。 */
  finish: (taskId: string, cancelled: boolean, truncation?: Omit<AgentTruncation, 'messageId'> & { truncated: boolean }) => void
  /** 用户已知悉截断提示（关掉提示条）。 */
  clearTruncation: () => void
  fail: (code: AiErrorCode, message: string, taskId?: string, failureClass?: AiFailureClass) => void
  recordDelegation: (record: DelegationRecord) => void
  /** 写入主进程推来的上下文占用快照。 */
  setContextUsage: (usage: PiContextUsage | null) => void
  /** 切换上下文用量的检视加载态（只影响环形指示器的加载动画）。 */
  setContextUsageLoading: (loading: boolean) => void
  /** 写入本轮上下文装配清单（发问瞬间 / 投影恢复）。 */
  setContextManifest: (manifest: AiContextManifest | null) => void
  /** 用户已知悉恢复提示（关掉恢复条）。 */
  clearRecovery: () => void
  /** 同一 ref 编号以最新一次检索为准，避免多轮 kb.ask 留下旧映射。 */
  recordReferences: (references: readonly AiReference[]) => void
  setPendingPatch: (patch: AgentPatch, plan: PatchPlan) => void
  setPendingPatchMeta: (meta: PendingPatchMeta | null) => void
  setRememberApproval: (value: boolean) => void
  toggleOp: (opId: string) => void
  clearPendingPatch: () => void
  clearError: () => void
  /**
   * P4-S / Phase 0：换入指定历史会话的正文与主进程投影（时间线 / 引用 / 审批），
   * 同时清空所有只在内存里的运行时状态。无投影时退化为仅换入正文。
   */
  hydrate: (messages: readonly AiSessionMessage[], view?: AiSessionView | null) => void
  clearSession: () => void
}

function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

const EMPTY_TOOL_STATE = {
  pendingPatch: null,
  pendingPlan: null,
  pendingPatchMeta: null as PendingPatchMeta | null,
  selectedOpIds: [] as string[],
  rememberApproval: false,
  references: [] as AiReference[],
}

const EMPTY_APPROVAL_STATE = {
  approvals: [] as AiSessionApproval[],
  pendingApprovals: [] as AiSessionApproval[],
}

/**
 * 时间线只在「新一轮任务开始 / 换会话 / 新建会话」时重置。
 * 发下一条用户消息**不能**清它 —— 上一条回答的思考与工具详情要留着可复盘。
 */
const EMPTY_TIMELINE_STATE = {
  timeline: [] as AgentTimelineEntry[],
  timelineMessageId: null as string | null,
  timelineRound: 0,
  timelines: {} as Record<string, AgentTimelineEntry[]>,
  contextUsage: null as PiContextUsage | null,
  contextUsageLoading: false,
}

/** 往时间线尾部追加正文：连续的正文增量合并成同一段，跨思考 / 工具则新起一段。 */
function appendTimelineText(
  entries: readonly AgentTimelineEntry[],
  round: number,
  delta: string,
): AgentTimelineEntry[] {
  if (!delta) return [...entries]
  const last = entries[entries.length - 1]
  if (last && last.kind === 'text') {
    const merged: TimelineTextEntry = { ...last, text: last.text + delta }
    return [...entries.slice(0, -1), merged]
  }
  return [...entries, { id: newId('tl-text'), kind: 'text', round, text: delta, at: Date.now() }]
}

/** 把尾部未结束的思考块标记为已结束；没有则原样返回。 */
function closeThinking(entries: readonly AgentTimelineEntry[]): AgentTimelineEntry[] {
  const last = entries[entries.length - 1]
  if (!last || last.kind !== 'thinking' || last.done) return [...entries]
  return [...entries.slice(0, -1), { ...last, done: true }]
}

/** 任务收敛时把当前时间线归档到所属气泡名下，详情在任务结束后仍可展开。 */
function archiveTimeline(state: {
  timelineMessageId: string | null
  timeline: readonly AgentTimelineEntry[]
  timelines: Record<string, AgentTimelineEntry[]>
}): Record<string, AgentTimelineEntry[]> {
  const id = state.timelineMessageId
  if (!id || state.timeline.length === 0) return state.timelines
  return { ...state.timelines, [id]: closeThinking(state.timeline) }
}

export const useAgentSessionStore = create<AgentSessionState>((set) => ({
  messages: [],
  status: 'idle',
  taskId: null,
  lastSeq: 0,
  activity: IDLE_ACTIVITY,
  error: null,
  ...EMPTY_TOOL_STATE,
  ...EMPTY_TIMELINE_STATE,
  ...EMPTY_APPROVAL_STATE,
  delegations: [],
  queue: { steering: [] as string[], followUp: [] as string[] },
  sentContext: null as ContextFingerprint | null,
  taskPlan: [] as TaskPlanStep[],
  truncation: null as AgentTruncation | null,
  contextManifest: null as AiContextManifest | null,
  recovery: null as AiSessionRecovery | null,

  addUserMessage: (content, meta) => {
    const id = newId('user')
    set((state) => ({
      messages: [...state.messages, { id, role: 'user', content, ...(meta ?? {}) }],
      error: null,
      ...EMPTY_TOOL_STATE,
    }))
    return id
  },

  addSteerMessage: (content, images) => set((state) => ({
    messages: [...state.messages, {
      id: newId('user'), role: 'user', content,
      ...(images?.length ? { images } : {}),
    }],
  })),

  setQueue: (steering, followUp) => set({
    queue: { steering: [...steering], followUp: [...followUp] },
  }),

  setSentContext: (fingerprint) => set({ sentContext: fingerprint }),

  setTaskPlan: (steps) => set({ taskPlan: [...steps] }),

  startAssistant: (taskId) => set((state) => {
    const now = Date.now()
    const messageId = newId('assistant')
    return {
      taskId,
      status: 'streaming',
      lastSeq: 0,
      error: null,
      recovery: null,
      activity: { phase: 'waiting_model', startedAt: now, lastEventAt: now },
      ...EMPTY_TOOL_STATE,
      ...EMPTY_TIMELINE_STATE,
      // 上一轮的截断提示属于上一条回答：新一轮开始即作废，避免旧提示一直挂着。
      truncation: null,
      messages: [...state.messages, { id: messageId, role: 'assistant', content: '', streaming: true }],
      timelineMessageId: messageId,
      // 占用快照描述的是整个会话而不是单次任务：新一轮开始时保留上一轮的读数，
      // 否则 streaming 期间用量条会空白，收尾时才突然跳出来。
      contextUsage: state.contextUsage,
      contextUsageLoading: state.contextUsageLoading,
    }
  }),

  setActivity: (phase, toolId) => set((state) => {
    if (state.status !== 'streaming') return state
    if (state.activity.phase === phase && state.activity.toolId === toolId) return state
    return { activity: { ...state.activity, phase, ...(toolId ? { toolId } : { toolId: undefined }) } }
  }),

  noteActivityEvent: () => set((state) => {
    if (state.status !== 'streaming') return state
    return { activity: { ...state.activity, lastEventAt: Date.now() } }
  }),

  beginRound: (round) => set((state) => {
    if (state.status !== 'streaming') return state
    const next = Math.max(0, Math.floor(round))
    if (next === state.timelineRound) return state
    return { timelineRound: next, timeline: closeThinking(state.timeline) }
  }),

  beginThinking: () => set((state) => {
    if (state.status !== 'streaming') return state
    // 同一轮里 thinking_start 只开一个块；重复到达（重放 / 乱序）不叠加。
    const last = state.timeline[state.timeline.length - 1]
    if (last && last.kind === 'thinking' && !last.done) return state
    const entry: TimelineThinkingEntry = {
      id: newId('tl-thinking'), kind: 'thinking', round: state.timelineRound, text: '', at: Date.now(), done: false,
    }
    return { timeline: [...state.timeline, entry] }
  }),

  appendThinking: (delta) => set((state) => {
    if (state.status !== 'streaming' || !delta) return state
    const last = state.timeline[state.timeline.length - 1]
    if (last && last.kind === 'thinking' && !last.done) {
      const merged: TimelineThinkingEntry = { ...last, text: last.text + delta }
      return { timeline: [...state.timeline.slice(0, -1), merged] }
    }
    // 没有 thinking_start（老宿主 / 事件丢失）也要能显示：直接补一个块。
    const entry: TimelineThinkingEntry = {
      id: newId('tl-thinking'), kind: 'thinking', round: state.timelineRound, text: delta, at: Date.now(), done: false,
    }
    return { timeline: [...state.timeline, entry] }
  }),

  endThinking: () => set((state) => {
    if (state.status !== 'streaming') return state
    return { timeline: closeThinking(state.timeline) }
  }),

  startToolCall: ({ callId, toolId, args }) => set((state) => {
    if (state.status !== 'streaming' || !callId) return state
    if (state.timeline.some((item) => item.kind === 'tool' && item.callId === callId)) return state
    const entry: TimelineToolEntry = {
      id: newId('tl-tool'),
      kind: 'tool',
      round: state.timelineRound,
      callId,
      toolId,
      args,
      status: 'running',
      outcome: 'pending',
      result: '',
      ops: [],
      at: Date.now(),
      durationMs: 0,
    }
    return { timeline: [...closeThinking(state.timeline), entry] }
  }),

  finishToolCall: (callId, { outcome, result, ops, durationMs }) => set((state) => {
    if (state.status !== 'streaming') return state
    let changed = false
    const timeline = state.timeline.map((item) => {
      if (item.kind !== 'tool' || item.callId !== callId || item.status !== 'running') return item
      changed = true
      const next: TimelineToolEntry = {
        ...item,
        status: outcome === 'error' ? 'error' : 'done',
        outcome,
        result,
        ops,
        durationMs,
      }
      return next
    })
    return changed ? { timeline } : state
  }),

  appendDelta: (taskId, seq, delta) => set((state) => {
    if (state.status !== 'streaming' || state.taskId !== taskId || !delta) return state
    // 幂等：主进程为每个 chunk 编了单调递增序号，重复订阅 / IPC 重发 / 迟到帧
    // 都不会把同一个 token 拼进回答两次。旧版主进程无 seq 时退化为不去重。
    if (typeof seq === 'number' && seq <= state.lastSeq) return state
    const last = state.messages[state.messages.length - 1]
    if (!last || last.role !== 'assistant') return state
    const updated: AiChatMessage = { ...last, content: last.content + delta }
    return {
      messages: [...state.messages.slice(0, -1), updated],
      timeline: appendTimelineText(closeThinking(state.timeline), state.timelineRound, delta),
      lastSeq: typeof seq === 'number' ? seq : state.lastSeq,
    }
  }),

  // 轮次上限收尾用：说明与随后流式的最终答复必须落在同一条气泡里，
  // 否则原本那条空占位会永远留在面板上显示「正在生成…」。
  appendAssistantText: (content) => set((state) => {
    const last = state.messages[state.messages.length - 1]
    if (last && last.role === 'assistant') {
      return {
        messages: [...state.messages.slice(0, -1), { ...last, content: last.content + content }],
        timeline: appendTimelineText(state.timeline, state.timelineRound, content),
      }
    }
    return {
      messages: [...state.messages, { id: newId('assistant'), role: 'assistant', content }],
      timeline: appendTimelineText(state.timeline, state.timelineRound, content),
    }
  }),

  appendAssistantNote: (content) => set((state) => ({
    messages: [...state.messages, { id: newId('assistant'), role: 'assistant', content }],
  })),

  finish: (taskId, cancelled, truncation) => set((state) => {
    if (state.taskId !== taskId || state.status !== 'streaming') return state
    const last = state.messages[state.messages.length - 1]
    const hasTimeline = state.timeline.length > 0
    let messages = state.messages
    if (last && last.role === 'assistant') {
      if (last.content === '' && !cancelled && !hasTimeline) {
        // 纯空白轮次（既没有正文也没有任何过程条目）：移除占位，不留空洞。
        messages = state.messages.slice(0, -1)
      } else {
        const content = last.content || (cancelled ? '（已停止生成）' : '')
        messages = [...state.messages.slice(0, -1), { ...last, content, streaming: false }]
      }
    }
    return {
      messages,
      status: 'idle',
      taskId: null,
      lastSeq: 0,
      activity: IDLE_ACTIVITY,
      timelines: archiveTimeline(state),
      timeline: [],
      timelineMessageId: null,
      timelineRound: 0,
      queue: { steering: [], followUp: [] },
      // 截断必须可见：哪怕正文只写了一半，也要留下诊断快照让面板提示 + 提供「继续生成」。
      truncation: truncation?.truncated
        ? {
          messageId: last?.role === 'assistant' ? last.id : null,
          outputTokens: truncation.outputTokens,
          outputBudget: truncation.outputBudget,
          outputHeadroom: truncation.outputHeadroom,
          outputStarved: truncation.outputStarved,
        }
        : null,
    }
  }),

  clearTruncation: () => set({ truncation: null }),

  fail: (code, message, taskId, failureClass) => set((state) => {
    // 旧任务迟到的错误不能打断已经开启的新会话。
    if (taskId && state.taskId !== taskId) return state
    const last = state.messages[state.messages.length - 1]
    const hasTimeline = state.timeline.length > 0
    // 失败时移除那条空的流式占位；但有过程条目时必须留下气泡，否则工具详情无处可看。
    const messages = last?.role === 'assistant' && last.content === '' && !hasTimeline
      ? state.messages.slice(0, -1)
      : state.messages.map((item) => ({ ...item, streaming: false }))
    return {
      messages, status: 'idle', taskId: null, lastSeq: 0,
      activity: IDLE_ACTIVITY,
      // Phase 4（§5.8）：宿主透传的失败分类优先，缺省按错误码由单一真源推导。
      error: { code, message, failureClass: failureClass ?? classifyFailure(code) },
      pendingPatch: null, pendingPlan: null, selectedOpIds: [],
      timelines: archiveTimeline(state),
      timeline: [],
      timelineMessageId: null,
      timelineRound: 0,
      queue: { steering: [], followUp: [] },
    }
  }),

  recordDelegation: (record) => set((state) => ({
    delegations: [...state.delegations.filter((item) => item.id !== record.id), record].slice(-20),
  })),

  setContextUsage: (usage) => set({ contextUsage: usage }),

  setContextUsageLoading: (loading) => set({ contextUsageLoading: loading }),

  setContextManifest: (manifest) => set({ contextManifest: manifest }),

  clearRecovery: () => set({ recovery: null }),

  recordReferences: (references) => set((state) => {
    const merged = new Map(state.references.map((item) => [item.ref, item]))
    for (const item of references) merged.set(item.ref, item)
    return { references: [...merged.values()].sort((a, b) => a.ref - b.ref).slice(-20) }
  }),

  setPendingPatch: (patch, plan) => set({
    pendingPatch: patch,
    pendingPlan: plan,
    selectedOpIds: plan.items.filter((item) => item.status === 'ready').map((item) => item.opId),
    rememberApproval: false,
  }),

  setPendingPatchMeta: (meta) => set({ pendingPatchMeta: meta }),

  setRememberApproval: (value) => set({ rememberApproval: value }),

  toggleOp: (opId) => set((state) => ({
    selectedOpIds: state.selectedOpIds.includes(opId)
      ? state.selectedOpIds.filter((id) => id !== opId)
      : [...state.selectedOpIds, opId],
  })),

  clearPendingPatch: () => set({ pendingPatch: null, pendingPlan: null, pendingPatchMeta: null, selectedOpIds: [], rememberApproval: false }),

  clearError: () => set({ error: null }),

  hydrate: (messages, view) => set(() => {
    const projected: AiChatMessage[] = messages.map((item) => ({
      id: item.id,
      role: item.role,
      content: item.content,
      ...(item.agentId ? { agentId: item.agentId } : {}),
      ...(item.reasoningMode ? { reasoningMode: item.reasoningMode } : {}),
    }))
    const timelines: Record<string, AgentTimelineEntry[]> = {}
    if (view) {
      for (const [key, entries] of Object.entries(view.timelines ?? {})) {
        if (Array.isArray(entries)) timelines[key] = entries.map((entry) => ({ ...entry } as AgentTimelineEntry))
      }
      // 失败 / 中断的 run 在 JSONL 里没有助手消息，投影用合成键归档时间线；补一条气泡让它可复盘。
      for (const run of view.runs ?? []) {
        const archivedKey = `assistant-archived-${run.id}`
        if (!timelines[archivedKey]) continue
        if (!projected.some((item) => item.id === archivedKey)) {
          projected.push({ id: archivedKey, role: 'assistant', content: '' })
        }
      }
    }
    const pendingProposal = view?.pendingProposal ?? null
    let restoredProposal: {
      pendingPatch: AgentPatch
      pendingPlan: PatchPlan
      pendingPatchMeta: PendingPatchMeta
      selectedOpIds: string[]
    } | null = null
    if (
      pendingProposal
      && pendingProposal.patch && typeof pendingProposal.patch === 'object'
      && pendingProposal.plan && typeof pendingProposal.plan === 'object'
    ) {
      const plan = pendingProposal.plan as PatchPlan
      const items = Array.isArray(plan.items) ? plan.items : []
      restoredProposal = {
        pendingPatch: pendingProposal.patch as AgentPatch,
        pendingPlan: plan,
        pendingPatchMeta: {
          sessionId: pendingProposal.sessionId || (view?.sessionId ?? ''),
          runId: pendingProposal.runId,
          requestId: pendingProposal.requestId,
          mode: 'runtime',
          ...(Array.isArray(pendingProposal.approvalKeys) && pendingProposal.approvalKeys.length > 0
            ? { approvalKeys: pendingProposal.approvalKeys }
            : {}),
        },
        selectedOpIds: items.filter((item) => item.status === 'ready').map((item) => item.opId),
      }
    }
    const base = {
      messages: projected,
      status: 'idle' as const,
      taskId: null as string | null,
      lastSeq: 0,
      activity: IDLE_ACTIVITY,
      error: null,
      ...EMPTY_TOOL_STATE,
      ...EMPTY_TIMELINE_STATE,
      ...EMPTY_APPROVAL_STATE,
      // Phase 2（②）：投影带回持久化的未决提案时恢复预览与人工确认元信息；
      // 恢复出的提案一律按人工确认处理（不带 auto 标记、不勾选记住授权）。
      ...restoredProposal,
      delegations: [] as DelegationRecord[],
      queue: { steering: [] as string[], followUp: [] as string[] },
      sentContext: null as ContextFingerprint | null,
      taskPlan: [] as TaskPlanStep[],
      truncation: null as AgentTruncation | null,
      timelines,
      references: view && Array.isArray(view.references) ? [...view.references] : [] as AiReference[],
      approvals: view && Array.isArray(view.approvals) ? [...view.approvals] : [] as AiSessionApproval[],
      pendingApprovals: view && Array.isArray(view.pendingApprovals) ? [...view.pendingApprovals] : [] as AiSessionApproval[],
      // Phase 3：投影带回最近一轮上下文装配清单；无投影 / 旧会话时为 null。
      contextManifest: view?.contextManifest ?? null,
      // Phase 4（§5.8）：上次运行中断 / 失败时恢复最小 checkpoint 提示；正常会话 / 旧投影为 null。
      recovery: view?.recovery ?? null,
    }
    const activeRun = view?.activeRun ?? null
    if (!activeRun) return base
    // 仍在主进程运行中的 run：补一条流式占位气泡，接续后续 delta 事件。
    const timelineKey = activeRun.timelineKey || `assistant-live-${activeRun.runId}`
    const liveEntries = timelines[timelineKey] ?? []
    timelines[timelineKey] = liveEntries
    const liveText = liveEntries
      .filter((entry): entry is TimelineTextEntry => entry.kind === 'text')
      .map((entry) => entry.text)
      .join('')
    const placeholder: AiChatMessage = { id: timelineKey, role: 'assistant', content: liveText, streaming: true }
    const existing = projected.findIndex((item) => item.id === timelineKey)
    if (existing >= 0) projected[existing] = placeholder
    else projected.push(placeholder)
    const now = Date.now()
    return {
      ...base,
      messages: projected,
      status: 'streaming' as const,
      taskId: activeRun.runId,
      timeline: liveEntries,
      timelineMessageId: timelineKey,
      timelineRound: Math.max(0, Math.floor(Number(activeRun.round) || 0)),
      activity: {
        phase: 'waiting_model' as const,
        startedAt: Number(activeRun.startedAt) || now,
        lastEventAt: now,
      },
    }
  }),

  // 取消流式请求由面板负责发 IPC；这里只重置状态，避免反向依赖 core/ai-backend。
  clearSession: () => set({
    messages: [], status: 'idle', taskId: null, lastSeq: 0, activity: IDLE_ACTIVITY, error: null,
    ...EMPTY_TOOL_STATE, ...EMPTY_TIMELINE_STATE, ...EMPTY_APPROVAL_STATE, delegations: [],
    queue: { steering: [], followUp: [] }, sentContext: null, taskPlan: [], truncation: null,
    contextManifest: null, recovery: null,
  }),
}))
