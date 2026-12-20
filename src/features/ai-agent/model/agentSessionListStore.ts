/**
 * 历史会话列表 + 会话切换编排（P4-S；Phase 0 改为投影驱动）。
 *
 * 职责边界：
 *  - agentSessionStore 仍是「当前活动会话」的运行时投影缓存，本 store 不复制消息；
 *  - 载入 / 切换 / 删除会话时向主进程要 SessionViewModel（sessionBackend.view）与正文，
 *    由 agentSessionStore.hydrate(messages, view) 一次性换入；不再监听 messages 反向
 *    回写整篇正文快照（旧 buildSnapshot / scheduleSave 链路已删除）；
 *  - 写入只走两个正式命令：空会话元数据登记（sessionBackend.createSession）与无 Key 等
 *    pi 未接管路径的用户提问追加（sessionBackend.appendUserMessage）；不再回写整篇正文快照；
 *  - activeSessionId 只存一个 id 到 localStorage（绝不放正文，沿用
 *    agentPreferencesStore 的口径），实现「重新打开软件自动恢复上次会话」；
 *  - 切换 / 新建会话不再中止在途任务：事件按 sessionId 路由，主进程继续把过程写入事件表，
 *    切回该会话时由投影重建；只有删除当前会话才显式中止它的在途任务。
 *
 * 降级：IPC 不可用（未进入工作目录 / 磁盘只读）时退回纯内存对话，
 * 不阻断发送，只在列表里给出错误提示。
 */
import { create } from 'zustand'
import {
  cancelRun,
  sessionBackend,
} from '../pi/engineRouter'
import type { AiSessionView, PiSessionUserMessageInput } from '@/core/pi-backend'
import type { AiSessionRecord, AiSessionSummary } from '@/core/ai-types'
import { abortAllDelegations, abortDelegationsForRun } from './agentDelegation'
import { registerActiveSessionReader } from './agentSessionContext'
import { useAgentSessionStore } from './agentSessionStore'

const ACTIVE_SESSION_KEY = 'topomind:ai-active-session'

interface AgentSessionListState {
  summaries: AiSessionSummary[]
  activeSessionId: string | null
  loaded: boolean
  loading: boolean
  error: string | null
  ensureLoaded: () => Promise<void>
  newSession: () => Promise<void>
  switchSession: (id: string) => Promise<void>
  deleteSession: (id: string) => Promise<void>
  /**
   * 无 Key / 无会话 / 启动失败 / 异常等 pi 未接管路径：把刚发出的用户提问正式追加进
   * 会话 JSONL（按消息 id 幂等去重）；正常路径由 pi 自己写入，不调用这里。
   */
  appendUserTurn: (message: PiSessionUserMessageInput, sessionId?: string) => Promise<void>
  /** 任务收敛后刷新列表摘要（标题 / 更新时间由主进程从 JSONL 派生）。 */
  refreshSummaries: () => Promise<void>
  /** 切换 / 退出工作目录时清空内存镜像，避免把旧工作区的会话带过去。 */
  resetForWorkspace: () => void
}

let inflight: Promise<void> | null = null
/** 会话命令串行队列：索引是读改写，且写入与列表刷新并发会互相覆盖。 */
let sessionQueue: Promise<unknown> = Promise.resolve()
/** 每次 reset 递增：在途 IPC 完成后不得把旧工作区的列表写回新状态。 */
let generation = 0
/** 切会话请求序号：快速连点 / 期间新建或删除时，迟到的投影不得覆盖最新状态。 */
let switchSeq = 0

