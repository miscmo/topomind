/**
 * 图保存增量投影：store 每次变更只替换少数 node/edge 对象，但全量保存链路原本每次
 * 都要遍历全部节点/边（build → normalize → convertDB → planPatch）。这里按输入引用
 * 做持久投影，只重新计算新增/变更条目，未变化节点/边跨保存复用同一层对象引用。
 *
 * 内存形态：归一化节点表与 DB children 用不可变 Map 快照保存（每次变更只 clone 一份
 * Map，4k 节点约 0.3ms），GraphMeta.nodes / payload.children 仅在真的被外部读取时
 * 才物化普通对象（保存主路径靠差量 hint 完全不会读取）。边缘顺序兼容性由纯函数
 * 对标 layoutPatch.planEdgeChanges 的规则计算。
 *
 * 正确性边界：
 *  - 小差异（≤ SINGLE_ITEM_CHANGES 条目）走增量；
 *  - 首次保存 / 格子尺寸变化 / 重复 id / 大批量替换（载入新房间、撤销、粘贴大批节点）
 *    退回既有完整链路重建并重新播种，保证与旧路径逐字段一致；
 *  - 返回的 GraphMeta 已按 normalizeGraphMeta 同口径归一化并标记，且附带预先转换好的
 *    DB 载荷与差量 hint；storage service / db 转换据此 O(1) 复用，不再二次遍历整图。
 */
import type { KnowledgeEdge, KnowledgeNode } from '../../types'
import type { GraphMeta, GraphPoint, KBEdge, KBNode } from '../../domain/graph/model'
import type { NodeGroup } from '../../domain/graph/nodeGroups'
import { normalizeCanvasGridSize, type CanvasGridSize } from '../../domain/graph/canvasGrid.ts'
import { basenameRef, normalizeRef } from '../../domain/graph/path-utils'
import {
  markGraphMetaNormalized,
  normalizeGraphMeta,
  setGraphMetaCounts,
} from '../../domain/graph/normalizeGraphMeta'
import {
  attachPrecomputedDbPayload,
  convertGraphToDB,
} from '../../core/storage/db'
import {
  attachLayoutProjectionHint,
  type LayoutProjectionHint,
} from '../../core/storage/layoutPatch'
import { buildMetaFromNodesEdges } from './graphBuilder'

export interface GraphSaveProjectionInput {
  nodes: KnowledgeNode[]
  edges: KnowledgeEdge[]
  viewport: { zoom: number; pan: GraphPoint }
  grid?: CanvasGridSize
  groups?: Record<string, NodeGroup>
}

export interface GraphSaveProjection {
  /** 返回当前快照的归一化 GraphMeta（带预转换 DB 载荷与差量 hint）。 */
  update(input: GraphSaveProjectionInput): GraphMeta
}

type ConvertedPayload = ReturnType<typeof convertGraphToDB>
type DBChildPayload = NonNullable<ConvertedPayload['children']>[string]
type DBEdgePayload = NonNullable<ConvertedPayload['edges']>[number]

interface NodeProjectionState {
  input: KnowledgeNode
  metaKey: string
  dbKey: string
  normalized: KBNode
  dbChild: DBChildPayload
}
interface EdgeProjectionState {
  input: KnowledgeEdge
  normalized: KBEdge | null
  dbEdge: DBEdgePayload | null
}
interface ProjectionState {
  gridKey: string
  token: object
  version: number
  nodes: Map<string, NodeProjectionState>
  edges: Map<string, EdgeProjectionState>
  edgesInput: KnowledgeEdge[]
  edgeKeys: string[]
  normalizedNodes: Map<string, KBNode>
  normalizedEdges: KBEdge[]
  dbChildren: Map<string, DBChildPayload>
  dbEdges: DBEdgePayload[]
}

const SINGLE_ITEM_CHANGES = 512
const EMPTY_NODES: GraphMeta['nodes'] = {}
const EMPTY_EDGES: KBEdge[] = []
const SINGLE_VIEWPORT = { zoom: 1, pan: { x: 0, y: 0 } }

function gridKeyOf(grid: CanvasGridSize | undefined): string {
  const normalized = normalizeCanvasGridSize(grid)
  return `${normalized.width}x${normalized.height}`
}

function edgeKeyOf(edge: KnowledgeEdge): string {
  return typeof edge.id === 'string' ? edge.id.trim() : ''
}

function mapToRecord<T>(map: Map<string, T>): Record<string, T> {
  const record: Record<string, T> = {}
  for (const [key, value] of map) record[key] = value
  return record
}

