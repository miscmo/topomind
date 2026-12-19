/**
 * 日志契约 · 02 一级分类 / 事实类型 / 模块域与读时归类
 * 伴生模块约定见 logContract.ts 头部与 scripts/lib/source-galaxy.mjs。
 */
import { PERFORMANCE_ACTION } from '../performanceContract.ts'
import { DEFAULT_LOG_LEVEL, LOG_LEVELS, type LogLevel } from './01-schema.ts'

// ============================================================
// 1.2 v3 一级分类：四类日志拼成一条因果链
// ============================================================

/**
 * 每条日志必须且只能属于一类；分类不靠 module/action 猜，而是显式一级字段。
 * 保留期按类独立，物理文件也按类分开（见 electron/log-service.js）。
 * `audit` 为未来权限/外链审计预留，当前不启用，不参与分文件。
 */
export const LOG_CATEGORIES = {
  user: { id: 'user', label: '用户事件', shortLabel: '用户', retentionDays: 30, description: '用户做了什么：语义动作全量，原始输入只进内存' },
  internal: { id: 'internal', label: '内部事件', shortLabel: '内部', retentionDays: 14, description: '软件因此做了什么：状态迁移、IPC、命令、定时任务、插件生命周期' },
  performance: { id: 'performance', label: '性能', shortLabel: '性能', retentionDays: 14, description: '花了多久：沿用 PERFORMANCE_METRICS 的采样与阈值' },
  error: { id: 'error', label: '异常', shortLabel: '异常', retentionDays: 90, description: '哪里断了：错误全量、结构化异常、指纹与面包屑' },
} as const

export type LogCategory = keyof typeof LOG_CATEGORIES
export const LOG_CATEGORY_IDS = Object.keys(LOG_CATEGORIES) as LogCategory[]

export const CATEGORY_RETENTION_DAYS: Record<LogCategory, number> = {
  user: LOG_CATEGORIES.user.retentionDays,
  internal: LOG_CATEGORIES.internal.retentionDays,
  performance: LOG_CATEGORIES.performance.retentionDays,
  error: LOG_CATEGORIES.error.retentionDays,
}

// ------------------------------------------------------------
// 1.1 P7 事实唯一性：一条日志 = 一个事实，不是一次函数调用
// ------------------------------------------------------------

/**
 * 事实类型（P7 M2）。分类由产生点声明的 kind 推导，而不是靠 action 前缀猜：
 * `node.` 前缀曾把「store 写回」也判成用户事件，是重复日志被放大的原因之一。
 */
export type LogFactKind = 'intent' | 'state' | 'process' | 'periodic' | 'failure' | 'metric'

export const FACT_KIND_CATEGORY: Record<LogFactKind, LogCategory> = {
  intent: 'user',
  state: 'internal',
  process: 'internal',
  periodic: 'internal',
  failure: 'error',
  metric: 'performance',
}

/** 事实基数：门禁据此判断「同一 action 多个产生点」是否合理。 */
export type FactCardinality = 'per-interaction' | 'per-state-change' | 'per-event'

/** 事实归属层：一个事实只允许一个 owner 产生。 */
export type FactOwner = 'interaction' | 'state' | 'process' | 'failure' | 'periodic' | 'metric'

/**
 * 显式声明分组（单一真源）。未列出的 action 由 inferFactKind() 兜底推导，
 * validateEventCatalog() 会保证每个事件都有合法 kind，新增事件必须来这里登记。
 */
