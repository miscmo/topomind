/**
 * 会话树 UI 的纯投影层（无 React / 无 IPC / 无副作用）。
 *
 * 主进程已经把 SessionManager.getTree() 的防御性副本压成摘要树；这里只负责
 * 「树 → 可渲染的时间线」的展开逻辑。窗口组件不含任何树算法。
 *
 * 布局核心（2026-12-02 用户定调）：会话 = 一条主线链表 + 若干挂在分叉点上的旁路链表。
 *  - 无分叉：纯列表，零折叠控件、零缩进、零树杈线；
 *  - 分叉点（childCount > 1）：只有主线孩子继续平铺（railDepth 恒 0），其余
 *    N-1 条旁路缩进挂在分叉点下方，默认只露各自的头节点；
 *  - 顶层分叉点默认展开到「只看旁路头」，可整体收起；旁路链内再分叉默认折叠；
 *  - 每条旁路独立分页，头节点算第 1 条，每次「查看更多」+10；
 *  - 搜索命中被折叠的旁路时自动展开并跳过分页上限，直接露出命中项；
 *  - 「当前路径」视图只留 root → leaf 主线链，不产生任何旁路。
 *
 * 语义对齐 pi 官方 /tree 的 FilterMode：过程性条目默认可隐藏，但主线父节点
 * 不会因为自身不匹配而丢掉命中后代，只降级成 dimmed 的路径容器。
 *
 * 「原始 JSONL」的浅解析只用于**筛选 / 标签 / 着色**，绝不重建会话树 —— 树结构
 * 的唯一真源仍然是主进程的 SessionManager.getTree()。
 */
import type { PiSessionTreeNode } from '@/core/pi-backend'

export type SessionTreeViewId = 'tree' | 'path' | 'raw' | 'lane'
export type SessionTreeFilterId = 'all' | 'messages' | 'userOnly' | 'tools' | 'labels'
export type SessionTreeTone = 'user' | 'assistant' | 'tool' | 'state' | 'meta'

export const SESSION_TREE_VIEWS: ReadonlyArray<{ id: SessionTreeViewId; label: string; hint: string }> = [
  { id: 'tree', label: '会话时间线', hint: '主线始终平铺；分叉点可收起旁路，旁路默认只露头节点' },
  { id: 'path', label: '当前路径', hint: '只显示 root → leaf 这条主线，同样受上方过滤与搜索影响' },
  { id: 'raw', label: '原始 JSONL', hint: '磁盘文件逐行原文（只读、可筛选、截断展示）' },
  { id: 'lane', label: '分支图', hint: 'git graph 式 lane 布局：行 = 写盘顺序，列 = 仍活着的分支；点击条目可视觉预览该分支' },
]

export const SESSION_TREE_FILTERS: ReadonlyArray<{ id: SessionTreeFilterId; label: string; hint: string }> = [
  { id: 'all', label: '全部', hint: '包括压缩、模型切换、用量等过程性条目' },
  { id: 'messages', label: '消息', hint: '只看 user / assistant / toolResult 消息' },
  { id: 'userOnly', label: '仅提问', hint: '只看用户发出的消息' },
  { id: 'tools', label: '工具', hint: '工具结果与带工具调用的 assistant 消息' },
  { id: 'labels', label: '标记', hint: '只看带 label 的条目' },
]

/** 过滤所需的最小形状：树节点与「原始 JSONL」浅解析行共用。 */
export interface SessionTreeFilterTarget {
  type: string
  role?: string
  label?: string
  toolCalls?: string[]
}

export interface FlatTreeRow {
  node: PiSessionTreeNode
  /** 搜索命中自身。 */
  matched: boolean
  /** 自身不满足过滤/搜索，仅作为命中后代的路径容器出现（只在主线上使用）。 */
  dimmed: boolean
}

const MESSAGE_TYPES = new Set(['message'])
const TOOL_TYPES = new Set(['toolResult'])

export function toneFor(type: string, role?: string): SessionTreeTone {
  if (type === 'message') {
    if (role === 'user') return 'user'
    if (role === 'toolResult') return 'tool'
    return 'assistant'
  }
  if (type === 'compaction' || type === 'branch_summary' || type === 'context_edit') return 'state'
  return 'meta'
}

export function entryTone(node: PiSessionTreeNode): SessionTreeTone {
  return toneFor(node.type, node.role)
}

export function entryKindLabel(node: Pick<PiSessionTreeNode, 'type' | 'role'>): string {
  switch (node.type) {
    case 'message':
      if (node.role === 'user') return 'USER'
      if (node.role === 'toolResult') return 'TOOL'
      return 'ASSISTANT'
    case 'session': return '会话头'
    case 'compaction': return '压缩'
    case 'branch_summary': return '分支摘要'
    case 'context_edit': return '上下文编辑'
    case 'model_change': return '模型'
    case 'thinking_level_change': return '思考'
    case 'usage': return '用量'
    case 'session_info': return '会话信息'
    case 'label': return '标记'
    case 'custom': return '扩展'
    case 'custom_message': return '扩展消息'
    default: return node.type.toUpperCase()
  }
}