function projectNode(node: KnowledgeNode, grid: CanvasGridSize | undefined): NodeProjectionState | null {
  const meta = normalizeGraphMeta(buildMetaFromNodesEdges([node], [], SINGLE_VIEWPORT, grid))
  const metaKeys = Object.keys(meta.nodes)
  if (metaKeys.length !== 1) return null
  const metaKey = metaKeys[0]
  const normalized = meta.nodes[metaKey]
  const converted = convertGraphToDB(meta, '')
  const dbKeys = Object.keys(converted.children ?? {})
  if (dbKeys.length !== 1) return null
  const dbKey = dbKeys[0]
  const dbChild = converted.children?.[dbKey]
  if (!dbChild) return null
  return { input: node, metaKey, dbKey, normalized, dbChild }
}

function projectEdge(edge: KnowledgeEdge, grid: CanvasGridSize | undefined): EdgeProjectionState {
  const meta = normalizeGraphMeta(buildMetaFromNodesEdges([], [edge], SINGLE_VIEWPORT, grid))
  if (meta.edges.length === 0) return { input: edge, normalized: null, dbEdge: null }
  const normalized = meta.edges[0]
  const converted = convertGraphToDB(meta, '')
  const dbEdge = converted.edges?.[0] ?? null
  return { input: edge, normalized, dbEdge }
}

function seedProjectionState(
  input: GraphSaveProjectionInput,
  gridKey: string,
  token: object,
  version: number,
  normalized: GraphMeta,
  converted: ConvertedPayload,
): ProjectionState {
  const nodes = new Map<string, NodeProjectionState>()
  const dbChildrenPlain = converted.children ?? {}
  for (const node of input.nodes) {
    const metaKey = typeof node.id === 'string' ? node.id.trim() : ''
    if (!metaKey) continue
    const normalizedNode = normalized.nodes[metaKey]
    if (!normalizedNode) continue
    const ref = normalizeRef(normalizedNode.card?.ref || normalizedNode.id)
    const dbKey = ref || basenameRef(normalizedNode.id) || normalizedNode.id
    const dbChild = dbChildrenPlain[dbKey]
    if (!dbChild) continue
    nodes.set(node.id, { input: node, metaKey, dbKey, normalized: normalizedNode, dbChild })
  }

  const normalizedEdgeById = new Map<string, KBEdge>()
  for (const edge of normalized.edges) normalizedEdgeById.set(edge.id, edge)
  const dbEdgeById = new Map<string, DBEdgePayload>()
  for (const edge of converted.edges ?? []) dbEdgeById.set(edge.id, edge)
  const edges = new Map<string, EdgeProjectionState>()
  const edgeKeySet = new Set<string>()
  const edgeKeys: string[] = []
  for (const edge of input.edges) {
    const key = edgeKeyOf(edge)
    if (!edgeKeySet.has(key)) {
      edgeKeySet.add(key)
      edgeKeys.push(key)
    }
    const normalizedEdge = normalizedEdgeById.get(key) ?? null
    edges.set(key, {
      input: edge,
      normalized: normalizedEdge,
      dbEdge: normalizedEdge ? (dbEdgeById.get(normalizedEdge.id) ?? null) : null,
    })
  }

  const normalizedNodesMap = new Map<string, KBNode>()
  for (const [key, value] of Object.entries(normalized.nodes)) normalizedNodesMap.set(key, value)
  const dbChildrenMap = new Map<string, DBChildPayload>()
  for (const [key, value] of Object.entries(dbChildrenPlain)) dbChildrenMap.set(key, value)

  return {
    gridKey,
    token,
    version,
    nodes,
    edges,
    edgesInput: input.edges,
    edgeKeys,
    normalizedNodes: normalizedNodesMap,
    normalizedEdges: normalized.edges,
    dbChildren: dbChildrenMap,
    dbEdges: converted.edges ?? [],
  }
}

function materializeEdges(
  inputEdges: KnowledgeEdge[],
  edges: Map<string, EdgeProjectionState>,
): { normalizedEdges: KBEdge[]; dbEdges: DBEdgePayload[] } {
  const normalizedEdges: KBEdge[] = []
  const dbEdges: DBEdgePayload[] = []
  const seen = new Set<string>()
  for (const edge of inputEdges) {
    const key = edgeKeyOf(edge)
    if (seen.has(key)) continue
    const state = edges.get(key)
    if (!state || !state.normalized) continue
    seen.add(key)
    normalizedEdges.push(state.normalized)
    if (state.dbEdge) dbEdges.push(state.dbEdge)
  }
  return { normalizedEdges, dbEdges }
}

