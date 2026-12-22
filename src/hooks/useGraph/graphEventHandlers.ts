import { useCallback, useEffect, useRef } from 'react'
import type { Connection, Edge, EdgeChange, FinalConnectionState, Node, NodeChange } from '@xyflow/react'
import { tabStore } from '../../stores/tabs/tabStore'
import { logAction } from '../../core/log-backend'
import { recordUser } from '../../core/observe'
import { LOG_ACTIONS } from '../../shared/observability/logContract'
import { markPerformanceMetricStart, PERFORMANCE_METRICS } from '../../core/performance-log'
import { beginNodeSelectClick, recordNodeSelectSelectCommit } from '../../shared/observability/nodeSelectTrace'
import type { EdgeStylePatch, KnowledgeNodeData } from '../../types'
import { generateId } from './graphBuilder'
import { shouldResetSelectionOnContextMenu } from './contextMenuSelection'
import type { GraphOperations } from './graphOperations'
import { resolveRoomChildRef } from '../../domain/graph/path-utils'
import { useGraphUiStore } from '../../stores/graphUiStore'
import { isCanvasReadOnly } from '../../stores/canvasReadOnlyStore'
import { dismissCellRangeSelection } from '../../stores/cellRangeSelectionStore'
import type { GraphState } from '../../stores/graphStore'
import type { StoreApi } from 'zustand'
import {
  useEdgeRelationEditorStore,
  useEdgeRelationPickerStore,
  type EdgePopupAnchor,
} from '../../stores/edgeRelationPickerStore'
import { SUBORDINATE_EDGE_RELATION_ID } from '../../domain/graph/edgeRelations'
import {
  buildHierarchy,
  describeDowngradeReason,
  toHierarchyEdge,
  validateSubordinateEdge,
  type HierarchyEdgeLike,
} from '../../domain/graph/graphHierarchy'

/**
 * 取连线结束时的屏幕坐标。xyflow 在 document 的**冒泡**阶段收 mouseup/touchend，
 * 所以 window 捕获阶段的监听一定先跑：onConnect 触发时 connectionPointRef
 * 里已经是「松手那一点」，关系菜单才能贴在连线终点而不是屏幕中央。
 */
function pointerPointFromEvent(event: Event): EdgePopupAnchor | null {
  const touch = (event as TouchEvent).changedTouches?.[0]
  if (touch) return { x: touch.clientX, y: touch.clientY }
  const mouse = event as MouseEvent
  if (Number.isFinite(mouse.clientX) && Number.isFinite(mouse.clientY)) {
    return { x: mouse.clientX, y: mouse.clientY }
  }
  return null
}

export interface GraphEventHandlerDeps {
  tabId: string
  ops: GraphOperations
  getActiveGraphSession: () => { kbPath: string; roomPath: string; roomName: string }
  defaultEdgeStyle?: Partial<EdgeStylePatch>
  setSelectedEdgeId: (edgeId: string | null) => void
  storeApi: StoreApi<GraphState>
}

