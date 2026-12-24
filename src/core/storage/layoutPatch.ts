/**
 * 图布局增量保存的纯函数：对比上次成功落盘的 DB 载荷与本次载荷，算出最小补丁。
 *
 * 放在纯领域无关模块里（零 import / 零 IO），既能被渲染层 storage/db.ts 直接消费，
 * 也能被 esbuild 打包后在 Node 门禁里真跑。
 *
 * 对比采用通用结构化相等（不维护字段白名单）：新增节点/边字段自动参与差异判断，
 * 不会出现「字段加了但没进对比白名单 → 静默丢更新」的漂移。
 * 快照只保留上次落盘载荷的引用：normalizeGraphMeta 每次都会新建嵌套对象，
 * convertGraphToDB 也会新建 children / edges，因此旧快照不会被后续写入改动。
 */

export interface LayoutRoomSnapshot {
  children: Record<string, unknown>
  edges: unknown[]
}

export interface IncrementalLayoutPlan {
  /** 变化/新增的节点子集；没有节点变化时为 undefined */
  children?: Record<string, unknown>
  /** 需要从房间移除（软删）的节点 id */
  removedChildren: string[]
  /** 边有变化且需要整表替换时给出完整边数组；否则 undefined */
  edges?: unknown[]
  /** 边增量：新增或修改的边（已有 id 原地更新，新 id 追加到边表末尾）；未变化/整表替换时 undefined */
  changedEdges?: unknown[]
  /** 边增量：需要删除的边 id 列表 */
  removedEdgeIds: string[]
  /** 本次写盘后的节点总数 */
  childCount: number
  /** 上次写盘的节点总数（主进程基线校验） */
  baseChildCount: number
  /** 上次写盘的边总数（主进程基线校验） */
  baseEdgeCount: number
}

/**
 * 增量保存管线直接产出的差量提示（挂在 DB 载荷对象上，不参与序列化）。
 *
 * 管线在对象引用 diff 时已经知道变化节点/边，无需 storage 层再对整图做一遍
 * 结构化比较；baseVersion 与 storage 记住的 token/version 匹配时可以 O(changes) 写盘。
 * baseVersion === undefined 表示这次是全量载荷，成功后把 token/version 记为基线。
 */
export interface LayoutProjectionHint {
  token: object
  version: number
  /** 期望的已落盘基线版本；缺省 = 本次是完整载荷 */
  baseVersion?: number
  changedChildren?: Record<string, unknown>
  removedChildren?: string[]
  edges?: unknown[]
  changedEdges?: unknown[]
  removedEdgeIds?: string[]
  childCount: number
  baseChildCount?: number
  edgeCount: number
  baseEdgeCount?: number
}

// 用 WeakMap 挂在载荷对象上：IPC 序列化不会看到它，旧载荷离开引用后自动释放。
const layoutProjectionHints = new WeakMap<object, LayoutProjectionHint>()

export function attachLayoutProjectionHint(payload: object, hint: LayoutProjectionHint): void {
  layoutProjectionHints.set(payload, hint)
}

export function getLayoutProjectionHint(payload: object): LayoutProjectionHint | undefined {
  return layoutProjectionHints.get(payload)
}

/**
 * 单次增量补丁最多携带的变更节点数：超过则退回全量写。
 * 既避免 IN (...) 绑定参数超过 SQLite 变量上限，也让大批量改动走更省事的老路径。
 */
export const MAX_INCREMENTAL_DELTA = 500

export interface LayoutPayloadLike {
  children?: Record<string, unknown>
  edges?: unknown[]
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 结构化相等：只处理 JSON 值（标量 / 数组 / 普通对象），NaN 视为不相等（保守）。 */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a == null || b == null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false
    for (let index = 0; index < a.length; index += 1) {
      if (!sameValue(a[index], b[index])) return false
    }
    return true
  }
  if (Array.isArray(b)) return false
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length) return false
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(right, key)) return false
    if (!sameValue(left[key], right[key])) return false
  }
  return true
}

export function createLayoutSnapshot(payload: LayoutPayloadLike): LayoutRoomSnapshot {
  return {
    children: payload.children ?? {},
    edges: Array.isArray(payload.edges) ? payload.edges : [],
  }
}

interface EdgePlan {
  changed: boolean
  /** 整表替换（顺序无法用增量维护时回退） */
  edges?: unknown[]
  changedEdges?: unknown[]
  removedEdgeIds: string[]
}

function edgeIdOf(edge: unknown): string | null {
  if (!isPlainRecord(edge)) return null
  const id = edge.id
  return typeof id === 'string' && id ? id : null
}