export const FACT_KIND_GROUPS: Record<LogFactKind, readonly string[]> = {
  intent: [
    'user.command', 'user.document_open', 'user.node_click', 'user.tab_close',
    'user.tab_switch', 'user.view_open', 'user.room_enter',
    'kb.open', 'kb.create', 'kb.import', 'kb.delete', 'kb.sort', 'kb.trash_restore', 'kb.trash_clear',
    'node.create', 'node.delete', 'node.rename', 'node.enter', 'node.move', 'node.style_update',
    'container.create', 'edge.create', 'edge.delete', 'edge.update',
    'room.navigate', 'graph.page_enter', 'workspace.select', 'workspace.enter', 'workspace.leave',
    'document.create', 'document.import', 'document.save', 'document.rename', 'document.delete', 'document.move',
    'document.style_update', 'document.export', 'attachment.upload', 'attachment.delete', 'attachment.open',
    'ui.context_menu', 'ui.shortcut', 'ui.view', 'ui.tab',
    'ai.agent_save', 'ai.patch_preview', 'ai.patch_reject', 'ai.tool',
    // 回滚是用户主动发起的一次内容写盘（不是撤销），按交互意图归类。
    'htmlcard.rollback',
  ],
  state: ['node.select', 'room.load', 'room.load_discard', 'kb.list_load', 'kb.node_count_load', 'ai.agent_select', 'ai.patch_commit', 'htmlcard.degraded'],
  process: ['kb.create_dialog', 'kb.import_dialog', 'store.call', 'htmlcard.action', 'htmlcard.reload', 'htmlcard.log'],
  periodic: ['ipc.invoke', 'ipc.audit', 'timer.aggregate', 'app.lifecycle', 'app.startup', 'app.quit', 'app.diagnostic_export', 'plugin.state', 'plugin.activate', 'plugin.deactivate', 'plugin.log'],
  failure: [
    'app.crash', 'app.error', 'app.crash_recovered',
    // 卡片是任意 JS：被拒 / 失败 / 报错都是「哪里断了」，必须进 error 类（90 天保留）。
    'htmlcard.action_rejected', 'htmlcard.action_failed', 'htmlcard.error',
    'htmlcard.resize_rejected', 'htmlcard.output_rejected', 'htmlcard.rollback_failed',
  ],
  metric: [],
}

const KIND_BY_ACTION = new Map<string, LogFactKind>()
for (const [kind, ids] of Object.entries(FACT_KIND_GROUPS)) {
  for (const id of ids) KIND_BY_ACTION.set(id, kind as LogFactKind)
}

/** 未显式登记的事件按级别/前缀兜底推导；失败与性能指标优先。 */
export function inferFactKind(id: string, level?: string, category?: LogCategory): LogFactKind {
  const explicit = KIND_BY_ACTION.get(id)
  if (explicit) return explicit
  if (category === 'performance' || id.startsWith('perf.') || id === PERFORMANCE_ACTION) return 'metric'
  if (category === 'error' || level === 'ERROR' || /_failed$|failed|\.error|\.crash|_reject|crash_recovered/.test(id)) return 'failure'
  if (category === 'internal' || /^(?:app|ipc|timer|plugin|internal|store)\./.test(id)) return 'periodic'
  return 'intent'
}

export function categoryFromKind(kind: LogFactKind): LogCategory {
  return FACT_KIND_CATEGORY[kind]
}

/** FNV-1a 32 位短哈希：dedupeKey 只用于去重，不承载可逆信息。 */
export function stableHash32(input: string): string {
  let hash = 2166136261
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}

export function isLogCategory(value: unknown): value is LogCategory {
  return typeof value === 'string' && (LOG_CATEGORY_IDS as string[]).includes(value)
}

/**
 * 分类规则的唯一真源：由 gen-event-types.mts 写入主进程 JS 产物，
 * 保证渲染侧 buildLogEntry 与主进程读时归类口径一致。
 */
export const CATEGORY_RULES = {
  userPrefixes: [
    'kb.', 'node.', 'container.', 'edge.', 'room.navigate', 'graph.page_enter',
    'ui.', 'document.', 'attachment.', 'user.',
  ],
  internalPrefixes: [
    'app.', 'workspace.', 'plugin.', 'store.', 'room.load', 'internal.', 'performance.',
    'ipc.', 'timer.', 'htmlcard.',
  ],
  errorActionPattern: '(?:_failed|failed|\\.error|\\.crash|_reject|crash_recovered)',
  defaultCategory: 'internal',
} as const

const ERROR_ACTION_HINT = new RegExp(CATEGORY_RULES.errorActionPattern, 'i')

/**
 * 读时归类只需要这四个字段。用最小结构声明而不是引 04 的 LogEntry：
 * 04 字段字典要引本模块的 LogCategory/LogFactKind，类型层面的反向引用会构成 import 环。
 */
export interface LegacyCategoryEntry {
  category?: unknown
  action?: unknown
  level?: unknown
  module?: unknown
}

/**
 * 读时兼容 + 采集兜底：v1/v2 老日志没有 category，按等级、action、module 推断。
 * 已带合法 category 的新条目直接返回，不重复推断。
 */
export function categoryFromLegacy(entry: LegacyCategoryEntry | null | undefined): LogCategory {
  if (!entry || typeof entry !== 'object') return CATEGORY_RULES.defaultCategory
  if (isLogCategory(entry.category)) return entry.category
  const action = typeof entry.action === 'string' ? entry.action : ''
  const level = normalizeLogLevel(entry.level)
  if (level === 'ERROR' || ERROR_ACTION_HINT.test(action)) return 'error'
  if (action === PERFORMANCE_ACTION || entry.module === 'performance' || action.startsWith('perf.')) return 'performance'
  if (CATEGORY_RULES.userPrefixes.some((prefix) => action.startsWith(prefix))) return 'user'
  if (CATEGORY_RULES.internalPrefixes.some((prefix) => action.startsWith(prefix))) return 'internal'
  return CATEGORY_RULES.defaultCategory
}

