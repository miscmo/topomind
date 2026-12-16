/**
 * 跨会话记忆的渲染层 store（P1-5）。
 *
 * 真源是主进程 <workDir>/.topomind/ai/memory.json；这里只做「读一次 + 乐观更新 + 回写」。
 * 写入串行化（`chain`）：连续点两次「记住」不会互相覆盖，也不会写出半份列表。
 *
 * 硬约束：
 *  - 记忆只由用户显式添加（设置页输入 / 回答气泡上的「记住」按钮），AI 不自动写；
 *  - 记忆正文只在这里与主进程之间流转：不进 localStorage、不进日志；
 *  - 任何非法输入静默丢弃，绝不把脏数据写回主进程（主进程会再校验一次，双保险）。
 */
import { create } from 'zustand'
import { getAiMemory, saveAiMemory } from '@/core/ai-backend'
import {
  MAX_MEMORY_ENTRIES,
  MAX_MEMORY_TEXT,
  normalizeMemoryList,
  type MemoryEntry,
} from './agentMemory'

const MEMORY_SCHEMA = 'topomind.agent-memory'
const MEMORY_VERSION = 1

interface MemoryFile {
  schema: string
  version: number
  entries: MemoryEntry[]
}

interface AgentMemoryState {
  entries: MemoryEntry[]
  loaded: boolean
  /** 读盘；失败时静默降级为空列表，不阻断对话。 */
  ensureLoaded: () => Promise<void>
  /** 返回是否真的新增（空文本 / 重复 / 超上限 / 未配置桌面环境都返回 false）。 */
  addEntry: (text: string) => Promise<boolean>
  removeEntry: (id: string) => Promise<void>
  clearEntries: () => Promise<void>
  /** 换工作区：记忆按工作目录隔离，切换后必须重读，不能把上一份带过去。 */
  resetForWorkspace: () => void
}

/** 串行化写盘：后一次写入永远基于前一次的结果。 */
let chain: Promise<unknown> = Promise.resolve()

/** 换工作区后，作废在途的读盘结果，避免旧工作区的记忆回填进新工作区。 */
let generation = 0

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const next = chain.then(task, task)
  chain = next.then(() => undefined, () => undefined)
  return next
}

function newEntryId(): string {
  return `memory-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

async function persist(entries: MemoryEntry[]): Promise<MemoryEntry[]> {
  const file: MemoryFile = { schema: MEMORY_SCHEMA, version: MEMORY_VERSION, entries }
  const saved = await saveAiMemory<MemoryFile>(file)
  return normalizeMemoryList(saved?.entries ?? entries)
}

export const useAgentMemoryStore = create<AgentMemoryState>((set, get) => ({
  entries: [],
  loaded: false,

  ensureLoaded: async () => {
    if (get().loaded) return
    const startedAt = generation
    try {
      const file = await getAiMemory<MemoryFile>()
      if (startedAt !== generation) return
      set({ entries: normalizeMemoryList(file?.entries), loaded: true })
    } catch {
      // 无桌面环境 / 读盘失败：降级为空列表，本次会话仍可对话，只是不带记忆。
      if (startedAt !== generation) return
      set({ entries: [], loaded: true })
    }
  },

  addEntry: async (text) => {
    const trimmed = text.trim().slice(0, MAX_MEMORY_TEXT)
    if (!trimmed) return false
    if (get().entries.length >= MAX_MEMORY_ENTRIES) return false
    if (get().entries.some((entry) => entry.text === trimmed)) return false
    const entry: MemoryEntry = { id: newEntryId(), text: trimmed, createdAt: Date.now() }
    const next = normalizeMemoryList([entry, ...get().entries])
    set({ entries: next })
    try {
      const saved = await enqueue(() => persist(next))
      set({ entries: saved })
      return true
    } catch {
      // 回写失败：内存态保留（用户看到已添加），下次保存会一并写下去。
      return true
    }
  },

  removeEntry: async (id) => {
    const next = get().entries.filter((entry) => entry.id !== id)
    set({ entries: next })
    try {
      set({ entries: await enqueue(() => persist(next)) })
    } catch {
      // 同上：保持界面一致，不因写盘失败把条目弹回来。
    }
  },

  clearEntries: async () => {
    set({ entries: [] })
    try {
      await enqueue(() => persist([]))
    } catch {
      // 同上。
    }
  },

  resetForWorkspace: () => {
    generation += 1
    set({ entries: [], loaded: false })
  },
}))
