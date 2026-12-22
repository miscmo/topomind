/**
 * 主进程 IPC handler 自报耗时接收通道（性能观测专用）。
 *
 * db:readTopoDocument 这类同步 handler 在返回前通过 `app:ipc-handler-timing`
 * 自报 computeMs；渲染侧把 invoke RTT 拆成 `readIpcHandler`（handler 内耗时）
 * 与 `readIpcQueue`（RTT − handler，含 IPC 排队与序列化）。
 *
 * 主进程推送与 invoke 回复走不同底层通道，回复先到、耗时后到的窗口很小但存在，
 * 所以这里提供 `waitIpcHandlerTiming`：先取已有值，未命中则最多等几十毫秒。
 * 订阅是全局一次性的，调用方在选中开始时 ensure 即可。
 */
import { onIpc } from './ipc'
import type { IpcHandlerTimingPayload } from '../shared/ipc/contract'

const TIMING_TTL_MS = 5000
const MAX_PENDING_ENTRIES = 64
const DEFAULT_WAIT_MS = 40

interface PendingHandlerTiming {
  computeMs: number
  at: number
}

const pendingByTarget = new Map<string, PendingHandlerTiming>()
const waitersByTarget = new Map<string, Array<(computeMs: number | null) => void>>()
let subscribed = false

function targetKey(channel: string, cardPath: string, documentId: string): string {
  return `${channel}\u0000${cardPath}\u0000${documentId}`
}

function pruneExpired(now: number): void {
  for (const [key, entry] of pendingByTarget) {
    if (now - entry.at > TIMING_TTL_MS) pendingByTarget.delete(key)
  }
}

/** 订阅一次主进程耗时推送（非 Electron 环境 onIpc 静默降级）。 */
export function ensureIpcHandlerTimingSubscribed(): void {
  if (subscribed) return
  subscribed = true
  onIpc('app:ipc-handler-timing', (payload: IpcHandlerTimingPayload) => {
    if (!payload || typeof payload.channel !== 'string' || !Number.isFinite(payload.computeMs)) return
    const now = Date.now()
    pruneExpired(now)
    const key = targetKey(payload.channel, payload.cardPath ?? '', payload.documentId ?? '')
    const waiters = waitersByTarget.get(key)
    if (waiters && waiters.length > 0) {
      waitersByTarget.delete(key)
      for (const resolve of waiters) resolve(payload.computeMs)
      return
    }
    pendingByTarget.delete(key)
    pendingByTarget.set(key, { computeMs: payload.computeMs, at: now })
    if (pendingByTarget.size > MAX_PENDING_ENTRIES) {
      const oldest = pendingByTarget.keys().next().value
      if (typeof oldest === 'string') pendingByTarget.delete(oldest)
    }
  })
}

/** 同步领取一次匹配的 handler 耗时（一次性消费，过期值视为未命中）。 */
export function takeIpcHandlerTiming(channel: string, cardPath: string, documentId: string): number | null {
  const now = Date.now()
  pruneExpired(now)
  const key = targetKey(channel, cardPath, documentId)
  const entry = pendingByTarget.get(key)
  if (!entry) return null
  pendingByTarget.delete(key)
  return entry.computeMs
}

/**
 * 等待一次匹配的 handler 耗时：命中现值立即返回，否则等到推送到达或超时返回 null。
 * 只服务于 node_select 归因上报，超时不影响业务链路。
 */
export function waitIpcHandlerTiming(
  channel: string,
  cardPath: string,
  documentId: string,
  waitMs: number = DEFAULT_WAIT_MS,
): Promise<number | null> {
  ensureIpcHandlerTimingSubscribed()
  const immediate = takeIpcHandlerTiming(channel, cardPath, documentId)
  if (immediate !== null) return Promise.resolve(immediate)
  const key = targetKey(channel, cardPath, documentId)
  return new Promise<number | null>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null
    let settled = false
    const finish = (value: number | null) => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      resolve(value)
    }
    const waiters = waitersByTarget.get(key) ?? []
    waiters.push(finish)
    waitersByTarget.set(key, waiters)
    timer = setTimeout(() => {
      const current = waitersByTarget.get(key)
      if (current) {
        const next = current.filter((waiter) => waiter !== finish)
        if (next.length > 0) waitersByTarget.set(key, next)
        else waitersByTarget.delete(key)
      }
      finish(null)
    }, Math.max(0, waitMs))
  })
}