export function matchesFilter(target: SessionTreeFilterTarget, filter: SessionTreeFilterId): boolean {
  switch (filter) {
    case 'all': return true
    case 'messages': return MESSAGE_TYPES.has(target.type)
    case 'userOnly': return target.type === 'message' && target.role === 'user'
    case 'tools':
      return (target.type === 'message' && TOOL_TYPES.has(target.role ?? ''))
        || (Array.isArray(target.toolCalls) && target.toolCalls.length > 0)
    case 'labels': return typeof target.label === 'string' && target.label.length > 0
    default: return true
  }
}

export function nodeSearchText(node: PiSessionTreeNode): string {
  return [
    node.id, node.type, node.role ?? '', node.preview, node.label ?? '',
    node.model ?? '', node.stopReason ?? '', ...(node.toolCalls ?? []),
  ].join(' ')
}

export function matchesQuery(haystack: string, query: string): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  return haystack.toLowerCase().includes(needle)
}

// ===== 时间线布局：主线平铺 + 旁路折叠 =====

/** 旁路头节点算第 1 条；每次「查看更多」多给 10 条。 */
export const SESSION_TREE_INITIAL_VISIBLE = 1
export const SESSION_TREE_PAGE_SIZE = 10

/** 分叉点上的「收起 / 展开旁路」控件。 */
export interface TimelineForkControl {
  /** 分叉点 node.id，同时是 store 里 forkExpanded 的 key。 */
  key: string
  /** 当前有可见内容的旁路条数 = childCount - 1（过滤后可能变少）。 */
  sideCount: number
  expanded: boolean
}

/** 旁路头节点：既是可点选的 entry，又带「展开更多」入口。 */
export interface TimelineHeadControl {
  /** `${forkId}:${headId}`，同时是 store 里 branchPage 的 key。 */
  key: string
  remaining: number
}

export interface TimelineEntryItem {
  kind: 'entry'
  row: FlatTreeRow
  /** 主线恒 0；旁路按其所属分叉层级递增。 */
  railDepth: number
  /** 是否属于旁路区（树杈线 / 缩进只画在旁路上）。 */
  side: boolean
  /** 该行是某条旁路的头节点。 */
  head?: TimelineHeadControl
  /** 该行是分叉点。 */
  fork?: TimelineForkControl
}

export interface TimelineMoreItem {
  kind: 'more'
  key: string
  railDepth: number
  branchKey: string
  remaining: number
  label: string
}

export type TimelineItem = TimelineEntryItem | TimelineMoreItem

export interface TimelineOptions {
  /** 用户显式设置过的分叉点展开状态；缺省按「顶层展开 / 链内折叠」。 */
  forkExpanded?: Record<string, boolean>
  /** `${forkId}:${headId}` → 该旁路已展示的条数，缺省 1。 */
  branchPage?: Record<string, number>
  filter: SessionTreeFilterId
  query: string
  mode?: 'tree' | 'path'
}

/**
 * 把树压成时间线：主线沿 inPath 一路平铺到底，分叉点把 N-1 条旁路挂在自己下方。
 * 主线永不因折叠而断开；折叠控件只属于分叉点，且只收纳旁路。
 */
