import { onIpc, sendIpc } from './ipc.ts'
import { logger } from './logger.ts'

type Saver = () => Promise<void>
type DirtyChecker = () => boolean

interface CloseGuardRequestMessage {
  requestId: string
  type: 'get-dirty-state' | 'flush-all-tabs' | 'flush-dirty-tabs'
}

interface SaverEntry {
  id: symbol
  saver: Saver
  isDirty: DirtyChecker
}

interface PendingFlushEntry {
  key: string
  run: () => Promise<void>
  promise: Promise<void> | null
  retryable: (error: unknown) => boolean
}

export interface FlushResult {
  ok: boolean
  failedTabId?: string
  failedKey?: string
  error?: string
}

export interface PendingFlushOptions {
  /** 返回 false 表示失败不可自动重试（例如会覆盖 AI 新内容的陈旧草稿），只上报不排队。 */
  retryable?: (error: unknown) => boolean
}

const defaultRetryable = () => true

const tabSavers = new Map<string, SaverEntry[]>()
const pendingFlushes = new Map<string, PendingFlushEntry>()

function runPendingFlush(entry: PendingFlushEntry): Promise<void> {
  if (entry.promise) return entry.promise
  const promise = (async () => {
    try {
      await entry.run()
      pendingFlushes.delete(entry.key)
    } catch (error) {
      // 可重试失败留在表里，close-guard 才能继续重试；不可重试失败
      // （例如会覆盖 AI 新内容的陈旧草稿）必须移除，避免自动重试造成覆盖。
      if (entry.retryable(error)) {
        entry.promise = null
      } else {
        pendingFlushes.delete(entry.key)
      }
      throw error
    }
  })()
  entry.promise = promise
  return promise
}

/**
 * 切换文档时旧文档的 flush 是 fire-and-forget，但它的失败不能被新文档的
 * dirty=false 吃掉。这里按 documentKey 登记一次在途 / 失败任务，成功即移除，
 * 失败则保留到 close-guard 重试成功为止。
 */
export function startPendingFlush(
  key: string,
  run: () => Promise<void>,
  options: PendingFlushOptions = {},
): Promise<void> {
  if (!key) return Promise.resolve()
  const existing = pendingFlushes.get(key)
  if (existing) return runPendingFlush(existing)
  const entry: PendingFlushEntry = {
    key,
    run,
    promise: null,
    retryable: options.retryable ?? defaultRetryable,
  }
  pendingFlushes.set(key, entry)
  return runPendingFlush(entry)
}

export function hasPendingFlush(): boolean {
  return pendingFlushes.size > 0
}

export async function flushPendingFlushes(): Promise<FlushResult> {
  for (const entry of Array.from(pendingFlushes.values())) {
    try {
      await runPendingFlush(entry)
    } catch (error) {
      return {
        ok: false,
        failedKey: entry.key,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }
  return { ok: true }
}

export function registerTabSaver(tabId: string, saver: Saver, isDirty: DirtyChecker = () => true) {
  const entry: SaverEntry = { id: Symbol(tabId), saver, isDirty }
  const entries = tabSavers.get(tabId) ?? []
  entries.push(entry)
  tabSavers.set(tabId, entries)
  return () => {
    const current = tabSavers.get(tabId)
    if (!current) return
    const next = current.filter((item) => item.id !== entry.id)
    if (next.length === 0) {
      tabSavers.delete(tabId)
    } else {
      tabSavers.set(tabId, next)
    }
  }
}

export async function flushTabs(tabIds: string[]): Promise<FlushResult> {
  for (const tabId of tabIds) {
    const entries = tabSavers.get(tabId)
    if (!entries) continue
    for (const entry of entries) {
      try {
        await entry.saver()
      } catch (e) {
        void logger.catch('close-guard', 'flushTabs', e, { tabId })
        return { ok: false, failedTabId: tabId, error: e instanceof Error ? e.message : String(e) }
      }
    }
  }
  return { ok: true }
}

export async function flushAllTabs(): Promise<FlushResult> {
  const pending = await flushPendingFlushes()
  if (!pending.ok) return pending
  return flushTabs(Array.from(tabSavers.keys()))
}

export function getDirtyState(): { hasDirty: boolean; dirtyTabIds: string[] } {
  const dirtyTabIds = Array.from(tabSavers.entries())
    .filter(([, entries]) => entries.some((entry) => entry.isDirty()))
    .map(([tabId]) => tabId)
  return { hasDirty: dirtyTabIds.length > 0 || hasPendingFlush(), dirtyTabIds }
}

export async function flushAllDirtyTabs(): Promise<FlushResult> {
  const pending = await flushPendingFlushes()
  if (!pending.ok) return pending
  return flushTabs(getDirtyState().dirtyTabIds)
}

function isCloseGuardRequestMessage(value: unknown): value is CloseGuardRequestMessage {
  if (!value || typeof value !== 'object') return false
  const request = value as Partial<CloseGuardRequestMessage>
  return typeof request.requestId === 'string'
    && (request.type === 'get-dirty-state' || request.type === 'flush-all-tabs' || request.type === 'flush-dirty-tabs')
}

async function handleCloseGuardRequest(message: CloseGuardRequestMessage) {
  if (!window.electronAPI) return

  try {
    if (message.type === 'get-dirty-state') {
      sendIpc('app:close-guard:response', {
        requestId: message.requestId,
        type: message.type,
        result: getDirtyState(),
      })
      return
    }

    const result = message.type === 'flush-all-tabs'
      ? await flushAllTabs()
      : await flushAllDirtyTabs()

    sendIpc('app:close-guard:response', {
      requestId: message.requestId,
      type: message.type,
      result,
    })
  } catch (error) {
    sendIpc('app:close-guard:response', {
      requestId: message.requestId,
      type: message.type,
      result: {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      },
    })
  }
}

if (typeof window !== 'undefined' && window.electronAPI) {
  onIpc('app:close-guard:request', (message: unknown) => {
    if (!isCloseGuardRequestMessage(message)) return
    void handleCloseGuardRequest(message)
  })
}