export function useGraphEventHandlers(deps: GraphEventHandlerDeps) {
  const {
    tabId,
    ops,
    getActiveGraphSession,
    defaultEdgeStyle,
    setSelectedEdgeId,
    storeApi,
  } = deps
  const navigationTargetRef = useRef('')
  const navigationResetTimerRef = useRef<number | null>(null)
  const connectionPointRef = useRef<EdgePopupAnchor>({ x: 0, y: 0 })

  useEffect(() => {
    const record = (event: Event) => {
      const point = pointerPointFromEvent(event)
      if (point) connectionPointRef.current = point
    }
    window.addEventListener('mousemove', record, true)
    window.addEventListener('mouseup', record, true)
    window.addEventListener('touchend', record, true)
    return () => {
      window.removeEventListener('mousemove', record, true)
      window.removeEventListener('mouseup', record, true)
      window.removeEventListener('touchend', record, true)
    }
  }, [])

  useEffect(() => {
    return () => {
      if (navigationResetTimerRef.current !== null) {
        window.clearTimeout(navigationResetTimerRef.current)
      }
    }
  }, [])

  const resetConnectTargetHighlight = useCallback(() => {
    const graphUi = useGraphUiStore.getState()
    graphUi.setConnectingSourceId(null)
    graphUi.setConnectingTargetId(null)
  }, [])

  const onNodesChange = useCallback(
    (changes: NodeChange[]) => {
      const positionChanges: Array<{ id: string; position?: { x: number; y: number }; dragging?: boolean }> = []
      const removeIds: string[] = []
      const dimensionChanges: Array<{ id: string; dimensions: { width: number; height: number } | null | undefined; resizing?: boolean; origin?: 'auto-size' | 'manual' }> = []
      const selectionChanges: Array<{ id: string; selected: boolean }> = []

      for (const change of changes) {
        if (change.type === 'position') {
          // React Flow emits { dragging: false } without position when drag ends
          positionChanges.push({ 
            id: change.id, 
            position: change.position, 
            dragging: change.dragging 
          })
        } else if (change.type === 'remove') {
          removeIds.push(change.id)
        } else if (change.type === 'dimensions') {
          dimensionChanges.push({
            id: change.id,
            dimensions: change.dimensions,
            resizing: change.resizing,
            origin: (change as NodeChange & { origin?: 'auto-size' | 'manual' }).origin,
          })
        } else if (change.type === 'select') {
          selectionChanges.push({ id: change.id, selected: change.selected })
        }
      }

      if (positionChanges.length) ops.applyNodePositionChanges(positionChanges)
      if (removeIds.length) {
        ops.applyNodeRemoveChanges(removeIds)
        // Ensure we clear selectedEdgeId if the currently selected edge was removed
        const currentSelectedEdgeId = useGraphUiStore.getState().selectedEdgeId
        if (currentSelectedEdgeId) {
          const edgeStillExists = storeApi.getState().edges.some(e => e.id === currentSelectedEdgeId)
          if (!edgeStillExists) setSelectedEdgeId(null)
        }
      }
      if (dimensionChanges.length) ops.applyNodeDimensionChanges(dimensionChanges)
      if (selectionChanges.length) {
        // 选中态变化统一由 xyflow 的 select change 派发；多选的「范围」语义
        // 在 cellRangeSelection 手势层，这里只做增量写回，不做任何 Shift 判断。
        ops.applyNodeSelectionChanges(selectionChanges)
        // 直接读 store 派生好的计数：框选取消选中时会一路扫到底，
        // 而 selectedNodeCount 是 setNodes 顺带算好的，O(1)。
        const anyNodeSelected = storeApi.getState().selectedNodeCount > 0
        if (anyNodeSelected) {
          const currentSelectedEdgeId = useGraphUiStore.getState().selectedEdgeId
          if (currentSelectedEdgeId) {
            setSelectedEdgeId(null)
            ops.setSelectedEdgeInGraph(null)
          }
        }
      }
    },
    [ops, setSelectedEdgeId, storeApi]
  )

  const onEdgesChange = useCallback(
    (changes: EdgeChange[]) => {
      for (const change of changes) {
        if (change.type === 'remove') {
          ops.deleteEdge(change.id)
          const currentSelectedEdgeId = useGraphUiStore.getState().selectedEdgeId
          if (currentSelectedEdgeId === change.id) {
            setSelectedEdgeId(null)
          }
        } else if (change.type === 'select') {
          if (change.selected) {
            setSelectedEdgeId(change.id)
            ops.setSelectedEdgeInGraph(change.id)
          } else {
            // Only clear if this was the selected edge
            const currentSelectedEdgeId = useGraphUiStore.getState().selectedEdgeId
            if (currentSelectedEdgeId === change.id) {
              setSelectedEdgeId(null)
              ops.setSelectedEdgeInGraph(null)
            } else {
              ops.setSelectedEdgeInGraph(currentSelectedEdgeId)
            }
            // Ensure the edge's internal data reflects the unselected state
          }
        }
      }
    },
    [ops, setSelectedEdgeId]
  )

  const onConnect = useCallback(
    (connection: Connection) => {
      const graphUi = useGraphUiStore.getState()
      const source = connection.source ?? graphUi.connectingSourceId
      const target = connection.target ?? graphUi.connectingTargetId
      if (!source || !target || source === target) return

      ops.deselectNode()
      ops.setSelectedEdgeInGraph(null)

      // 【用户决策】每次新建连线必须强制选择关系类型。先算出「从属」是否可用，
      // 不可用就在浮层里禁用并说明原因；用户不选 / 取消则一条边都不落盘。
      const projected: HierarchyEdgeLike[] = storeApi.getState().edges.map((edge) => toHierarchyEdge({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        relation: edge.data?.relation,
        weight: edge.data?.weight,
      }))
      const nodeIds = projected.flatMap((edge) => [edge.source, edge.target])
      const hierarchy = buildHierarchy(nodeIds, projected).hierarchy
      const subordinateCheck = validateSubordinateEdge(hierarchy, toHierarchyEdge({
        id: '__pending__',
        source,
        target,
        relation: SUBORDINATE_EDGE_RELATION_ID,
        weight: 'minor',
      }))

      // 两个轻量浮层互斥：开始画新线时先收起可能还开着的双击编辑器。
      useEdgeRelationEditorStore.getState().close()
      useEdgeRelationPickerStore.getState().open({
        source,
        target,
        subordinateBlockedReason: subordinateCheck.ok
          ? null
          : describeDowngradeReason(subordinateCheck.reason ?? 'cycle'),
        // 贴在连线终点：松手坐标由 window 捕获阶段记下，onConnectEnd 再纠偏一次。
        anchor: { ...connectionPointRef.current },
        onConfirm: (relation) => {
          // 浮层可能在可编辑时打开、用户随后缩小镜头才点确认；落盘前再挡一次，
          // 否则「只读期间新增连线」会从这条异步路径漏过去。
          if (isCanvasReadOnly(tabId)) return
          const edgeId = generateId('e-')
          ops.addEdge({ ...connection, source, target }, edgeId, defaultEdgeStyle, relation).then((created) => {
            if (!created) return
            ops.setSelectedEdgeInGraph(edgeId)
            setSelectedEdgeId(edgeId)
          })
        },
      })
    },
    [ops, defaultEdgeStyle, setSelectedEdgeId, storeApi, tabId]
  )

  const onNodeClick = useCallback(
    (event: React.MouseEvent, node: Node<KnowledgeNodeData>) => {
      // 节点模板格式刷：激活时点击节点即套用当前模板，可连续点击多个节点；
      // 点空白 / 连线 / 按 Esc 由画布模型层退出。格式刷是「点击即写」捷径，
      // 走的是裸 ops（不过只读闸门），必须在这里单独守卫。
      const painterId = useGraphUiStore.getState().nodeTemplatePainterId
      if (painterId !== null) {
        if (isCanvasReadOnly(tabId)) return
        // 排除 resize 手柄与连线 Handle：拖边框 / 拉线时不能静默改模板并落盘
        const target = event.target
        if (target instanceof Element && target.closest('.react-flow__resize-control, .react-flow__handle')) return
        void ops.applyNodeTemplate([node.id], { templateId: painterId })
        return
      }
      // P7：一次点击只写 1 条 user 记录（链根）。选中态写回由 store 层记内存步骤，
      // 不再在事件层补一条同义的 node.select —— 这里曾是「一次点击 4 条」的主因。
      void recordUser(LOG_ACTIONS.userNodeClick, {
        target: { type: 'node', id: node.id, label: node.data.label },
        result: 'selected',
        view: 'graph',
        inputMode: 'pointer',
      })
      // 【2026-12-11 全模式统一】范围手势合成的 click 已在 window 捕获阶段吞掉，
      // 这里是普通点击：清掉旧范围再单选，不让选区矩形盖在画布上。
      const clickAt = performance.now()
      markPerformanceMetricStart(PERFORMANCE_METRICS.nodeSelect, node.id)
      // node_select 分段归因：登记点击起点，并在 selectNode 同步提交后记录第一段耗时。
      beginNodeSelectClick(node.id, clickAt)
      // 普通点击是「程序化选中」入口：清掉旧范围，不让选区矩形盖在画布上。
      dismissCellRangeSelection(tabId)
      // 单击节点只负责选中；右栏由卡片上的文档图标按钮显式展开，
      // 避免浮层盖住节点导致双击标题重命名被打断。Shift 不再参与单选。
      ops.selectNode(node.id)
      recordNodeSelectSelectCommit(node.id, performance.now() - clickAt)
      setSelectedEdgeId(null)
      ops.setSelectedEdgeInGraph(null)
    },
    [ops, setSelectedEdgeId, tabId]
  )

  const onEdgeClick = useCallback(
    (_: React.MouseEvent, edge: Edge) => {
      // 连线格式刷激活时：点击连线即应用样式（可连续应用多条），不改变选中态，按 Esc 退出
      const edgeFormatPainterStyle = useGraphUiStore.getState().edgeFormatPainterStyle
      if (edgeFormatPainterStyle) {
        // 格式刷是「点击即写入」，走的是 ops 而不是 Context 的 updateEdgeStyle，
        // 只读时必须在这里单独挡住（Context 闸门覆盖不到这条捷径）。
        if (isCanvasReadOnly(tabId)) return
        ops.updateEdgeStyle(edge.id, edgeFormatPainterStyle)
        return
      }
      dismissCellRangeSelection(tabId)
      ops.deselectNode()
      ops.setSelectedEdgeInGraph(edge.id)
      setSelectedEdgeId(edge.id)
    },
    [setSelectedEdgeId, ops, tabId]
  )

  // 程序化选中某条连线（与 onEdgeClick 等价），供右键菜单"连线样式"等入口复用：
  // 取消节点选中、在画布高亮该连线、并把 selectedEdgeId 写入 UI store，
  // 右侧面板的样式设置模型会据此自动切到"连线"Tab 并展开"当前连线样式"。
  const selectEdge = useCallback(
    (edgeId: string) => {
      ops.deselectNode()
      ops.setSelectedEdgeInGraph(edgeId)
      setSelectedEdgeId(edgeId)
    },
    [ops, setSelectedEdgeId]
  )

  const onPaneClick = useCallback(() => {
    dismissCellRangeSelection(tabId)
    ops.deselectNode()
    resetConnectTargetHighlight()
    ops.setSelectedEdgeInGraph(null)
    setSelectedEdgeId(null)
  }, [ops, setSelectedEdgeId, resetConnectTargetHighlight, tabId])

  const navigateToChildRoom = useCallback(async (childPath: string, childName: string) => {
    const graphSession = getActiveGraphSession()
    const dirPath = graphSession.roomPath
    const absoluteChildPath = resolveRoomChildRef(dirPath || graphSession.kbPath, childPath)

    if (!absoluteChildPath || absoluteChildPath === dirPath) {
      return
    }
    if (navigationTargetRef.current === absoluteChildPath) {
      return
    }
    navigationTargetRef.current = absoluteChildPath
    if (navigationResetTimerRef.current !== null) {
      window.clearTimeout(navigationResetTimerRef.current)
    }

    try {
      const snapshot = dirPath ? ops.captureSaveSnapshot(dirPath) : null
      if (snapshot) await ops.saveSnapshot(snapshot)

      tabStore.getState().enterRoomInTab(tabId, {
        path: absoluteChildPath,
        kbPath: graphSession.kbPath || '',
        name: childName,
      })
      logAction('room.navigate', 'useGraph', { roomPath: absoluteChildPath, roomName: childName, fromRoom: dirPath })
    } finally {
      if (navigationResetTimerRef.current !== null) {
        window.clearTimeout(navigationResetTimerRef.current)
      }
      navigationResetTimerRef.current = window.setTimeout(() => {
        if (navigationTargetRef.current === absoluteChildPath) {
          navigationTargetRef.current = ''
        }
        navigationResetTimerRef.current = null
      }, 800)
    }
  }, [getActiveGraphSession, tabId, ops])

  const onNodeContextMenu = useCallback(
    (_: React.MouseEvent, node: Node<KnowledgeNodeData>) => {
      setSelectedEdgeId(null)
      ops.setSelectedEdgeInGraph(null)
      const clickAt = performance.now()
      markPerformanceMetricStart(PERFORMANCE_METRICS.nodeSelect, node.id)
      // 右键落在多选集合内时必须保留整批选中。旧实现无条件 selectNode(node.id)
      // 会把 nodes[].selected 重置成单选，导致框选 / 选中子树 / Shift 点选后
      // 一右键就「多选模式消失」，批量移动只剩一个节点。
      // 右键落在集合外才切到单选（此时菜单语义就是只操作这一个节点）。
      const selectedIds = storeApi.getState().selectedNodeIds
      if (shouldResetSelectionOnContextMenu(selectedIds, node.id)) {
        beginNodeSelectClick(node.id, clickAt)
        ops.selectNode(node.id)
        recordNodeSelectSelectCommit(node.id, performance.now() - clickAt)
      }
    },
    [ops, setSelectedEdgeId, storeApi]
  )

  const onConnectStart = useCallback((_: unknown, params: { nodeId?: string | null }) => {
    const graphUi = useGraphUiStore.getState()
    graphUi.setConnectingSourceId(params.nodeId ?? null)
    graphUi.setConnectingTargetId(null)
  }, [])

  const onConnectEnd = useCallback((event: MouseEvent | TouchEvent, connectionState: FinalConnectionState) => {
    // onConnectEnd 与 onConnect 在同一个 mouseup/touchend 里先后触发：这里把
    // 精确落点回填给已经打开（或马上要由下面的 synthesize 打开）的关系菜单。
    const point = pointerPointFromEvent(event)
    if (point) {
      connectionPointRef.current = point
      useEdgeRelationPickerStore.getState().setAnchor(point)
    }
    const graphUi = useGraphUiStore.getState()
    const source = graphUi.connectingSourceId
    const target = graphUi.connectingTargetId
    // React Flow already invokes onConnect for a valid handle-to-handle connection.
    // Only synthesize a connection when our card-level snap target handled an otherwise invalid drop.
    if (!connectionState.isValid && source && target && source !== target) {
      onConnect({ source, target, sourceHandle: null, targetHandle: null })
    }
    resetConnectTargetHighlight()
  }, [onConnect, resetConnectTargetHighlight])

  return {
    onNodesChange,
    onEdgesChange,
    onConnect,
    onConnectStart,
    onConnectEnd,
    onNodeClick,
    onEdgeClick,
    selectEdge,
    onPaneClick,
    navigateToChildRoom,
    onNodeContextMenu,
  }
}