export function buildTimeline(nodes: PiSessionTreeNode[], options: TimelineOptions): TimelineItem[] {
  const {
    forkExpanded = {}, branchPage = {}, filter, query, mode = 'tree',
  } = options
  const searching = mode === 'tree' && query.trim().length > 0

  const selfVisible = (node: PiSessionTreeNode) => matchesFilter(node, filter)
    && matchesQuery(nodeSearchText(node), query)
  const selfHit = (node: PiSessionTreeNode) => searching
    && matchesQuery(nodeSearchText(node), query)

  /** 过滤/搜索时主线骨架的保留判据：自身可见，或任一后代（含旁路）有命中。 */
  const visibleCache = new Map<string, boolean>()
  const subtreeVisible = (node: PiSessionTreeNode): boolean => {
    const cached = visibleCache.get(node.id)
    if (cached !== undefined) return cached
    const ok = selfVisible(node) || node.children.some((child) => subtreeVisible(child))
    visibleCache.set(node.id, ok)
    return ok
  }

  /** 主线判定：优先 SDK 给的 inPath；异常会话没有 inPath 时退化为第一个孩子。 */
  const mainChildOf = (node: PiSessionTreeNode): PiSessionTreeNode | null => (
    node.children.find((child) => child.inPath) ?? node.children[0] ?? null
  )

  /** 一条旁路链的分页：只按 entry 行数计数；搜索命中则跳过上限全展开。 */
  const paginate = (
    chain: TimelineItem[], key: string, railDepth: number,
  ): TimelineItem[] => {
    const hit = searching && chain.some((item) => item.kind === 'entry' && item.row.matched)
    const total = chain.filter((item) => item.kind === 'entry').length
    const limit = hit ? Number.POSITIVE_INFINITY
      : Math.max(SESSION_TREE_INITIAL_VISIBLE, branchPage[key] ?? SESSION_TREE_INITIAL_VISIBLE)
    const out: TimelineItem[] = []
    let used = 0
    for (const item of chain) {
      if (item.kind === 'entry' && used >= limit) break
      if (item.kind === 'entry') used += 1
      out.push(item)
    }
    const remaining = total - used
    const first = out.find((item): item is TimelineEntryItem => item.kind === 'entry')
    if (first) first.head = { key, remaining }
    if (remaining > 0) {
      out.push({
        kind: 'more',
        key: `more-${key}`,
        railDepth,
        branchKey: key,
        remaining,
        label: `查看更多 ${Math.min(SESSION_TREE_PAGE_SIZE, remaining)} 条 · 还剩 ${remaining} 条`,
      })
    }
    return out
  }

  /**
   * 沿一条旁路的主链收集全部可见节点；链内再分叉时递归挂下一级旁路
   * （默认折叠，搜索时强制展开）。不做分页，交给 paginate 统一处理。
   */
  const collectSideChain = (
    head: PiSessionTreeNode, railDepth: number, seen: Set<string>,
  ): TimelineItem[] => {
    const out: TimelineItem[] = []
    let cursor: PiSessionTreeNode | null = head
    let steps = 0
    while (cursor && !seen.has(cursor.id) && steps < 2000) {
      steps += 1
      const node = cursor
      seen.add(node.id)
      const main = mainChildOf(node)
      const sides = mode === 'tree'
        ? node.children.filter((child) => child !== main)
        : []
      const expanded = sides.length > 0
        ? (searching || (forkExpanded[node.id] ?? false))
        : false

      if (selfVisible(node)) {
        const item: TimelineEntryItem = {
          kind: 'entry',
          row: { node, matched: selfHit(node), dimmed: false },
          railDepth,
          side: true,
        }
        if (sides.length > 0) {
          item.fork = { key: node.id, sideCount: sides.length, expanded }
        }
        out.push(item)
      }

      if (expanded) {
        for (const side of sides) {
          const key = `${node.id}:${side.id}`
          const sub = collectSideChain(side, railDepth + 1, seen)
          if (sub.length > 0) out.push(...paginate(sub, key, railDepth + 1))
        }
      }
      cursor = main
    }
    return out
  }

  /** 主线遍历：railDepth 恒 0，只有分叉点会临时插入一段缩进的旁路区。 */
  const walkMain = (root: PiSessionTreeNode): TimelineItem[] => {
    const out: TimelineItem[] = []
    let cursor: PiSessionTreeNode | null = root
    let steps = 0
    while (cursor && steps < 2000) {
      steps += 1
      const node: PiSessionTreeNode = cursor
      // path 视图只沿 inPath 链，不产生任何旁路。
      const main: PiSessionTreeNode | null = mode === 'path'
        ? (node.children.find((child: PiSessionTreeNode) => child.inPath) ?? null)
        : mainChildOf(node)
      const sides: PiSessionTreeNode[] = mode === 'tree'
        ? node.children.filter((child: PiSessionTreeNode) => child !== main)
        : []

      // 过滤 / 搜索时不匹配且无命中后代的主线节点不渲染，但遍历仍继续向前走，
      // 否则「仅提问」会把整条 assistant 链也留在列表里，过滤等于失效。
      if (subtreeVisible(node)) {
        const entry: TimelineEntryItem = {
          kind: 'entry',
          row: { node, matched: selfHit(node), dimmed: !selfVisible(node) },
          railDepth: 0,
          side: false,
        }
        out.push(entry)

        if (sides.length > 0) {
          const blocks = sides
            .map((side: PiSessionTreeNode) => ({ side, chain: collectSideChain(side, 1, new Set([node.id])) }))
            .filter((block: { chain: TimelineItem[] }) => block.chain.length > 0)
          if (blocks.length > 0) {
            // 顶层默认展开到「只露旁路头」；搜索时强制展开。
            const expanded = searching || (forkExpanded[node.id] ?? true)
            entry.fork = { key: node.id, sideCount: blocks.length, expanded }
            if (expanded) {
              for (const block of blocks) {
                out.push(...paginate(block.chain, `${node.id}:${block.side.id}`, 1))
              }
            }
          }
        }
      }
      cursor = main
    }
    return out
  }

  return nodes.flatMap((root) => walkMain(root))
}