export function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === 'string' && (LOG_LEVELS as readonly string[]).includes(value)
}

/**
 * 采集入口的等级归一化：兼容小写 / 混合写法（'warn'、'Trace'），未知值降级为 INFO。
 * 直接调用 buildLogEntry 的 14 处（ErrorBoundary、性能埋点、插件、main.tsx）
 * 过去会因 isLogLevel 严格大写而静默降级，这里统一收口。
 */
export function normalizeLogLevel(value: unknown): LogLevel {
  if (typeof value !== 'string') return DEFAULT_LOG_LEVEL
  const upper = value.trim().toUpperCase()
  return isLogLevel(upper) ? upper : DEFAULT_LOG_LEVEL
}

/** module 按功能域划分，不按实现文件/函数名（后者会随重构漂移）。 */
export const LOG_MODULES = {
  app: { id: 'app', label: '应用' },
  workspace: { id: 'workspace', label: '工作目录' },
  kb: { id: 'kb', label: '知识库' },
  graph: { id: 'graph', label: '图谱' },
  document: { id: 'document', label: '文档' },
  attachment: { id: 'attachment', label: '附件' },
  store: { id: 'store', label: '存储' },
  plugin: { id: 'plugin', label: '插件' },
  performance: { id: 'performance', label: '性能' },
  ui: { id: 'ui', label: '界面' },
} as const

export type LogModuleId = keyof typeof LOG_MODULES
export const LOG_MODULE_IDS = Object.keys(LOG_MODULES) as LogModuleId[]

export function isLogModuleId(value: unknown): value is LogModuleId {
  return typeof value === 'string' && (LOG_MODULE_IDS as string[]).includes(value)
}

/** 旧 module 名 → 功能域。兼容期由采集层自动归一化。 */
export const LEGACY_MODULE_MAP: Readonly<Record<string, LogModuleId>> = Object.freeze({
  App: 'app', Main: 'app', ErrorBoundary: 'app', Runtime: 'app',
  SetupPage: 'workspace', Workspace: 'workspace',
  HomePage: 'kb', KBSettings: 'kb', useHomeKnowledgeBases: 'kb',
  useHomeCreateKB: 'kb', useHomeImportKB: 'kb', useTrashDialogModel: 'kb',
  graphOperations: 'graph', useGraph: 'graph', GraphPage: 'graph',
  GraphCanvas: 'graph', CanvasMiniMap: 'ui', useNodeActions: 'graph',
  useEdgeActions: 'graph', useNodeMoveToRoom: 'graph', useGraphRoomLoader: 'graph',
  DetailPanel: 'document', DocumentWorkspaceLayout: 'document',
  SaveCoordinator: 'document', Document: 'document',
  Store: 'store', DB: 'store', Storage: 'store',
  Performance: 'performance',
  TabBar: 'ui', Breadcrumb: 'ui', RoomHistory: 'ui', Sidebar: 'ui',
  FilterBar: 'ui', LogList: 'ui', DetailPanelView: 'ui', PluginDiagnosticsPanel: 'ui',
})

export function resolveModule(raw: string | undefined): LogModuleId {
  if (!raw) return 'app'
  if (isLogModuleId(raw)) return raw
  const exact = LEGACY_MODULE_MAP[raw]
  if (exact) return exact
  // `Store.writeTopoDocument` / `Store.*` 这类历史命名按前缀归域。
  if (raw.startsWith('Store.') || raw === 'DB' || raw.startsWith('DB.')) return 'store'
  if (raw.startsWith('plugin:') || raw.startsWith('Plugin')) return 'plugin'
  // 分段 + 驼峰拆词后精确匹配。旧实现用 includes(id)，两字母的 `ui` 会把
  // Guide / buildStatus / quickOpen / liquid 全部误归到 ui，这里改为边界感知。
  const segments = raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[\s.:/\\_-]+/)
    .filter(Boolean)
  for (const segment of segments) {
    const lower = segment.toLowerCase()
    if (isLogModuleId(lower)) return lower
    const mapped = LEGACY_MODULE_MAP[segment] ?? LEGACY_MODULE_MAP[lower]
    if (mapped) return mapped
  }
  return 'app'
}
