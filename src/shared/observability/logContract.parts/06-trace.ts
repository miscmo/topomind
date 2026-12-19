/**
 * 日志契约 · 06 trace / span 作用域与交互窗口
 * 伴生模块约定见 logContract.ts 头部与 scripts/lib/source-galaxy.mjs。
 */

/** 一次用户操作的链路 id；与性能埋点的 trace 形式保持一致。 */
const TRACE_SESSION = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
let traceSequence = 0
export function newTraceId(scope = 'app'): string {
  traceSequence += 1
  return `${scope}:${TRACE_SESSION}:${traceSequence}`
}

// ------------------------------------------------------------
// 4.1 v3 关联键作用域：trace 串一次操作，span 串内部父子树
// ------------------------------------------------------------

/**
 * P5 交互窗口：让不在显式作用域内的普通日志（106 处 logAction、log.info、
 * 性能埋点、异步回调里的采集点）也能共享同一次用户操作的 traceId。
 *
 * withTraceId 是同步 try/finally 作用域，await 之后必然复位，无法承载
 * 「点击 → 异步 IPC → 渲染完成」这条真实链路。交互窗口按时间戳**惰性过期**，
 * 不创建任何定时器（P0 曾因 flush 重试定时器在 Node 门禁里形成永动进程）。
 *
 * 取舍：窗口只传播 traceId，**不伪造 span 父子关系**；span 树仍只由
 * observeOperation 的显式作用域生成。周期聚合类日志用 traceId: null 显式声明
 * 「独立事件」，绝不硬塞进最近一次点击的链路。
 */
export const INTERACTION_TTL_MS = 2000

let activeInteraction: { traceId: string; expiresAt: number } | null = null

/** 开始（或覆盖）一次用户交互窗口；ttlMs 供门禁缩短窗口做过期用例。 */
export function startInteraction(traceId: string, ttlMs: number = INTERACTION_TTL_MS): void {
  activeInteraction = traceId ? { traceId, expiresAt: Date.now() + Math.max(0, ttlMs) } : null
}

export function endInteraction(): void {
  activeInteraction = null
}

/** 显式 trace 作用域；没有作用域时才回落到交互窗口。 */
let activeTraceId: string | null = null

/** 显式同步作用域优先；其次读未过期的交互窗口（惰性清理，无定时器）。 */
export function getCurrentTraceId(): string | null {
  if (activeTraceId) return activeTraceId
  if (activeInteraction) {
    if (Date.now() < activeInteraction.expiresAt) return activeInteraction.traceId
    activeInteraction = null
  }
  return null
}

export function withTraceId<T>(scope: string, fn: (traceId: string) => T): T {
  const previous = activeTraceId
  const next = newTraceId(scope)
  activeTraceId = next
  try {
    return fn(next)
  } finally {
    activeTraceId = previous
  }
}

interface SpanContext {
  spanId: string
  parentId: string | null
}
let activeSpan: SpanContext | null = null
let spanSequence = 0

export function newSpanId(scope = 'span'): string {
  spanSequence += 1
  return `${scope}:${TRACE_SESSION}:${spanSequence}`
}

export function getActiveSpan(): SpanContext | null {
  return activeSpan
}

/** 嵌套调用自动生成 parentId，供 P2 的 IPC / 命令 / 插件拦截层构建 span 瀑布。 */
export function withSpan<T>(scope: string, fn: (spanId: string) => T): T {
  const previous = activeSpan
  const next: SpanContext = { spanId: newSpanId(scope), parentId: previous?.spanId ?? null }
  activeSpan = next
  try {
    return fn(next.spanId)
  } finally {
    activeSpan = previous
  }
}

/**
 * 恢复一个已存在的 span 上下文。withTraceId / withSpan 是同步作用域，
 * 在 `await` 之后会复位，异步拦截层无法靠它们传播关联键；
 * P2 的 observe.ts 用本函数显式恢复根 span，再嵌套 withSpan 生成子 span。
 */
export function withSpanContext<T>(spanId: string, parentId: string | null, fn: () => T): T {
  const previous = activeSpan
  activeSpan = { spanId, parentId }
  try {
    return fn()
  } finally {
    activeSpan = previous
  }
}