// ===== 原始 JSONL：浅解析 + 筛选 + 着色 =====

export interface RawLineView {
  /** 1-based 磁盘行号。 */
  index: number
  text: string
  type: string
  role?: string
  toolCalls?: string[]
  label?: string
  kindLabel: string
  tone: SessionTreeTone
  /** 行被截断 / schema 外时 JSON.parse 失败，按纯文本展示。 */
  parseOk: boolean
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

/** 只取筛选与标签需要的字段，不重建 parentId 树。 */
export function parseRawLine(line: string, index: number): RawLineView {
  let type = 'raw'
  let role: string | undefined
  let toolCalls: string[] | undefined
  let label: string | undefined
  let parseOk = false
  try {
    const parsed = asRecord(JSON.parse(line))
    if (parsed) {
      parseOk = true
      if (typeof parsed.type === 'string') type = parsed.type
      if (typeof parsed.label === 'string') label = parsed.label
      const message = asRecord(parsed.message)
      if (message && typeof message.role === 'string') role = message.role
      if (message && Array.isArray(message.content)) {
        const names = message.content
          .map(asRecord)
          .filter((item): item is Record<string, unknown> => !!item && item.type === 'toolCall')
          .map((item) => typeof item.name === 'string' ? item.name : 'tool')
        if (names.length) toolCalls = names
      }
    }
  } catch {
    // 截断行 / 非 JSON 行：保持原样，筛选时归入「其他」，不猜类型。
  }
  const kindLabel = type === 'raw' ? '原文' : entryKindLabel({ type, role })
  return { index, text: line, type, role, toolCalls, label, kindLabel, tone: toneFor(type, role), parseOk }
}

export interface RawFilterResult {
  rows: RawLineView[]
  total: number
}

/** 过滤同时作用于树视图与原始 JSONL 视图，避免「按钮点了没反应」。 */
export function filterRawLines(
  lines: string[],
  filter: SessionTreeFilterId,
  query: string,
): RawFilterResult {
  const rows = lines
    .map((line, index) => parseRawLine(line, index + 1))
    .filter((row) => matchesFilter(row, filter) && matchesQuery(row.text, query))
  return { rows, total: lines.length }
}

/** 把一段文本按搜索词切成普通/命中片段，供 React 用 <mark> 安全渲染。 */
export function highlightSegments(text: string, query: string): Array<{ text: string; match: boolean }> {
  const needle = query.trim().toLowerCase()
  if (!needle || !text) return [{ text, match: false }]
  const lower = text.toLowerCase()
  const segments: Array<{ text: string; match: boolean }> = []
  let cursor = 0
  let at = lower.indexOf(needle, cursor)
  while (at !== -1) {
    if (at > cursor) segments.push({ text: text.slice(cursor, at), match: false })
    segments.push({ text: text.slice(at, at + needle.length), match: true })
    cursor = at + needle.length
    at = lower.indexOf(needle, cursor)
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), match: false })
  return segments
}

export type JsonTokenKind = 'key' | 'string' | 'number' | 'literal' | 'plain'
export interface JsonToken { text: string; kind: JsonTokenKind }

const JSON_TOKEN_RE = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?/g

/** 轻量 JSON 着色：只切片，不改写字符，保证 textContent 与磁盘原文逐字一致。 */
export function tokenizeJson(text: string): JsonToken[] {
  const tokens: JsonToken[] = []
  let cursor = 0
  for (const match of text.matchAll(JSON_TOKEN_RE)) {
    const at = match.index ?? 0
    if (at > cursor) tokens.push({ text: text.slice(cursor, at), kind: 'plain' })
    const full = match[0]
    if (match[1] !== undefined) {
      tokens.push({ text: match[1], kind: match[2] ? 'key' : 'string' })
      if (match[2]) tokens.push({ text: match[2], kind: 'plain' })
    } else {
      tokens.push({ text: full, kind: /^-?\d/.test(full) ? 'number' : 'literal' })
    }
    cursor = at + full.length
  }
  if (cursor < text.length) tokens.push({ text: text.slice(cursor), kind: 'plain' })
  return tokens.length ? tokens : [{ text, kind: 'plain' }]
}

export function formatEntryTime(timestamp: string): string {
  if (!timestamp) return '—'
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleTimeString('zh-CN', { hour12: false })
}

export function formatCount(value: number): string {
  return Number.isFinite(value) ? Math.round(value).toLocaleString('zh-CN') : '0'
}

export function formatCost(value: number): string {
  return Number.isFinite(value) ? `¥${value.toFixed(4)}` : '¥0.0000'
}