function newSessionId(): string {
  return `sess-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function readActiveId(): string | null {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage.getItem(ACTIVE_SESSION_KEY)
  } catch {
    return null
  }
}

function writeActiveId(id: string | null) {
  if (typeof window === 'undefined') return
  try {
    if (id === null) window.localStorage.removeItem(ACTIVE_SESSION_KEY)
    else window.localStorage.setItem(ACTIVE_SESSION_KEY, id)
  } catch {
    // 隐私模式 / 配额不足：仅本次运行可恢复，不影响对话。
  }
}

function emptyRecord(id: string): AiSessionRecord {
  const now = Date.now()
  return { id, title: '新会话', createdAt: now, updatedAt: now, messages: [] }
}

function upsertSummary(list: AiSessionSummary[], next: AiSessionSummary): AiSessionSummary[] {
  return [next, ...list.filter((item) => item.id !== next.id)]
    .sort((a, b) => b.updatedAt - a.updatedAt)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '历史会话不可用'
}

function enqueueSession<T>(task: () => Promise<T>): Promise<T> {
  const run = sessionQueue.catch(() => undefined).then(task)
  sessionQueue = run.catch(() => undefined)
  return run
}

/** 换入历史正文与主进程投影；投影缺失时退化为仅换入正文。 */
function hydrateFrom(record: AiSessionRecord | null, view: AiSessionView | null = null) {
  useAgentSessionStore.getState().hydrate(record?.messages ?? [], view)
}

/** 删除当前会话时中止它的在途 pi 运行（迟到事件会被 store 的 taskId 校验丢弃）。 */
async function abortCurrentRun(): Promise<void> {
  const taskId = useAgentSessionStore.getState().taskId
  if (!taskId) return
  // 只取消该 run 名下的子委托；其它后台会话的委托不受影响。
  abortDelegationsForRun(taskId)
  try {
    await cancelRun(taskId)
  } catch {
    // 已结束或 IPC 不可用：删除流程继续。
  }
}

async function loadSession(
  id: string,
  isCurrent?: () => boolean,
): Promise<{ record: AiSessionRecord | null; view: AiSessionView | null }> {
  let record: AiSessionRecord | null = null
  let view: AiSessionView | null = null
  try {
    record = await sessionBackend.get(id)
  } catch (error) {
    if (!isCurrent || isCurrent()) {
      useAgentSessionListStore.setState({ error: `读取历史会话失败：${errorMessage(error)}` })
    }
  }
  if (isCurrent && !isCurrent()) return { record, view }
  try {
    view = await sessionBackend.view(id)
  } catch {
    // 投影不可用（旧库 / IPC 失败）时退化为仅换入正文。
  }
  return { record, view }
}

/** 登记一条空会话元数据（只写 sessions-index，不创建 JSONL）；失败时退回本地摘要，不阻断对话。 */
async function createEmptySession(id: string, isCurrent?: () => boolean): Promise<AiSessionSummary> {
  try {
    return await enqueueSession(() => sessionBackend.createSession({ id, title: '新会话' }))
  } catch (error) {
    if (!isCurrent || isCurrent()) {
      useAgentSessionListStore.setState({ error: `保存历史会话失败：${errorMessage(error)}` })
    }
    const now = Date.now()
    return { id, title: '新会话', createdAt: now, updatedAt: now, messageCount: 0 }
  }
}

async function loadSessions(): Promise<void> {
  const gen = generation
  const isCurrent = () => gen === generation
  const result = await enqueueSession(() => sessionBackend.list())
  if (!isCurrent()) return
  const summaries = Array.isArray(result?.sessions) ? result.sessions : []
  const savedId = readActiveId()
  let targetId = summaries.find((item) => item.id === savedId)?.id ?? summaries[0]?.id ?? null
  let nextSummaries = summaries
  if (!targetId) {
    // 首次进入：登记一条空会话，后续对话自动挂到它下面。
    const createdId = newSessionId()
    const summary = await createEmptySession(createdId, isCurrent)
    if (!isCurrent()) return
    nextSummaries = [summary]
    targetId = createdId
  }
  const { record, view } = await loadSession(targetId, isCurrent)
  if (!isCurrent()) return
  switchSeq += 1
  hydrateFrom(record ?? emptyRecord(targetId), view)
  writeActiveId(targetId)
  useAgentSessionListStore.setState({
    summaries: nextSummaries,
    activeSessionId: targetId,
    loaded: true,
    loading: false,
    error: null,
  })
}

export const useAgentSessionListStore = create<AgentSessionListState>((set, get) => ({
  summaries: [],
  activeSessionId: null,
  loaded: false,
  loading: false,
  error: null,

  ensureLoaded: () => {
    if (get().loaded) return Promise.resolve()
    if (inflight) return inflight
    set({ loading: true, error: null })
    const gen = generation
    const loadPromise: Promise<void> = loadSessions()
      .catch((error) => {
        if (gen !== generation) return
        // IPC 不可用时退回纯内存对话：清空运行时，不假装已持久化。
        hydrateFrom(null)
        set({ summaries: [], activeSessionId: null, loaded: true, error: errorMessage(error) })
      })
      .finally(() => {
        // resetForWorkspace 后新工作区可能已发起新的加载：只清理属于本次的 loading / inflight。
        if (inflight !== loadPromise) return
        set({ loading: false })
        inflight = null
      })
    inflight = loadPromise
    return inflight
  },

  newSession: async () => {
    const gen = generation
    await get().ensureLoaded()
    if (gen !== generation) return
    const state = get()
    if (!state.activeSessionId) {
      // 降级模式：仍然允许「新建会话」清空当前对话。
      hydrateFrom(null)
      return
    }
    const current = state.summaries.find((item) => item.id === state.activeSessionId)
    const isBlank = (current?.messageCount ?? 0) === 0
      && useAgentSessionStore.getState().messages.length === 0
    if (isBlank) {
      // 连续点击「新建」不产生一串空会话；复用当前空白会话。
      hydrateFrom(null)
      return
    }
    const createdId = newSessionId()
    const summary = await createEmptySession(createdId, () => gen === generation)
    if (gen !== generation) return
    switchSeq += 1
    hydrateFrom(emptyRecord(createdId))
    writeActiveId(createdId)
    set((prev) => ({
      summaries: upsertSummary(prev.summaries, summary),
      activeSessionId: createdId,
      error: null,
    }))
  },

  switchSession: async (id) => {
    await get().ensureLoaded()
    const gen = generation
    const state = get()
    if (!state.activeSessionId || id === state.activeSessionId) return
    if (!state.summaries.some((item) => item.id === id)) return
    const seq = ++switchSeq
    const isCurrent = () => seq === switchSeq && gen === generation
    hydrateFrom(null)
    const { record, view } = await loadSession(id, isCurrent)
    if (!isCurrent()) return
    hydrateFrom(record ?? emptyRecord(id), view)
    writeActiveId(id)
    set({ activeSessionId: id, error: null })
  },

  deleteSession: async (id) => {
    await get().ensureLoaded()
    const gen = generation
    const state = get()
    if (!state.summaries.some((item) => item.id === id)) return
    const deletingActive = id === state.activeSessionId
    if (deletingActive) await abortCurrentRun()
    if (gen !== generation) return
    try {
      await sessionBackend.delete(id)
    } catch (error) {
      if (gen === generation) set({ error: `删除历史会话失败：${errorMessage(error)}` })
      return
    }
    if (gen !== generation) return
    let summaries = get().summaries.filter((item) => item.id !== id)
    if (summaries.length === 0) {
      // 列表始终保留一条，避免每次删空都要走「首次进入」分支。
      const summary = await createEmptySession(newSessionId(), () => gen === generation)
      if (gen !== generation) return
      summaries = [summary]
    }
    set({ summaries, error: null })
    if (deletingActive) {
      const nextId = summaries[0].id
      const seq = ++switchSeq
      const isCurrent = () => seq === switchSeq && gen === generation
      hydrateFrom(null)
      const { record, view } = await loadSession(nextId, isCurrent)
      if (!isCurrent()) return
      hydrateFrom(record ?? emptyRecord(nextId), view)
      writeActiveId(nextId)
      set({ activeSessionId: nextId })
    }
  },

  appendUserTurn: async (message, sessionId) => {
    const listState = get()
    // sendText 会显式传入点击发送时冻结的会话 id：失败落盘不能跟随之后切换的 activeSessionId。
    const id = sessionId ?? listState.activeSessionId
    if (!listState.loaded || !id || !message.content.trim()) return
    const gen = generation
    try {
      const summary = await enqueueSession(() => sessionBackend.appendUserMessage({ sessionId: id, message }))
      if (gen !== generation) return
      set((prev) => ({ summaries: upsertSummary(prev.summaries, summary) }))
    } catch (error) {
      if (gen !== generation) return
      set({ error: `保存提问失败：${errorMessage(error)}` })
    }
  },

  refreshSummaries: async () => {
    const gen = generation
    try {
      const result = await enqueueSession(() => sessionBackend.list())
      if (gen !== generation) return
      const summaries = Array.isArray(result?.sessions) ? result.sessions : []
      if (summaries.length === 0) return
      set({ summaries })
    } catch {
      // 列表刷新失败不打断对话；下次进入 / 重开时再同步。
    }
  },

  resetForWorkspace: () => {
    generation += 1
    switchSeq += 1
    inflight = null
    sessionQueue = Promise.resolve()
    // 离开工作区：所有在途子委托一并取消（没有其它会话需要保留）。
    abortAllDelegations()
    hydrateFrom(null)
    set({ summaries: [], activeSessionId: null, loaded: false, loading: false, error: null })
  },
}))

// 活跃会话查询口由 listStore 单一数据源喂给，供 piToolEndpoint / patchActions 使用（避免循环依赖）。
registerActiveSessionReader(() => useAgentSessionListStore.getState().activeSessionId)