interface EdgeDelta {
  edges?: DBEdgePayload[]
  changedEdges?: DBEdgePayload[]
  removedEdgeIds: string[]
}

/**
 * 快速边差量：与 layoutPatch.planEdgeChanges 同一顺序契约（已存在 id 原地更新、
 * 删除保留相对顺序、新 id 只能尾部追加），但不做逐字段深比较——调用方已按输入
 * 引用知道哪些边被改过。
 */
function computeEdgeDelta(
  previousDbEdges: DBEdgePayload[],
  nextDbEdges: DBEdgePayload[],
  changedDbEdges: DBEdgePayload[],
): EdgeDelta {
  const prevById = new Map<string, DBEdgePayload>()
  for (const edge of previousDbEdges) prevById.set(edge.id, edge)
  const nextById = new Map<string, DBEdgePayload>()
  for (const edge of nextDbEdges) nextById.set(edge.id, edge)

  const addedIds: string[] = []
  for (const edge of nextDbEdges) {
    if (!prevById.has(edge.id)) addedIds.push(edge.id)
  }
  const addedSet = new Set(addedIds)
  const expectedIds: string[] = []
  for (const edge of previousDbEdges) {
    if (nextById.has(edge.id)) expectedIds.push(edge.id)
  }
  for (const id of addedIds) expectedIds.push(id)
  let orderCompatible = expectedIds.length === nextDbEdges.length
  if (orderCompatible) {
    for (let index = 0; index < nextDbEdges.length; index += 1) {
      if (nextDbEdges[index].id !== expectedIds[index]) {
        orderCompatible = false
        break
      }
    }
  }
  if (!orderCompatible) return { edges: nextDbEdges, removedEdgeIds: [] }

  const changedIds = new Set<string>()
  for (const edge of changedDbEdges) changedIds.add(edge.id)
  const changedEdges: DBEdgePayload[] = []
  for (const edge of nextDbEdges) {
    if (addedSet.has(edge.id) || changedIds.has(edge.id)) changedEdges.push(edge)
  }
  const removedEdgeIds: string[] = []
  for (const edge of previousDbEdges) {
    if (!nextById.has(edge.id)) removedEdgeIds.push(edge.id)
  }
  return {
    changedEdges: changedEdges.length > 0 ? changedEdges : undefined,
    removedEdgeIds,
  }
}

function createLazyMeta(
  normalizedNodes: Map<string, KBNode>,
  normalizedEdges: KBEdge[],
  shell: GraphMeta,
): GraphMeta {
  let materializedNodes: GraphMeta['nodes'] | null = null
  const meta = {
    get nodes() {
      if (!materializedNodes) materializedNodes = mapToRecord(normalizedNodes)
      return materializedNodes
    },
    edges: normalizedEdges,
    viewport: shell.viewport,
    grid: shell.grid,
    groups: shell.groups,
  } as GraphMeta
  return meta
}

function createLazyPayload(
  dbChildren: Map<string, DBChildPayload>,
  dbEdges: DBEdgePayload[],
  zoom: number,
  pan: GraphPoint,
  shell: GraphMeta,
): ConvertedPayload {
  let materializedChildren: ConvertedPayload['children']
  return {
    get children() {
      if (!materializedChildren) materializedChildren = mapToRecord(dbChildren)
      return materializedChildren
    },
    edges: dbEdges,
    zoom,
    pan,
    grid: shell.grid,
    groups: shell.groups,
  } as ConvertedPayload
}