/**
 * 边差量计划。主进程的边表读回顺序是 rowid 顺序：
 * - 已存在 id 原地 UPDATE（rowid 不变）；删除 id 后其余行相对顺序不变；
 * - 新 id INSERT 只能追加到末尾。
 * 因此只有「删除旧 id + 修改已有边 + 在尾部追加新边」组合能保证顺序与 next 数组一致；
 * 中间插入、重排、id 非法/重复一律回退整表替换（edges 完整数组）。
 */
function planEdgeChanges(prevEdges: unknown[], nextEdges: unknown[]): EdgePlan {
  // 快路：边完全一致（最常见的只改节点/视口保存），不建 Map、不分配。
  if (prevEdges.length === nextEdges.length) {
    let identical = true
    for (let index = 0; index < nextEdges.length; index += 1) {
      if (prevEdges[index] === nextEdges[index]) continue
      if (!sameValue(prevEdges[index], nextEdges[index])) {
        identical = false
        break
      }
    }
    if (identical) return { changed: false, removedEdgeIds: [] }
  }
  const prevById = new Map<string, unknown>()
  for (const edge of prevEdges) {
    const id = edgeIdOf(edge)
    if (id === null || prevById.has(id)) return { changed: true, edges: nextEdges, removedEdgeIds: [] }
    prevById.set(id, edge)
  }
  const nextIds = new Set<string>()
  const changedEdges: unknown[] = []
  const addedIds: string[] = []
  for (const edge of nextEdges) {
    const id = edgeIdOf(edge)
    if (id === null || nextIds.has(id)) return { changed: true, edges: nextEdges, removedEdgeIds: [] }
    nextIds.add(id)
    const before = prevById.get(id)
    if (before === undefined) {
      addedIds.push(id)
      changedEdges.push(edge)
    } else if (!sameValue(before, edge)) {
      changedEdges.push(edge)
    }
  }
  const removedEdgeIds: string[] = []
  for (const id of prevById.keys()) {
    if (!nextIds.has(id)) removedEdgeIds.push(id)
  }
  // 预期顺序 = 保留的旧 id（原 rowid 顺序）+ 追加的新 id（插入顺序），必须与 next 完全一致。
  const expectedIds: string[] = []
  for (const id of prevById.keys()) {
    if (nextIds.has(id)) expectedIds.push(id)
  }
  for (const id of addedIds) expectedIds.push(id)
  if (expectedIds.length !== nextEdges.length) return { changed: true, edges: nextEdges, removedEdgeIds: [] }
  for (let index = 0; index < nextEdges.length; index += 1) {
    if (edgeIdOf(nextEdges[index]) !== expectedIds[index]) {
      return { changed: true, edges: nextEdges, removedEdgeIds: [] }
    }
  }
  return {
    changed: true,
    changedEdges: changedEdges.length > 0 ? changedEdges : undefined,
    removedEdgeIds,
  }
}

/**
 * 计算增量补丁；无快照（冷启动 / 失效后首次保存）或变更过多时返回 null，
 * 调用方应走全量写并在成功后重建快照。
 */
export function planLayoutPatch(
  previous: LayoutRoomSnapshot | undefined,
  next: LayoutPayloadLike,
  options: { maxDelta?: number } = {},
): IncrementalLayoutPlan | null {
  if (!previous) return null
  const maxDelta = options.maxDelta ?? MAX_INCREMENTAL_DELTA
  const prevChildren = previous.children
  const nextChildren = isPlainRecord(next.children) ? next.children : {}
  const changedChildren: Record<string, unknown> = {}
  let changedCount = 0
  let nextCount = 0
  for (const id of Object.keys(nextChildren)) {
    nextCount += 1
    const before = prevChildren[id]
    if (Object.prototype.hasOwnProperty.call(prevChildren, id)
      && (before === nextChildren[id] || sameValue(before, nextChildren[id]))) continue
    changedChildren[id] = nextChildren[id]
    changedCount += 1
  }
  if (changedCount > maxDelta) return null
  const removedChildren: string[] = []
  for (const id of Object.keys(prevChildren)) {
    if (!Object.prototype.hasOwnProperty.call(nextChildren, id)) removedChildren.push(id)
  }
  if (changedCount + removedChildren.length > maxDelta) return null

  const prevEdges = previous.edges
  const nextEdges = Array.isArray(next.edges) ? next.edges : []
  const edgePlan = planEdgeChanges(prevEdges, nextEdges)
  return {
    children: changedCount > 0 ? changedChildren : undefined,
    removedChildren,
    edges: edgePlan.edges,
    changedEdges: edgePlan.changedEdges,
    removedEdgeIds: edgePlan.removedEdgeIds,
    childCount: nextCount,
    baseChildCount: Object.keys(prevChildren).length,
    baseEdgeCount: prevEdges.length,
  }
}
