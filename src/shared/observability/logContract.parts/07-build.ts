/**
 * 日志契约 · 07 统一构造入口 buildLogEntry
 * 伴生模块约定见 logContract.ts 头部与 scripts/lib/source-galaxy.mjs。
 */
import { LOG_SCHEMA_VERSION, type LogLevel } from './01-schema.ts'
import {
  categoryFromKind,
  categoryFromLegacy,
  inferFactKind,
  isLogCategory,
  normalizeLogLevel,
  resolveModule,
  stableHash32,
  type LogCategory,
  type LogFactKind,
} from './02-category.ts'
import { getActionSpec } from './03-actions.ts'
import type { LogEntry, LogTarget, TraceStep } from './04-fields.ts'
import { normalizeError, redactParams, sanitizeMessage } from './05-collect.ts'
import { getActiveSpan, getCurrentTraceId, newTraceId } from './06-trace.ts'

// ============================================================
// 5. 统一构造入口：任何来源的写入都要先经过它
// ============================================================

/**
 * 采集层交给桥接层的原始输入。只允许字段字典里的键；
 * v1 幽灵字段（file/line/func）仍被丢弃，spanId/parentId 在 v3 已是正式字段，
 * 由 withSpan() 作用域自动注入，调用方不需要手填。
 */
export interface LogEntryInput {
  level?: LogLevel | string
  module?: string
  action?: string
  message?: string
  label?: string
  category?: LogCategory | string
  target?: LogTarget | null
  result?: string
  source?: string
  outcome?: string
  durationMs?: number
  params?: Record<string, unknown> | null
  /** 任意异常值；由 normalizeError 转成结构化 error。 */
  error?: unknown
  /**
   * P5 三态：字符串 = 显式指定；undefined = 跟随当前交互窗口；null = 显式独立
   * （周期聚合 / 主进程日志不归属任何用户操作，落盘时不写该字段）。
   */
  traceId?: string | null
  /** P7：产生点显式声明事实类型，覆盖前缀推断；process 类步骤由 traceBuffer 拦截，不走这里。 */
  kind?: LogFactKind
  /** P7：一次操作记录的步骤数（步骤本体在内存 traceBuffer）。 */
  stepCount?: number
  /** P7：仅 error / 慢操作 / 诊断包导出时随日志同步落盘的步骤明细。 */
  steps?: TraceStep[]
  /** 主进程统一生成的关联键不接受渲染侧传入（防伪造），仅服务端补全。 */
  meta?: Record<string, unknown> | null
}

/** D3：默认不记文档标题 / 节点名，只留长度摘要；详细模式由 P4 决定。 */
function cleanTarget(target: LogTarget | null | undefined): LogTarget | null {
  if (!target || typeof target !== 'object') return null
  const out: LogTarget = { type: sanitizeMessage(String(target.type ?? 'unknown'), 40) }
  if (typeof target.id === 'string' && target.id) out.id = sanitizeMessage(target.id, 120)
  if (typeof target.label === 'string' && target.label) out.label = `[length:${target.label.length}]`
  return out
}

/**
 * 把任意来源的日志输入规整成 v3 条目（不含 id/timestamp/sessionId/seq/workspaceId，
 * 由主进程服务层补全）。这是采集侧的唯一构造入口：logger、logAction、性能埋点、
 * ErrorBoundary、插件 LoggingApi 最终都经过它，因此等级、分类、module、脱敏、
 * 长度限制只实现一次。
 */
export function buildLogEntry(input: LogEntryInput): Partial<LogEntry> {
  const level: LogLevel = normalizeLogLevel(input.level)
  const action = typeof input.action === 'string' && input.action ? input.action.slice(0, 120) : undefined
  const spec = action ? getActionSpec(action) : undefined
  const message = sanitizeMessage(input.message || spec?.label || action || '日志事件')
  const label = sanitizeMessage(input.label || spec?.label || action || '日志事件', 80)
  const inferredCategory = categoryFromLegacy({
    level, action, module: input.module,
    category: isLogCategory(input.category) ? input.category : undefined,
  })
  // P7 M2：产生点显式声明 kind 时由它决定分类，不再靠 action 前缀猜。
  const kind = input.kind ?? inferFactKind(action ?? '', level, inferredCategory)
  const category = input.kind ? categoryFromKind(input.kind) : inferredCategory
  const params = redactParams(input.params)
  const error = input.error === undefined || input.error === null ? undefined : normalizeError(input.error)
  // P5 三态 traceId：显式值 > 当前交互窗口 > 现场生成。
  // 显式 null = 「独立事件」（周期聚合、主进程日志），不写 traceId 字段，
  // 绝不硬塞进最近一次用户操作的链路而伪造因果。
  const resolvedTraceId = input.traceId === null
    ? null
    : (input.traceId || getCurrentTraceId() || newTraceId('renderer'))
  const span = getActiveSpan()
  const meta = input.meta && typeof input.meta === 'object' ? input.meta : undefined
  const target = cleanTarget(input.target)
  // P7 M5：同一交互内「同一事实」共用一个幂等键；独立事件（traceId=null）不参与去重，
  // 周期聚合各自成立，不会被误合并。key 只含不可逆短哈希，不落明文 target。
  // 性能样本（kind=metric）是一次独立计量而不是可合并的「同一事实」：同一交互里
  // 一次长任务链路会先写 detail_read / room_load 再写 long_task，若共用幂等键，
  // 主进程 1500ms 窗口会把长任务当重复条目吃掉（实测 19 个长任务仅 6 个落盘）。
  const dedupeKey = resolvedTraceId && kind !== 'metric'
    ? `dk_${stableHash32(`${kind}|${action ?? ''}|${target?.type ?? ''}|${target?.id ?? ''}|${resolvedTraceId}`)}`
    : null

  return {
    v: LOG_SCHEMA_VERSION,
    level,
    module: resolveModule(input.module),
    category,
    kind,
    ...(action ? { action } : {}),
    message,
    label,
    ...(target ? { target } : {}),
    ...(typeof input.result === 'string' && input.result ? { result: sanitizeMessage(input.result, 40) } : {}),
    ...(typeof input.source === 'string' && input.source ? { source: sanitizeMessage(input.source, 40) } : {}),
    ...(typeof input.outcome === 'string' && input.outcome ? { outcome: sanitizeMessage(input.outcome, 40) } : {}),
    ...(typeof input.durationMs === 'number' && Number.isFinite(input.durationMs)
      ? { durationMs: Math.max(0, Math.round(input.durationMs)) } : {}),
    ...(params ? { params } : {}),
    ...(error ? { error } : {}),
    ...(resolvedTraceId ? { traceId: resolvedTraceId } : {}),
    ...(dedupeKey ? { dedupeKey } : {}),
    ...(span ? { spanId: span.spanId, ...(span.parentId ? { parentId: span.parentId } : {}) } : {}),
    ...(typeof input.stepCount === 'number' && Number.isFinite(input.stepCount)
      ? { stepCount: Math.max(0, Math.round(input.stepCount)) } : {}),
    ...(Array.isArray(input.steps) && input.steps.length > 0
      ? { steps: input.steps.slice(0, 100) } : {}),
    ...(meta ? { meta } : {}),
  }
}
