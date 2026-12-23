/**
 * 日志契约 · 04 字段字典与体积上限（LogEntry / 查询 / 写入结果）
 * 伴生模块约定见 logContract.ts 头部与 scripts/lib/source-galaxy.mjs。
 */
import type { LogLevel, LogSchemaVersion } from './01-schema.ts'
import type { LogCategory, LogFactKind, LogModuleId } from './02-category.ts'
import type { LogActionId } from './03-actions.ts'

// ============================================================
// 3. 字段字典（LogEntry v2）
// ============================================================

export interface LogErrorInfo {
  name: string
  message: string
  stack?: string
}

/** 用户动作指向的对象；label 默认只保留长度摘要（v3 D3 隐私取舍）。 */
export interface LogTarget {
  type: string
  id?: string
  label?: string
}

/**
 * P3 黑匣子面包屑（D2）：只描述「发生了哪种输入、落在什么控件上」，
 * 不含输入正文、文档标题或明文路径。平时只存在于内存，error/崩溃时随日志同步 dump。
 */
export interface Breadcrumb {
  /** epoch ms */
  t: number
  type: string
  target?: { tag?: string; id?: string; role?: string; label?: string }
  view?: string
  seq: number
}

/** P3：本地 minidump 引用，dir 是逻辑目录名而非绝对路径。 */
export interface LogDumpRef {
  available: boolean
  dir: string
  file?: string
  size?: number
  createdAt?: string
}

/** P3：错误发生时的运行环境快照。 */
export interface LogEnv {
  platform: string
  arch: string
  node: string
  electron?: string
  chrome?: string
  appVersion?: string
  pid: number
  sessionId?: string | null
  workspaceId?: string
}

/**
 * 服务层补全后的完整条目。字段用 optional 是为了「读时兼容」：
 * v1 缺 v / error，v2 缺 category / sessionId / seq，查询与订阅都可能拿到
 * 不完整结构，由 _normalizeReadEntry / normalizeLogEntry 补齐。
 * 语义上的必填由 electron/log-service.js 的 write() 保证。
 */
export interface LogEntry {
  v?: LogSchemaVersion
  id?: string
  timestamp?: string
  level?: LogLevel
  module?: LogModuleId | string
  action?: LogActionId | string
  /** 人读动作名（中文），由事件目录生成；v1/v2 缺失时读时补 action label。 */
  label?: string
  category?: LogCategory
  /** 一次应用启动到退出，由主进程生成并统一补全。 */
  sessionId?: string
  /** 会话内单调递增序号，解决同毫秒乱序与跨类文件合并。 */
  seq?: number
  traceId?: string | null
  spanId?: string
  parentId?: string
  /** 工作目录路径的短哈希，不落明文路径（v3 §0.1）。 */
  workspaceId?: string
  target?: LogTarget | null
  result?: string
  source?: string
  outcome?: string
  durationMs?: number
  message?: string
  params?: Record<string, unknown> | null
  /** v2 结构化异常；v1 的散装字符串也允许，UI 会兼容格式化。 */
  error?: LogErrorInfo | string | null
  meta?: Record<string, unknown> | null
  /** P3 error 专属：错误指纹（hash(name + 归一化 message + 栈顶帧)），供 UI 聚合。 */
  fingerprint?: string
  /** P3 error 专属：崩溃前最近 50 条原始输入轨迹，只随 error 日志同步落盘（D2）。 */
  breadcrumbs?: Breadcrumb[]
  /** P3 error 专属：本地 minidump 引用。 */
  dumpRef?: LogDumpRef | null
  /** P3 error 专属：产生该错误时的运行环境。 */
  env?: LogEnv | null
  /** P7 事实唯一性：同一交互内 action + target + kind 的幂等键，主进程据此去重。 */
  dedupeKey?: string
  /** P7：被去重合并的重复条数（不静默丢弃，统计可见）。 */
  repeatCount?: number
  /** P7：产生点显式声明的事实类型；覆盖按前缀推断的 category。 */
  kind?: LogFactKind
  /** P7：一次操作在内存中记录的过程步骤数；步骤本身默认不落盘。 */
  stepCount?: number
  /** P7：仅 error / 慢操作 / 诊断包导出时 dump 的过程步骤。 */
  steps?: TraceStep[]
}

/** P7：内存 trace buffer 的步骤结构（不落盘，除非按需 dump）。 */
export interface TraceStep {
  name: string
  at: number
  durationMs?: number
  outcome?: string
  spanId?: string
  parentId?: string
  /** dump 时由主进程二次脱敏；平时只存在于内存。 */
  params?: Record<string, unknown> | null
}

export interface LogQueryInput {
  date?: string
  keyword?: string
  levels?: string[]
  actions?: string[]
  /** v3：按类过滤，主进程只扫描对应类别的物理文件。 */
  categories?: string[]
  sessionId?: string
  /** v3 P4：按 trace 反查一次操作的完整链路（性能慢样本 → 用户事件）。 */
  traceId?: string
  startTime?: string
  endTime?: string
  limit?: number
  offset?: number
}

export interface LogQueryResult {
  entries: LogEntry[]
  total: number
  parseErrors?: number
}

export interface LogWriteResult {
  /**
   * 仅表示「已被日志服务接纳」：已进内存缓冲、已广播、已排入写队列。
   * **不代表已落盘**；落盘是异步的，真实状态看 durable / pendingWrites / drain()。
   * P0-6 批量数组入参时为「批次中至少一条被接纳」（空批为 true）。
   */
  accepted: boolean
  reason?: 'filtered' | 'invalid' | 'write-failed' | 'not-ready' | 'queued'
  entry?: LogEntry
  /** P7：同一窗口内重复事实被合并（error 类不参与）。 */
  deduplicated?: boolean
  repeatCount?: number
  /**
   * 此刻是否已同步落盘。非 error 类与 WARN 级可恢复 error 走异步批量写队列，恒为 false；
   * P0-6 起仅 category=error 且 level=ERROR 的真实失败/崩溃事件（app.crash / app.error /
   * app.crash_recovered 及已登记的 ERROR 级失败事件）走独立 appendFileSync 通道，
   * 写入成功才为 true。
   */
  durable?: boolean
  /** P0-6 批量数组入参的聚合计数；单条对象入参不返回这些字段。 */
  acceptedCount?: number
  rejectedCount?: number
  durableCount?: number
  deduplicatedCount?: number
  /** 当前仍待写入的条目数（含预缓冲）。 */
  pendingWrites?: number
}

export const LOG_LIMITS = {
  maxBufferSize: 2000,
  maxFileSizeBytes: 10 * 1024 * 1024,
  retentionDays: 14,
  maxMessageLength: 500,
  maxParamsBytes: 8 * 1024,
  maxParamsDepth: 3,
  maxQueryLimit: 500,
  defaultQueryLimit: 200,
} as const
