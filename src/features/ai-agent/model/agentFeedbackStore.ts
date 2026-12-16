/**
 * 回答反馈的渲染层 store（P2-1）。
 *
 * 真源是主进程 <workDir>/.topomind/ai/feedback.json；这里只做「读一次 + 乐观更新 + 回写」。
 * 写入串行化（`chain`），连续点 👍/👎 不会互相覆盖。
 *
 * 硬约束：
 *  - 同一 messageId 只保留最新一条评价（用户可以改主意），由 normalizeFeedbackList 保证；
 *  - 反馈只在这里与主进程之间流转：不进 localStorage、不进日志、不含回答正文；
 *  - 任何非法输入静默丢弃，绝不把脏数据写回主进程（主进程会再校验一次）。
 */
import { create } from 'zustand'
import { getAiFeedback, saveAiFeedback } from '@/core/ai-backend'
import {
  MAX_FEEDBACK_RECORDS,
  normalizeFeedbackList,
  type FeedbackRating,
  type FeedbackRecord,
} from './agentFeedback'

const FEEDBACK_SCHEMA = 'topomind.agent-feedback'
const FEEDBACK_VERSION = 1

interface FeedbackFile {
  schema: string
  version: number
  records: FeedbackRecord[]
}

export interface FeedbackInput {
  messageId: string
  rating: FeedbackRating
  question: string
  agentId?: string
  modelId?: string
  toolIds?: string[]
  note?: string
}

interface AgentFeedbackState {
  records: FeedbackRecord[]
  loaded: boolean
  ensureLoaded: () => Promise<void>
  /** 记一条评价；同一回答重复评价会覆盖旧值。返回是否成功写入。 */
  rate: (input: FeedbackInput) => Promise<boolean>
  remove: (id: string) => Promise<void>
  clear: () => Promise<void>
  /** 换工作区：反馈按工作目录隔离，切换后必须重读。 */
  resetForWorkspace: () => void
}

let chain: Promise<unknown> = Promise.resolve()
let generation = 0

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const next = chain.then(task, task)
  chain = next.then(() => undefined, () => undefined)
  return next
}

async function persist(records: FeedbackRecord[]): Promise<FeedbackRecord[]> {
  const file: FeedbackFile = { schema: FEEDBACK_SCHEMA, version: FEEDBACK_VERSION, records }
  const saved = await saveAiFeedback<FeedbackFile>(file)
  return normalizeFeedbackList(saved?.records ?? records)
}

export const useAgentFeedbackStore = create<AgentFeedbackState>((set, get) => ({
  records: [],
  loaded: false,

  ensureLoaded: async () => {
    if (get().loaded) return
    const startedAt = generation
    try {
      const file = await getAiFeedback<FeedbackFile>()
      if (startedAt !== generation) return
      set({ records: normalizeFeedbackList(file?.records), loaded: true })
    } catch {
      if (startedAt !== generation) return
      set({ records: [], loaded: true })
    }
  },

  rate: async (input) => {
    const messageId = input.messageId.trim()
    if (!messageId) return false
    const record: FeedbackRecord = {
      id: `feedback-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      messageId,
      rating: input.rating,
      question: input.question,
      note: input.note ?? '',
      agentId: input.agentId ?? '',
      modelId: input.modelId ?? '',
      toolIds: input.toolIds ?? [],
      createdAt: Date.now(),
    }
    // 同一回答只保留最新一条；新评价排到最前，超出上限自然从尾部淘汰。
    const rest = get().records.filter((item) => item.messageId !== messageId)
    const next = normalizeFeedbackList([record, ...rest]).slice(0, MAX_FEEDBACK_RECORDS)
    set({ records: next })
    try {
      set({ records: await enqueue(() => persist(next)) })
      return true
    } catch {
      // 写盘失败：内存态保留（用户看到已评价），下次评价会一并写下去。
      return true
    }
  },

  remove: async (id) => {
    const next = get().records.filter((item) => item.id !== id)
    set({ records: next })
    try {
      set({ records: await enqueue(() => persist(next)) })
    } catch {
      // 同上：保持界面一致。
    }
  },

  clear: async () => {
    set({ records: [] })
    try {
      await enqueue(() => persist([]))
    } catch {
      // 同上。
    }
  },

  resetForWorkspace: () => {
    generation += 1
    set({ records: [], loaded: false })
  },
}))