export function createGraphSaveProjection(): GraphSaveProjection {
  const token = {}
  let versionCounter = 0
  let state: ProjectionState | null = null

  const rebuildFull = (input: GraphSaveProjectionInput, gridKey: string): GraphMeta => {
    const raw = buildMetaFromNodesEdges(
      input.nodes,
      input.edges,
      input.viewport,
      input.grid,
      input.groups,
    )
    const normalized = normalizeGraphMeta(raw)
    const converted = convertGraphToDB(normalized, '')
    const version = ++versionCounter
    const seeded = seedProjectionState(input, gridKey, token, version, normalized, converted)
    state = seeded
    markGraphMetaNormalized(normalized)
    setGraphMetaCounts(normalized, { nodeCount: seeded.normalizedNodes.size, edgeCount: seeded.normalizedEdges.length })
    attachPrecomputedDbPayload(normalized, converted)
    attachLayoutProjectionHint(converted, {
      token,
      version,
      childCount: seeded.dbChildren.size,
      edgeCount: seeded.dbEdges.length,
    })
    return normalized
  }

  const update = (input: GraphSaveProjectionInput): GraphMeta => {
    const gridKey = gridKeyOf(input.grid)
    if (!state || state.gridKey !== gridKey) return rebuildFull(input, gridKey)

    const previous = state
    const previousNodes = previous.nodes
    const previousEdges = previous.edges

    // ── 1) 先做纯引用差异统计；超阈值 / 重复 id 立即回退完整链路 ──
    const nextNodeIds = new Set<string>()
    const nodeUpdates: Array<{ id: string; node: KnowledgeNode; prev: NodeProjectionState | null }> = []
    let addedNodeCount = 0
    let deltaCount = 0
    for (const node of input.nodes) {
      if (typeof node.id !== 'string' || nextNodeIds.has(node.id)) return rebuildFull(input, gridKey)
      nextNodeIds.add(node.id)
      const prev = previousNodes.get(node.id)
      if (prev && prev.input === node) continue
      if (!prev) addedNodeCount += 1
      nodeUpdates.push({ id: node.id, node, prev: prev ?? null })
      deltaCount += 1
      if (deltaCount > SINGLE_ITEM_CHANGES) return rebuildFull(input, gridKey)
    }
    const removedNodeIds: string[] = []
    if (addedNodeCount > 0 || nextNodeIds.size !== previousNodes.size) {
      for (const id of previousNodes.keys()) {
        if (!nextNodeIds.has(id)) removedNodeIds.push(id)
      }
      deltaCount += removedNodeIds.length
      if (deltaCount > SINGLE_ITEM_CHANGES) return rebuildFull(input, gridKey)
    }

    const edgesSameInput = input.edges === previous.edgesInput
    const edgeUpdates: Array<{ key: string; edge: KnowledgeEdge; prev: EdgeProjectionState | null }> = []
    const nextEdgeKeys: string[] = []
    const nextEdgeKeySet = new Set<string>()
    const removedEdgeKeys: string[] = []
    if (!edgesSameInput) {
      let addedEdgeCount = 0
      for (const edge of input.edges) {
        const key = edgeKeyOf(edge)
        if (nextEdgeKeySet.has(key)) return rebuildFull(input, gridKey)
        nextEdgeKeySet.add(key)
        nextEdgeKeys.push(key)
        const prev = previousEdges.get(key)
        if (prev && prev.input === edge) continue
        if (!prev) addedEdgeCount += 1
        edgeUpdates.push({ key, edge, prev: prev ?? null })
        deltaCount += 1
        if (deltaCount > SINGLE_ITEM_CHANGES) return rebuildFull(input, gridKey)
      }
      if (addedEdgeCount > 0 || nextEdgeKeySet.size !== previousEdges.size) {
        for (const key of previousEdges.keys()) {
          if (!nextEdgeKeySet.has(key)) removedEdgeKeys.push(key)
        }
        deltaCount += removedEdgeKeys.length
        if (deltaCount > SINGLE_ITEM_CHANGES) return rebuildFull(input, gridKey)
      }
    }

    // ── 2) 计算变更条目的新投影（失败回退完整链路，避免半更新状态）──
    const computedNodeUpdates: Array<{ id: string; prev: NodeProjectionState | null; next: NodeProjectionState }> = []
    for (const updateItem of nodeUpdates) {
      const next = projectNode(updateItem.node, input.grid)
      if (!next) return rebuildFull(input, gridKey)
      computedNodeUpdates.push({ id: updateItem.id, prev: updateItem.prev, next })
    }

    const computedEdgeUpdates: Array<{ key: string; prev: EdgeProjectionState | null; next: EdgeProjectionState }> = []
    for (const updateItem of edgeUpdates) {
      computedEdgeUpdates.push({ key: updateItem.key, prev: updateItem.prev, next: projectEdge(updateItem.edge, input.grid) })
    }

    // ── 3) 应用变更（只在全部分支确认成功后执行）──
    const baseChildCount = previous.dbChildren.size
    const baseEdgeCount = previous.dbEdges.length
    const hasNodeChanges = computedNodeUpdates.length > 0 || removedNodeIds.length > 0
    const changedChildren: Record<string, DBChildPayload> = {}
    const removedChildren: string[] = []
    const changedDbEdges: DBEdgePayload[] = []

    let normalizedNodes = previous.normalizedNodes
    let dbChildren = previous.dbChildren
    if (hasNodeChanges) {
      normalizedNodes = new Map(previous.normalizedNodes)
      dbChildren = new Map(previous.dbChildren)
      for (const item of computedNodeUpdates) {
        if (item.prev) {
          if (item.prev.metaKey !== item.next.metaKey) normalizedNodes.delete(item.prev.metaKey)
          if (item.prev.dbKey !== item.next.dbKey) {
            dbChildren.delete(item.prev.dbKey)
            removedChildren.push(item.prev.dbKey)
          }
        }
        normalizedNodes.set(item.next.metaKey, item.next.normalized)
        dbChildren.set(item.next.dbKey, item.next.dbChild)
        changedChildren[item.next.dbKey] = item.next.dbChild
        previousNodes.set(item.id, item.next)
      }
      for (const id of removedNodeIds) {
        const prev = previousNodes.get(id)
        if (!prev) continue
        normalizedNodes.delete(prev.metaKey)
        dbChildren.delete(prev.dbKey)
        removedChildren.push(prev.dbKey)
        previousNodes.delete(id)
      }
    }
    const removedChildKeys = removedChildren.length > 0
      ? Array.from(new Set(removedChildren)).filter((key) => !Object.prototype.hasOwnProperty.call(changedChildren, key))
      : []
    const changedChildrenPayload = Object.keys(changedChildren).length > 0 ? changedChildren : undefined

    let normalizedEdges = previous.normalizedEdges
    let dbEdges = previous.dbEdges
    let edgeKeys = previous.edgeKeys
    let edgeDelta: EdgeDelta | null = null
    if (!edgesSameInput) {
      for (const item of computedEdgeUpdates) previousEdges.set(item.key, item.next)
      for (const key of removedEdgeKeys) previousEdges.delete(key)
      for (const item of computedEdgeUpdates) {
        if (item.next.dbEdge) changedDbEdges.push(item.next.dbEdge)
      }

      let sameOrderAndInput = nextEdgeKeys.length === previous.edgeKeys.length
      if (sameOrderAndInput) {
        for (let index = 0; index < nextEdgeKeys.length; index += 1) {
          if (nextEdgeKeys[index] !== previous.edgeKeys[index]) {
            sameOrderAndInput = false
            break
          }
        }
      }
      const hasEdgeStateChange = computedEdgeUpdates.length > 0 || removedEdgeKeys.length > 0
      if (!hasEdgeStateChange && sameOrderAndInput) {
        normalizedEdges = previous.normalizedEdges
        dbEdges = previous.dbEdges
      } else {
        const materialized = materializeEdges(input.edges, previousEdges)
        normalizedEdges = materialized.normalizedEdges
        dbEdges = materialized.dbEdges
        edgeDelta = computeEdgeDelta(previous.dbEdges, dbEdges, changedDbEdges)
      }
      edgeKeys = nextEdgeKeys
      previous.edgesInput = input.edges
    }

    const contentChanged = hasNodeChanges || dbEdges !== previous.dbEdges || normalizedEdges !== previous.normalizedEdges
    const baseVersion = previous.version
    const nextVersion = contentChanged ? ++versionCounter : previous.version
    previous.version = nextVersion
    previous.normalizedNodes = normalizedNodes
    previous.dbChildren = dbChildren
    previous.normalizedEdges = normalizedEdges
    previous.dbEdges = dbEdges
    previous.edgeKeys = edgeKeys

    const shell = normalizeGraphMeta({
      nodes: EMPTY_NODES,
      edges: EMPTY_EDGES,
      viewport: input.viewport,
      grid: input.grid,
      groups: input.groups,
    })
    const meta = createLazyMeta(normalizedNodes, normalizedEdges, shell)
    markGraphMetaNormalized(meta)
    setGraphMetaCounts(meta, { nodeCount: normalizedNodes.size, edgeCount: normalizedEdges.length })
    const payload = createLazyPayload(
      dbChildren,
      dbEdges,
      shell.viewport.zoom,
      shell.viewport.pan,
      shell,
    )
    const hint: LayoutProjectionHint = {
      token,
      version: nextVersion,
      baseVersion,
      ...(changedChildrenPayload ? { changedChildren: changedChildrenPayload } : {}),
      ...(removedChildKeys.length > 0 ? { removedChildren: removedChildKeys } : {}),
      ...(edgeDelta?.edges ? { edges: edgeDelta.edges } : {}),
      ...(edgeDelta?.changedEdges ? { changedEdges: edgeDelta.changedEdges } : {}),
      ...(edgeDelta?.removedEdgeIds.length ? { removedEdgeIds: edgeDelta.removedEdgeIds } : {}),
      childCount: dbChildren.size,
      baseChildCount,
      edgeCount: dbEdges.length,
      baseEdgeCount,
    }
    attachPrecomputedDbPayload(meta, payload)
    attachLayoutProjectionHint(payload, hint)
    return meta
  }

  return { update }
}
