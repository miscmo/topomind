import { createStore, useStore, type StoreApi } from 'zustand'
import { temporal, type TemporalState } from 'zundo'
import { createContext, useContext, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import type { KnowledgeEdge, KnowledgeNode } from '../types'
import { createNodeIndexCache } from '../domain/graph/incrementalNodes'
import { DEFAULT_NODE_GROUP_FRAME_STYLE, isGroupHeaderPinned, type NodeGroup } from '../domain/graph/nodeGroups'

/**
 * 全图共享的 id→index 缓存（按 nodes 数组引用，不跨状态持久化）。
 * computeIncrementalNodes 产出的 nextNodes 会登记索引，紧接着的
 * setNodesPreservingSelection 因此不必再扫一遍全图重建 Map。
 */
export const graphNodeIndexCache = createNodeIndexCache<KnowledgeNode>()

/**
 * 只改 nodes[].selected 的事务产出的数组。zundo 每次 set 都会跑 equality，
 * 这里让这类事务 O(1) 短路：运行时字段本就不进历史，没必要做 O(N) 快照比较。
 * WeakSet 只认「本次 selection 生成的数组」，任何其它 setter 都走正常比较。
 */
const selectionOnlyNodeArrays = new WeakSet<KnowledgeNode[]>()

export interface GraphState {
  nodes: KnowledgeNode[]
  edges: KnowledgeEdge[]
  /**
   * 房间级组表（组 id → 名字 + 整格矩形）。
   *
   * 【矩形是落盘真源】成员关系与嵌套层级全部由矩形几何派生，节点上不存任何组字段，
   * 所以删除节点 / 撤销 / 跨房间移动 / 新建节点落在框内都不需要任何同步动作。
   * 【进 undo】矩形本身要能被撤销回退（编组 / 解散 / 拖框 / 改框都是用户动作）。
   */
  groups: Record<string, NodeGroup>
  loading: boolean
  viewport: { x: number; y: number; zoom: number }
  selectedNodeCount: number
  selectedNodeId: string | null
  selectedNodeIds: string[]
  selectedNodes: KnowledgeNode[]
  
  // Derived O(1) maps, automatically kept in sync
  nodesMap: Map<string, KnowledgeNode>
  edgesMap: Map<string, KnowledgeEdge>
  // References used to distinguish normal setter updates from temporal restore.
  // These are excluded from undo history and only guard the derived-state sync.
  derivedNodesRef: KnowledgeNode[]
  derivedEdgesRef: KnowledgeEdge[]
  historyRevision: number

  replaceGraph: (nodes: KnowledgeNode[], edges: KnowledgeEdge[], viewport?: { x: number; y: number; zoom: number }, groups?: Record<string, NodeGroup>) => void
  setNodes: (nodes: KnowledgeNode[]) => void
  /** 组表唯一写入口（与 setNodes 同级，不进 undo 历史）。 */
  setGroups: (groups: Record<string, NodeGroup>) => void
  /**
   * 选中态专用通道：nodes 数组已由 computeIncrementalNodes 增量构造好，
   * 这里只更新被改的 K 个 nodesMap 条目并重算选中派生，跳过 reconcileMap
   * 的两次全图遍历与 zundo 的全量快照比较。
   */
  applySelectionChanges: (nextNodes: KnowledgeNode[], changedNodes: KnowledgeNode[]) => void
  setNodesPreservingSelection: (nodes: KnowledgeNode[], changedIds?: string[]) => void
  setEdges: (edges: KnowledgeEdge[]) => void
  setLoading: (loading: boolean) => void
  setViewport: (viewport: { x: number; y: number; zoom: number }) => void

  updateNode: (nodeId: string, updater: (node: KnowledgeNode) => KnowledgeNode) => void
  removeNodes: (nodeIds: string[]) => void
  removeEdgesByNodeIds: (nodeIds: string[]) => void
}

function buildNodesMap(nodes: KnowledgeNode[]) {
  const nodesMap = new Map<string, KnowledgeNode>()
  nodes.forEach((n) => nodesMap.set(n.id, n))
  return nodesMap
}

function buildEdgesMap(edges: KnowledgeEdge[]) {
  const edgesMap = new Map<string, KnowledgeEdge>()
  edges.forEach((e) => edgesMap.set(e.id, e))
  return edgesMap
}

function reconcileMap<T extends { id: string }>(previousMap: Map<string, T>, entries: T[]) {
  let nextMap: Map<string, T> | null = null
  const seenIds = new Set<string>()

  for (const entry of entries) {
    seenIds.add(entry.id)
    if (previousMap.get(entry.id) !== entry) {
      nextMap ??= new Map(previousMap)
      nextMap.set(entry.id, entry)
    }
  }

  for (const id of previousMap.keys()) {
    if (!seenIds.has(id)) {
      nextMap ??= new Map(previousMap)
      nextMap.delete(id)
    }
  }

  return nextMap ?? previousMap
}

function getSelectionState(nodes: KnowledgeNode[], previousState?: Pick<GraphState, 'selectedNodeIds' | 'selectedNodes'>) {
  let selectedNodeCount = 0
  let selectedNodeId: string | null = null
  const nextSelectedNodeIds: string[] = []
  const nextSelectedNodes: KnowledgeNode[] = []
  for (const node of nodes) {
    if (!node.selected) continue
    selectedNodeCount += 1
    if (selectedNodeId === null) {
      selectedNodeId = node.id
    }
    nextSelectedNodeIds.push(node.id)
    nextSelectedNodes.push(node)
  }

  const canReuseSelectedNodes =
    previousState !== undefined
    && previousState.selectedNodes.length === nextSelectedNodes.length
    && previousState.selectedNodes.every((node, index) => node === nextSelectedNodes[index])
  const canReuseSelectedNodeIds =
    previousState !== undefined
    && previousState.selectedNodeIds.length === nextSelectedNodeIds.length
    && previousState.selectedNodeIds.every((id, index) => id === nextSelectedNodeIds[index])

  return {
    selectedNodeCount,
    selectedNodeId,
    selectedNodeIds: canReuseSelectedNodeIds ? previousState.selectedNodeIds : nextSelectedNodeIds,
    selectedNodes: canReuseSelectedNodes ? previousState.selectedNodes : nextSelectedNodes,
  }
}

function buildDerivedGraphState(
  nodes: KnowledgeNode[],
  edges: KnowledgeEdge[],
  previousState?: Pick<GraphState, 'selectedNodeIds' | 'selectedNodes'>
) {
  return {
    nodesMap: buildNodesMap(nodes),
    edgesMap: buildEdgesMap(edges),
    ...getSelectionState(nodes, previousState),
  }
}

// 快照比较时要排除的"运行时"字段：这些变化不该记进历史、也不该触发脏保存。
// hovered / connectTarget 已从 KnowledgeNodeData 删除（全代码库无写入者），
// 悬停走组件本地 state，连线目标高亮走 graphUiStore，都不经过 data。
const NODE_RUNTIME_DATA_KEYS = new Set(['selected', 'titleEditRequested'])
const EDGE_RUNTIME_DATA_KEYS = new Set(['selected', 'highlighted', 'faded'])

function areBusinessDataEqual(
  dataA: Record<string, unknown> | undefined,
  dataB: Record<string, unknown> | undefined,
  runtimeKeys: Set<string>
) {
  if (dataA === dataB) return true
  const keysA = Object.keys(dataA ?? {}).filter((key) => !runtimeKeys.has(key))
  const keysB = Object.keys(dataB ?? {}).filter((key) => !runtimeKeys.has(key))
  if (keysA.length !== keysB.length) return false
  return keysA.every((key) => Object.is(dataA?.[key], dataB?.[key]))
}

function areNodesEqual(nodeA: KnowledgeNode, nodeB: KnowledgeNode) {
  // 节点一律不可变更新：引用相同 ⇒ 内容必然相同。这条短路让下面的逐字段比较
  // 只在真正被改动的节点上发生（选中/悬停等运行时字段也不参与历史比较）。
  if (nodeA === nodeB) return true
  return (
    nodeA.id === nodeB.id
    && nodeA.type === nodeB.type
    && nodeA.position?.x === nodeB.position?.x
    && nodeA.position?.y === nodeB.position?.y
    && nodeA.width === nodeB.width
    && nodeA.height === nodeB.height
    && areBusinessDataEqual(nodeA.data, nodeB.data, NODE_RUNTIME_DATA_KEYS)
  )
}

function areEdgesEqual(edgeA: KnowledgeEdge, edgeB: KnowledgeEdge) {
  if (edgeA === edgeB) return true
  return (
    edgeA.id === edgeB.id
    && edgeA.type === edgeB.type
    && edgeA.source === edgeB.source
    && edgeA.target === edgeB.target
    && edgeA.sourceHandle === edgeB.sourceHandle
    && edgeA.targetHandle === edgeB.targetHandle
    && areBusinessDataEqual(edgeA.data, edgeB.data, EDGE_RUNTIME_DATA_KEYS)
  )
}

export interface GraphHistorySnapshot {
  nodes: KnowledgeNode[]
  edges: KnowledgeEdge[]
  groups: Record<string, NodeGroup>
  historyRevision: number
}

export type GraphStoreApi = StoreApi<GraphState> & {
  temporal: StoreApi<TemporalState<GraphHistorySnapshot>>
}

function areGroupsEqual(
  a: Record<string, NodeGroup>,
  b: Record<string, NodeGroup>,
): boolean {
  if (a === b) return true
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  return keysA.every((key) => {
    const ga = a[key]
    const gb = b[key]
    return gb !== undefined
      && !!ga.frame && !!gb.frame
      && ga.name === gb.name
      // 边框样式也是可撤销的用户动作：漏比它会让「改样式」被判成无变化，历史里根本没有这一步。
      && (ga.frameStyle ?? DEFAULT_NODE_GROUP_FRAME_STYLE)
        === (gb.frameStyle ?? DEFAULT_NODE_GROUP_FRAME_STYLE)
      && ga.frame.col === gb.frame.col
      && ga.frame.row === gb.frame.row
      && ga.frame.columns === gb.frame.columns
      && ga.frame.rows === gb.frame.rows
      // 父子归属也是落盘真源：拖组编入 / 解除只改这一个字段，漏比会让
      // 「组没位移但归属变了」的改写落盘却完全没有撤销记录。
      && (ga.parentGroupId ?? undefined) === (gb.parentGroupId ?? undefined)
      // header 显隐同样是用户动作：漏比会让「隐藏标题栏」被判成无变化、根本不进历史。
      && isGroupHeaderPinned(ga) === isGroupHeaderPinned(gb)
  })
}

function areGraphHistorySnapshotsEqual(a: GraphHistorySnapshot, b: GraphHistorySnapshot) {
  if (a.historyRevision !== b.historyRevision) return false
  if (a.nodes === b.nodes && a.edges === b.edges && a.groups === b.groups) return true
  // 多选事务：nodes 引用变了但只改了 selected（运行时字段不进历史）。
  // 省掉万级节点下每帧一次 O(N) 引用比对 + K 次业务字段深比较。
  if (selectionOnlyNodeArrays.has(b.nodes) && a.edges === b.edges && a.groups === b.groups
    && a.nodes.length === b.nodes.length) return true
  if (!areGroupsEqual(a.groups, b.groups)) return false
  if (a.nodes.length !== b.nodes.length || a.edges.length !== b.edges.length) return false
  // 每次 store 更新 zundo 都会跑一遍这个比较（见 zundo 的 equality 调用点），
  // 万级节点下"逐个引用比对 + 只对引用不同的做深比较"能把这里的开销压掉一个数量级。
  for (let i = 0; i < a.nodes.length; i += 1) {
    const nodeA = a.nodes[i]
    const nodeB = b.nodes[i]
    if (nodeA !== nodeB && !areNodesEqual(nodeA, nodeB)) return false
  }
  for (let i = 0; i < a.edges.length; i += 1) {
    const edgeA = a.edges[i]
    const edgeB = b.edges[i]
    if (edgeA !== edgeB && !areEdgesEqual(edgeA, edgeB)) return false
  }
  return true
}

export function captureGraphHistorySnapshot(state: GraphState): GraphHistorySnapshot {
  return {
    nodes: state.nodes,
    edges: state.edges,
    groups: state.groups,
    historyRevision: state.historyRevision,
  }
}

export function commitGraphHistorySnapshot(store: GraphStoreApi, pastState: GraphHistorySnapshot) {
  const currentState = captureGraphHistorySnapshot(store.getState())
  if (areGraphHistorySnapshotsEqual(pastState, currentState)) return false

  store.temporal.setState((temporalState) => ({
    pastStates: [...temporalState.pastStates.slice(-19), pastState],
    futureStates: [],
  }))
  return true
}

export function replaceGraphSession(
  store: GraphStoreApi,
  nodes: KnowledgeNode[],
  edges: KnowledgeEdge[],
  viewport?: { x: number; y: number; zoom: number },
  groups?: Record<string, NodeGroup>
) {
  const temporalState = store.temporal.getState()
  temporalState.pause()
  try {
    store.getState().replaceGraph(nodes, edges, viewport, groups)
    temporalState.clear()
  } finally {
    temporalState.resume()
  }
}

export const createGraphStore = (): GraphStoreApi => createStore<GraphState>()(temporal((set) => ({
  nodes: [],
  edges: [],
  groups: {},
  loading: false,
  viewport: { x: 0, y: 0, zoom: 1 },
  selectedNodeCount: 0,
  selectedNodeId: null,
  selectedNodeIds: [],
  selectedNodes: [],
  nodesMap: new Map(),
  edgesMap: new Map(),
  derivedNodesRef: [],
  derivedEdgesRef: [],
  historyRevision: 0,

  replaceGraph: (nodes, edges, viewport, groups) => set((state) => ({
    nodes,
    edges,
    // 换房间必须整体替换组表：组是房间级的，上一个房间的组不能残留到新房间。
    groups: groups ?? {},
    viewport: viewport ?? state.viewport,
    // buildDerivedGraphState 已一次建好 nodesMap / edgesMap / 选中派生；
    // 不要在此重复构建 nodesMap，否则会丢弃前一次 O(N) 结果。
    ...buildDerivedGraphState(nodes, edges, state),
    derivedNodesRef: nodes,
    derivedEdgesRef: edges,
    historyRevision: state.historyRevision + 1,
  })),

  setNodes: (nodes) => set((state) => ({
    nodes,
    nodesMap: reconcileMap(state.nodesMap, nodes),
    ...getSelectionState(nodes, state),
    derivedNodesRef: nodes,
  })),

  applySelectionChanges: (nextNodes, changedNodes) => set((state) => {
    if (nextNodes === state.nodes || changedNodes.length === 0) return state
    selectionOnlyNodeArrays.add(nextNodes)
    // nodesMap 是 store 内部派生（不参与 React 引用订阅）。框选逐帧更新时原地覆盖这 K 项，
    // 有状态数不一致（外部替换数组）才退回复制，避免每帧 new Map(全图) 的 O(N) 复制。
    let nodesMap = state.nodesMap
    if (nodesMap.size === nextNodes.length) {
      for (const node of changedNodes) nodesMap.set(node.id, node)
    } else {
      nodesMap = new Map(nodesMap)
      for (const node of changedNodes) nodesMap.set(node.id, node)
    }
    return {
      nodes: nextNodes,
      nodesMap,
      ...getSelectionState(nextNodes, state),
      derivedNodesRef: nextNodes,
    }
  }),

  setGroups: (groups) => set(() => ({ groups })),

  // Position/dimension updates already carry selection state from the current nodes.
  // Avoid rescanning every node just to derive the same selection arrays on the drag hot path.
  // When `changedIds` is supplied (the per-frame drag/resize path), only those entries are
  // re-indexed into `nodesMap` — O(changed) instead of O(total nodes) — because the array
  // order is preserved by callers.
  setNodesPreservingSelection: (nodes, changedIds) => set((state) => {
    let nodesMap = state.nodesMap
    if (changedIds && changedIds.length > 0) {
      // 复用 computeIncrementalNodes 登记在同一份数组上的索引（slice 保序），
      // 拖拽 / resize 连续帧不再每帧扫一遍全图重建 Map；外部新数组自动重建。
      const nodeIndexById = graphNodeIndexCache.indexFor(nodes)
      // 热路径：拖拽 / resize 每帧只改 K 个节点，nodesMap 是内部派生索引（不在任何
      // 历史快照里），原地更新这 K 个条目即可；只有键集不一致时才复制。
      if (nodesMap.size === nodes.length && changedIds.every((id) => nodesMap.has(id))) {
        for (const id of changedIds) {
          const idx = nodeIndexById.get(id)
          if (idx !== undefined) nodesMap.set(id, nodes[idx])
        }
      } else {
        nodesMap = reconcileMap(state.nodesMap, nodes)
      }
    } else {
      nodesMap = reconcileMap(state.nodesMap, nodes)
    }
    const selectedNodes = state.selectedNodeIds
      .map((id) => nodesMap.get(id))
      .filter((node): node is KnowledgeNode => Boolean(node))
    return {
      nodes,
      nodesMap,
      // Always use the freshly derived list: a removed selected node would have
      // been filtered out here, so reusing the stale previous array would leave
      // a dangling reference to a node that no longer exists.
      selectedNodes,
      derivedNodesRef: nodes,
    }
  }),

  setEdges: (edges) => set((state) => ({
    edges,
    edgesMap: reconcileMap(state.edgesMap, edges),
    derivedEdgesRef: edges,
  })),

  setLoading: (loading) => set({ loading }),
  setViewport: (viewport) => set({ viewport }),

  updateNode: (nodeId, updater) => set((state) => {
    const node = state.nodesMap.get(nodeId)
    if (!node) return state
    const nextNode = updater(node)
    
    // Check if node actually changed to avoid unnecessary history states
    if (node === nextNode) return state
    
    const nextNodes = state.nodes.map(n => n.id === nodeId ? nextNode : n)
    const nextNodesMap = new Map(state.nodesMap)
    nextNodesMap.set(nodeId, nextNode)
    const selectionState = getSelectionState(nextNodes, state)
    return {
      nodes: nextNodes,
      nodesMap: nextNodesMap,
      ...selectionState,
      derivedNodesRef: nextNodes,
    }
  }),

  removeNodes: (nodeIds) => set((state) => {
    const removedSet = new Set(nodeIds)
    const nextNodes = state.nodes.filter(n => !removedSet.has(n.id))
    const selectionState = getSelectionState(nextNodes, state)
    return {
      nodes: nextNodes,
      nodesMap: reconcileMap(state.nodesMap, nextNodes),
      ...selectionState,
      derivedNodesRef: nextNodes,
    }
  }),

  removeEdgesByNodeIds: (nodeIds) => set((state) => {
    const removedSet = new Set(nodeIds)
    const nextEdges = state.edges.filter(e => !removedSet.has(e.source) && !removedSet.has(e.target))
    return {
      edges: nextEdges,
      edgesMap: reconcileMap(state.edgesMap, nextEdges),
      derivedEdgesRef: nextEdges,
    }
  }),
}), {
  partialize: (state) => ({
    nodes: state.nodes,
    edges: state.edges,
    groups: state.groups,
    historyRevision: state.historyRevision,
  }),
  limit: 20, // Keep max 20 history steps to reduce memory usage
  onSave: (_pastState, _currentState) => {
    // Optional: hook for when a state is saved to history
  },
  equality: areGraphHistorySnapshotsEqual
})) as GraphStoreApi

// Temporal undo/redo restores only nodes and edges. Normal setters update the
// derived refs in the same transaction, so this subscription only handles
// temporal restores. Mutate derived fields during the same notification instead
// of calling store.setState again, which would notify every subscriber twice.
export const setupTemporalMapSync = (store: StoreApi<GraphState>) => {
  return store.subscribe((state) => {
    const nodesNeedSync = state.nodes !== state.derivedNodesRef
    const edgesNeedSync = state.edges !== state.derivedEdgesRef
    if (!nodesNeedSync && !edgesNeedSync) return

    if (nodesNeedSync) {
      state.nodesMap = reconcileMap(state.nodesMap, state.nodes)
      Object.assign(state, getSelectionState(state.nodes, state))
      state.derivedNodesRef = state.nodes
    }

    if (edgesNeedSync) {
      state.edgesMap = reconcileMap(state.edgesMap, state.edges)
      state.derivedEdgesRef = state.edges
    }
  })
}

export const GraphStoreContext = createContext<GraphStoreApi | null>(null)

export function GraphStoreProvider({ children }: { children: ReactNode }) {
  const [store] = useState(createGraphStore)

  useEffect(() => setupTemporalMapSync(store), [store])

  return <GraphStoreContext.Provider value={store}>{children}</GraphStoreContext.Provider>
}

export function useGraphStoreApi() {
  const store = useContext(GraphStoreContext)
  if (!store) throw new Error('Missing GraphStoreProvider')
  return store
}

export function useGraphStore<T>(selector: (state: GraphState) => T): T {
  const store = useGraphStoreApi()
  return useStore(store, selector)
}

/**
 * 宿主视图（全局设置页等）不在 GraphStoreProvider 内，但仍要复用依赖画布选中态的组件，
 * 例如从右栏迁入设置页的「节点与连线样式」分区。直接调 useGraphStore 会抛
 * Missing GraphStoreProvider 并被 ErrorBoundary 拦下。
 *
 * 这里用一个模块级惰性空 store 作只读兜底：hook 调用次数恒定（不能条件调用），
 * 不注册 setupTemporalMapSync 订阅、不暴露写接口，因此不会制造「第二个画布状态」。
 * 画布页面拿得到真 Provider 时，行为与 useGraphStore 完全一致。
 */
let detachedGraphStore: GraphStoreApi | null = null

function getDetachedGraphStore(): GraphStoreApi {
  if (!detachedGraphStore) detachedGraphStore = createGraphStore()
  return detachedGraphStore
}

export function useOptionalGraphStore<T>(selector: (state: GraphState) => T): T {
  const store = useContext(GraphStoreContext)
  return useStore(store ?? getDetachedGraphStore(), selector)
}

export function useSelectedNodeId() {
  return useGraphStore((s) => s.selectedNodeId)
}

