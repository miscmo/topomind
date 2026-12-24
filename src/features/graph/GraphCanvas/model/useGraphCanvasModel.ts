import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useReactFlow, useStoreApi, type Node, type NodeChange } from '@xyflow/react'
import { getRoomGrid, useGraphUiStore } from '../../../../stores/graphUiStore'
import { isCanvasReadOnly } from '../../../../stores/canvasReadOnlyStore'
import { useGraphStore, useGraphStoreApi } from '../../../../stores/graphStore'
import { CANVAS_OPERATIONS } from '../../../../shared/observability/performanceContract'
import { PERFORMANCE_METRICS } from '../../../../core/performance-log'
import { startCanvasSpan } from '../../../../hooks/useGraph/canvasPerformanceContext'
import { useTabStore } from '../../../../stores/tabs/tabStore'
import { useGraphContext } from '../../../../contexts/GraphContext'
import { useShortcut } from '../../../../hooks/useShortcut'
import { logAction } from '../../../../core/log-backend'
import { buildRectSpatialIndex, distanceToRect, getNodeRect, queryRectSpatialIndex } from '../utils/math'
import { CARD_CONNECT_SNAP_DISTANCE, KEYBOARD_NEW_NODE_HORIZONTAL_GAP, KEYBOARD_NEW_NODE_VERTICAL_GAP } from '../constants'
import {
  normalizeZoomMode,
  rebaseViewportForMode,
} from '../../../../domain/graph/zoomModes'
import { planPersistedViewport } from '../../../../domain/graph/canvasViewportPersistence'
import { applyCanvasGridSnap } from '../../../../domain/graph/canvasGrid'
import { dismissCellRangeSelection } from '../../../../stores/cellRangeSelectionStore'
import { rememberViewportJump } from './viewportReturnStore'
import { resetCanvasZoom } from './canvasZoomRuntime'
import { applyFixedViewport, applyCanvasRawZoom } from './canvasPanRuntime'
import {
  beginCanvasDragSession,
  endCanvasDragSession,
  getCanvasDragSessionSnapshot,
} from './canvasDragSession'
import { useCanvasViewportGesture } from './useGraphCanvasModel.parts/useCanvasViewportGesture'
import { useCanvasContextMenus } from './useGraphCanvasModel.parts/useCanvasContextMenus'

export interface UseGraphCanvasModelProps {
  tabId: string
  onNodeContextMenu?: (nodeId: string, event: React.MouseEvent) => void
  onEdgeContextMenu?: (edgeId: string, event: React.MouseEvent) => void
  onPaneContextMenu?: (x: number, y: number) => void
  /** 选区包围盒上的右键：xyflow 会用 .react-flow__nodesselection-rect 覆盖选中区域，
   *  此时 node / pane 的右键回调都不会触发，必须单独接 onSelectionContextMenu。
   *  nodeIds 是 xyflow 内部认为的选中集合，用于单选时回落到完整节点菜单。 */
  onSelectionContextMenu?: (x: number, y: number, nodeIds: string[]) => void
  onCloseContextMenu?: () => void
  /** 组右键「移动到房间…」：整组（含后代子组与成员）跨房间移动，由 GraphPage 打开对话框。 */
  onGroupMoveToRoom?: (groupId: string) => void
}

export function useGraphCanvasModel({
  tabId,
  onNodeContextMenu,
  onEdgeContextMenu,
  onPaneContextMenu,
  onSelectionContextMenu,
  onCloseContextMenu,
}: UseGraphCanvasModelProps) {
  const showGrid = useGraphUiStore((s) => s.showGrid)
  const connectingSourceId = useGraphUiStore((s) => s.connectingSourceId)
  const connectingTargetId = useGraphUiStore((s) => s.connectingTargetId)
  const setConnectingTargetId = useGraphUiStore((s) => s.setConnectingTargetId)
  const nodes = useGraphStore((s) => s.nodes)
  const edges = useGraphStore((s) => s.edges)
  const storedViewport = useGraphStore((s) => s.viewport)
  const setStoredViewport = useGraphStore((s) => s.setViewport)
  const graphStoreApi = useGraphStoreApi()
  const activeTabId = useTabStore((s) => s.activeTabId)
  const selectedNodeId = useGraphStore((s) => s.selectedNodeId)
  // pin 偏好按房间隔离，避免同名节点 id 跨房间串味。
  // 必须用官方 getGraphSession（会话不一定挂在 tabs 数组元素上），否则 roomPath 恒为空 → pin 写不进去。
  const roomPath = useTabStore((s) => s.getGraphSession(tabId)?.roomPath ?? '')
  // 缩放模式按房间记忆（_config.json 的 roomZoomModes），房间键与 roomProfiles 严格同源。
  // 放在模型层算，画布与 LOD / 重定基共用同一份值，不会出现两个房间键口径。
  const roomKey = roomPath || tabId
  const zoomMode = useGraphUiStore((s) => normalizeZoomMode(s.roomZoomModes[roomKey]))
  // 落盘值不改写：只钳到 30%~200%，绝不重定基（用户手动停在 65% 不该被拉回 100%）。
  const renderViewport = useMemo(
    () => rebaseViewportForMode('normal', storedViewport),
    [storedViewport],
  )
  const [isSearchOpen, setIsSearchOpen] = useState(false)
  const [isCanvasPointerActive, setIsCanvasPointerActive] = useState(false)
  const pendingConnectionPointRef = useRef<{ x: number; y: number } | null>(null)
  const connectionFrameRef = useRef<number | null>(null)
  const connectingTargetIdRef = useRef<string | null>(connectingTargetId)

  useEffect(() => {
    return () => {
      if (connectionFrameRef.current !== null) {
        cancelAnimationFrame(connectionFrameRef.current)
        connectionFrameRef.current = null
      }
    }
  }, [])

  const reactFlow = useReactFlow()
  const xyflowStore = useStoreApi()
  const graph = useGraphContext()
  const { lodZoom, lodTier, updateZoomLevel, handleMove, handleMoveEnd } = useCanvasViewportGesture({
    graphStoreApi,
    graph,
    roomPath,
    storedViewport,
    setStoredViewport,
    isCanvasActive: activeTabId === tabId,
  })
  const {
    handlePaneClick,
    handleNodeContextMenu,
    handleEdgeClick,
    handleEdgeDoubleClick,
    handleEdgeContextMenu,
    handlePaneContextMenu,
    handleSelectionContextMenu,
    handleCanvasContextMenuFallback,
  } = useCanvasContextMenus({
    graph,
    tabId,
    roomPath,
    reactFlow,
    graphStoreApi,
    setIsSearchOpen,
    onNodeContextMenu,
    onEdgeContextMenu,
    onPaneContextMenu,
    onSelectionContextMenu,
    onCloseContextMenu,
  })
  const snapCandidateIndex = useMemo(() => {
    if (!connectingSourceId) return null
    const candidates = nodes
      .filter((node) => node.id !== connectingSourceId)
      .map((node) => ({ id: node.id, rect: getNodeRect(node as Node) }))
    return buildRectSpatialIndex(candidates, 256)
  }, [connectingSourceId, nodes])
  
  useEffect(() => {
    connectingTargetIdRef.current = connectingTargetId
  }, [connectingTargetId])

  useEffect(() => {
    return () => {
      if (connectionFrameRef.current !== null) {
        cancelAnimationFrame(connectionFrameRef.current)
      }
    }
  }, [])

  useEffect(() => {
    if (!isCanvasPointerActive) return

    // 不用 document.body.style.userSelect='none'：user-select 是继承属性，改 body 会让
    // 整棵文档编辑器 DOM 重算样式（长文档实测 ~100ms 单帧）。改为捕获阶段截断
    // selectstart，同样阻止拖拽期间跨区域选中文本，但不触发任何样式失效。
    const preventSelection = (event: Event) => {
      if (event.cancelable) event.preventDefault()
    }
    document.addEventListener('selectstart', preventSelection, true)

    const releasePointerLock = () => {
      const selection = window.getSelection()
      if (selection && selection.type === 'Range') {
        selection.removeAllRanges()
      }
      setIsCanvasPointerActive(false)
    }

    window.addEventListener('mouseup', releasePointerLock)
    window.addEventListener('pointerup', releasePointerLock)
    window.addEventListener('pointercancel', releasePointerLock)
    window.addEventListener('dragend', releasePointerLock)
    window.addEventListener('blur', releasePointerLock)

    return () => {
      document.removeEventListener('selectstart', preventSelection, true)
      window.removeEventListener('mouseup', releasePointerLock)
      window.removeEventListener('pointerup', releasePointerLock)
      window.removeEventListener('pointercancel', releasePointerLock)
      window.removeEventListener('dragend', releasePointerLock)
      window.removeEventListener('blur', releasePointerLock)
    }
  }, [isCanvasPointerActive])

  useEffect(() => {
    if (connectingSourceId) return
    pendingConnectionPointRef.current = null
    if (connectionFrameRef.current !== null) {
      cancelAnimationFrame(connectionFrameRef.current)
      connectionFrameRef.current = null
    }
    connectingTargetIdRef.current = null
  }, [connectingSourceId])

  /**
   * 【2026-12-16】节点 resize 也是「拖」：必须与节点拖拽 / 组拉框走同一套会话。
   *
   * 之前只有节点拖拽（onNodeDragStart/Stop）和组拉框接了会话，NodeResizer 没接 ——
   * 于是「拉节点边框贴到窗口边缘画布不自动滚」「往回缩时画布立刻缩小」这两个手感问题
   * 在 resize 路径上原样存在，同一只手两套表现。
   *
   * 为什么接在这里而不是各个节点组件的 onResizeStart/onResizeEnd：
   *  - 这是**所有**节点类型（KnowledgeCard / ContainerCard / 以后的卡片）唯一的尺寸收口点，
   *    不必每种卡片各接一遍、也不会漏；
   *  - xyflow 自动测量派发的 dimensions **不带 resizing**，不会误开会话。
   *
   * 用 ref 记账而不是 begin/end 配对：resize 逐帧都会派发 resizing:true，
   * 每次都 begin 会把 depth 叠到天上去；`resizing:false` 若因窗口外松手永远不来，
   * 安全网（blur / Escape / buttons===0）会把 depth 归零，
   * 此时 ref 仍为 true —— 所以 begin 前要额外核对快照确实还 active，否则 resize 会永久失去跟随。
   */
  const resizeSessionOpenRef = useRef(false)
  const syncResizeDragSession = useCallback((changes: NodeChange[]) => {
    let resizing: boolean | null = null
    for (const change of changes) {
      if (change.type !== 'dimensions') continue
      if (change.resizing === true) resizing = true
      else if (change.resizing === false) resizing = false
    }
    if (resizing === true) {
      if (resizeSessionOpenRef.current && getCanvasDragSessionSnapshot().active) return
      resizeSessionOpenRef.current = true
      beginCanvasDragSession()
    } else if (resizing === false && resizeSessionOpenRef.current) {
      resizeSessionOpenRef.current = false
      endCanvasDragSession()
    }
  }, [])

  // 切 tab / 卸载时不能把 resize 会话留在全局（否则跟随循环与单调包围盒会常驻）。
  useEffect(() => () => {
    if (!resizeSessionOpenRef.current) return
    resizeSessionOpenRef.current = false
    endCanvasDragSession()
  }, [])

  const handleNodesChange = useCallback((changes: NodeChange[]) => {
    syncResizeDragSession(changes)
    // 格子是画布唯一的坐标尺：手动交互的位置 / 尺寸在落盘前统一吸附到房间格点。
    // 存量数据不经这条链路，保持原样。
    graph.onNodesChange(applyCanvasGridSnap(changes, getRoomGrid(roomPath)))
  }, [graph, roomPath, syncResizeDragSession])

  /**
   * 卸载兜底：切 tab / 关 tab 会整块卸载 GraphCanvas（App.tsx 只渲染活跃 tab 的
   * 画布），若最后一次手势的 onMoveEnd 尚未派发，卸载前按 xyflow 里真实的
   * transform 补写一次，否则「调完比例立刻切走」仍会丢。依赖只含稳定的 store，
   * 保证 cleanup 不在缩放重渲染中途误触发。
   */
  const scheduleRoomSaveRef = useRef(graph.scheduleCurrentRoomSave)
  useEffect(() => { scheduleRoomSaveRef.current = graph.scheduleCurrentRoomSave }, [graph.scheduleCurrentRoomSave])
  useEffect(() => () => {
    const [x, y, zoom] = xyflowStore.getState().transform
    const stored = graphStoreApi.getState().viewport
    const next = planPersistedViewport(stored, { x, y, zoom })
    if (!next) return
    graphStoreApi.getState().setViewport(next)
    void scheduleRoomSaveRef.current()
  }, [graphStoreApi, xyflowStore])

  useShortcut(['Control+f', 'Meta+f'], (event) => {
    if (activeTabId !== tabId) return
    // global 快捷键在 window 捕获阶段执行，比容器 onKeyDownCapture 更早，
    // 只能在回调里自行让位给活跃容器，否则白板内查找会被外层节点搜索截走。
    if (document.querySelector('[data-tm-container-surface="active"]')) return
    event.preventDefault()
    setIsSearchOpen(true)
    logAction('ui.shortcut', 'GraphCanvas', { source: 'shortcut' })
  }, { scope: 'global', preventDefault: true })

  useShortcut(['Escape'], (_event) => {
    if (activeTabId !== tabId) return
    const uiStore = useGraphUiStore.getState()
    if (uiStore.edgeFormatPainterStyle !== null) {
      uiStore.setEdgeFormatPainterStyle(null)
    }
    setIsSearchOpen(false)
  }, { scope: 'canvas', preventDefault: false })

  useEffect(() => {
    updateZoomLevel(renderViewport.zoom)
  }, [renderViewport.zoom, updateZoomLevel])

  /**
   * 挂载时强制对齐一次（带 notify，顺带刷新所有已绑定的语义宿主）。
   * 【2026-12-18】画布改为常驻挂载后，切 tab 不会重新挂载，这个 effect 只在首次跑一次；
   * 读数通道是模块级单例，会被随后激活的其它房间覆盖，所以下面另加「重新激活时重置」。
   */
  const initialRoomZoomRef = useRef(renderViewport.zoom)
  useEffect(() => {
    resetCanvasZoom(initialRoomZoomRef.current)
  }, [])

  /** 只在「本画布重新变为激活」时按本房间当前倍率对齐全局读数通道，防跨 tab 串味。
   *  用 ref 记住上一次激活态，避免每次 renderViewport.zoom 变化都白 notify 一次。 */
  const wasActiveRef = useRef(activeTabId === tabId)
  useEffect(() => {
    const active = activeTabId === tabId
    if (active && !wasActiveRef.current) resetCanvasZoom(renderViewport.zoom)
    wasActiveRef.current = active
  }, [activeTabId, tabId, renderViewport.zoom])

  useShortcut(['Control+z', 'Meta+z'], (event) => {
    if (activeTabId !== tabId) return
    // 撤销/重做会直接写回 graphStore（绕过 useGraph 闸门），只读期同样禁止改图。
    if (isCanvasReadOnly(tabId)) return
    event.preventDefault()
    ;graphStoreApi.temporal.getState().undo()
    const tab = useTabStore.getState().tabs.find(t => t.id === tabId && t.type === 'kb')
    if (tab && 'graphSession' in tab && (tab as unknown as { graphSession?: { roomPath?: string } }).graphSession?.roomPath) {
      void graph.flushCurrentRoomSave?.()
    }
    logAction('ui.shortcut', 'GraphCanvas', { source: 'undo' })
  }, { scope: 'canvas', preventDefault: true })

  useShortcut(['Control+y', 'Meta+y', 'Control+Shift+Z', 'Meta+Shift+Z'], (event) => {
    if (activeTabId !== tabId) return
    if (isCanvasReadOnly(tabId)) return
    event.preventDefault()
    ;graphStoreApi.temporal.getState().redo()
    const tab = useTabStore.getState().tabs.find(t => t.id === tabId && t.type === 'kb')
    if (tab && 'graphSession' in tab && (tab as unknown as { graphSession?: { roomPath?: string } }).graphSession?.roomPath) {
      void graph.flushCurrentRoomSave?.()
    }
    logAction('ui.shortcut', 'GraphCanvas', { source: 'redo' })
  }, { scope: 'canvas', preventDefault: true })

  // 【2026-12-07 Tab 不再劫持焦点导航】原来这里是 ['Enter', 'NumpadEnter', 'Tab']：
  // 选中任一节点后（xyflow nodesFocusable 会把焦点移进节点），Tab 被无条件
  // preventDefault 变成「右侧建兄弟节点」，画布内的键盘焦点导航被整个切断 ——
  // 用户无法用 Tab 走到连线工具栏 / resize 控件 / 连线手柄，也无法用
  // Shift+Tab 退回去。
  // 现在「右侧建兄弟节点」改到 Alt+Enter，Tab 交还给浏览器。
  // 选 Alt 的理由：Ctrl+Tab 已被右栏显隐占用、Shift+Tab 是反向焦点导航、
  // Alt+Tab 属操作系统；Alt 在画布键盘层无其它占用（TabBar 的 Alt+1..9 是数字键）。
  useShortcut(['Enter', 'NumpadEnter', 'Alt+Enter'], (event) => {
    if (activeTabId !== tabId) return
    // 快捷键新建节点 + 自动连线属于编辑，只读期不落盘（底层闸门也会拦，这里省掉确认框）。
    if (isCanvasReadOnly(tabId)) return
    const isSibling = event.altKey

    const selectedNode = nodes.find((node) => node.selected)
    if (!selectedNode) return

    const rect = getNodeRect(selectedNode as Node)
    const position = isSibling
      ? {
          x: rect.x + rect.width + KEYBOARD_NEW_NODE_HORIZONTAL_GAP,
          y: rect.y,
        }
      : {
          x: rect.x,
          y: rect.y + rect.height + KEYBOARD_NEW_NODE_VERTICAL_GAP,
        }

    event.preventDefault()
    void (async () => {
      logAction('node.create', 'GraphCanvas', {
        source: isSibling ? 'alt-enter-create-right-sibling' : 'enter-below-selected-node',
        selectedNodeId: selectedNode.id,
        position,
      })
      const newNodeId = await graph.createChildNode('新节点', undefined, position, { editTitle: true })
      if (isSibling && newNodeId) {
        await graph.createEdge(selectedNode.id, newNodeId)
      }
    })()
  }, { scope: 'canvas', preventDefault: false })

  /**
   * 【落盘倍率必须贴回真实画布 2026-12-09】
   * 现象：关 tab 重开后左下角比例尺显示保存值，画布却还是 100%；滚轮一滚读数又变回 100%。
   *
   * 根因：`defaultViewport` 只在 ReactFlow **挂载那一刻**生效，而房间是异步加载的
   * （useGraphPageController 的 queueMicrotask → loadRoom 读盘 → replaceGraphSession）。
   * 挂载时 graphStore 还是默认 {0,0,1}，加载完成后 renderViewport 才变成磁盘值，
   * 真实 transform 可能仍停在挂载时的 100%，只有读数通道（走 renderViewport）是对的。
   * 之后任何滚动都会触发 syncFromScroll → onMoveEnd → updateZoomLevel(真实 100%)，
   * 把读数也拉回 100%，正是用户看到的「滚一下就复位」。
   *
   * 这里按 raw zoom 原值贴回（百分比入口会四舍五入，0.9326 会被压成 0.93），
   * 并交给 CanvasScrollFrame 的统一合法视口投影，滚动位置保持不动。
   * 幂等：手势结束后 handleMoveEnd 已把 store 写成真实值，差值为 0 不会再进这里。
   */
  useEffect(() => {
    const currentZoom = xyflowStore.getState().transform[2]
    if (!Number.isFinite(currentZoom)) return
    if (Math.abs(currentZoom - renderViewport.zoom) <= 0.001) return
    // applier 由 CanvasScrollFrame 在自己的 effect 里注册；同帧可能还没注册上，
    // 交给下一帧再试一次，仍未接管就放弃。
    if (applyCanvasRawZoom(renderViewport.zoom, tabId)) return
    const frame = requestAnimationFrame(() => { applyCanvasRawZoom(renderViewport.zoom, tabId) })
    return () => cancelAnimationFrame(frame)
  }, [renderViewport.zoom, xyflowStore, tabId])

  const flushConnectionTargetSearch = useCallback(() => {
    if (!connectingSourceId || !snapCandidateIndex) return
    const pendingPoint = pendingConnectionPointRef.current
    if (!pendingPoint) return
    const point = reactFlow.screenToFlowPosition(pendingPoint)
    let nextTargetId: string | null = null
    let bestDistance = Infinity
    for (const candidate of queryRectSpatialIndex(snapCandidateIndex, point, CARD_CONNECT_SNAP_DISTANCE)) {
      const distance = distanceToRect(point, candidate.rect)
      if (distance <= CARD_CONNECT_SNAP_DISTANCE && distance < bestDistance) {
        bestDistance = distance
        nextTargetId = candidate.id
      }
    }
    if (connectingTargetIdRef.current !== nextTargetId) {
      connectingTargetIdRef.current = nextTargetId
      setConnectingTargetId(nextTargetId)
    }
  }, [connectingSourceId, reactFlow, setConnectingTargetId, snapCandidateIndex])

  const handleConnectionMouseMove = useCallback((event: React.MouseEvent) => {
    if (!connectingSourceId) return
    pendingConnectionPointRef.current = { x: event.clientX, y: event.clientY }
    if (connectionFrameRef.current !== null) return
    connectionFrameRef.current = requestAnimationFrame(() => {
      connectionFrameRef.current = null
      flushConnectionTargetSearch()
    })
  }, [connectingSourceId, flushConnectionTargetSearch])

  const handleConnectionMouseLeave = useCallback(() => {
    if (!connectingSourceId) return
    pendingConnectionPointRef.current = null
    if (connectionFrameRef.current !== null) {
      cancelAnimationFrame(connectionFrameRef.current)
      connectionFrameRef.current = null
    }
    if (connectingTargetIdRef.current !== null) {
      connectingTargetIdRef.current = null
      setConnectingTargetId(null)
    }
  }, [connectingSourceId, setConnectingTargetId])

  const isEdgeFormatPainterActive = useGraphUiStore((s) => s.edgeFormatPainterStyle !== null)
  const isNodeTemplatePainterActive = useGraphUiStore((s) => s.nodeTemplatePainterId !== null)

  /**
   * 节点模板格式刷的 Esc 退出必须走 scope:'global'：用户刚点完左栏的格式刷按钮，
   * 焦点在左栏，而左栏没有任何 data-shortcut-scope，scope:'canvas' 的 handler
   * 会在 useShortcut 里直接 return，Esc 失效。
   * keys 必须条件化：useShortcut 命中时先 consumedEscapeEvents.add(event) 再调回调，
   * 恒定匹配的 global handler 会在捕获阶段抢先把 Esc 消费掉，废掉画布搜索框 /
   * 连线格式刷 / 标题栏菜单。传 [] 即「不匹配、不消费」。
   */
  useShortcut(isNodeTemplatePainterActive ? ['Escape'] : [], () => {
    useGraphUiStore.getState().setNodeTemplatePainterId(null)
  }, { scope: 'global', preventDefault: false })

  // 切 tab / 切房间 / 画布重挂载：格式刷不跨画布存活。
  useEffect(() => {
    useGraphUiStore.getState().setNodeTemplatePainterId(null)
  }, [tabId, roomPath])

  // 两个格式刷共用同一份 format-painter-active 光标：连线格式刷被激活时，
  // 节点格式刷必须让位（反向互斥；正向互斥在左栏按钮侧清 edgeFormatPainterStyle）。
  useEffect(() => {
    const ui = useGraphUiStore.getState()
    if (ui.edgeFormatPainterStyle !== null && ui.nodeTemplatePainterId !== null) {
      ui.setNodeTemplatePainterId(null)
    }
  }, [isEdgeFormatPainterActive, isNodeTemplatePainterActive])

  const handleCanvasMouseLeave = useCallback(() => {
    if (connectingSourceId) {
      handleConnectionMouseLeave()
    }
  }, [connectingSourceId, handleConnectionMouseLeave])

  const handleCanvasMouseMove = useCallback((e: React.MouseEvent) => {
    if (connectingSourceId) {
      handleConnectionMouseMove(e)
    }
  }, [connectingSourceId, handleConnectionMouseMove])

  const handleCanvasMouseDown = useCallback((event: React.MouseEvent) => {
    if (event.button !== 0) return
    if (!(event.target instanceof HTMLElement)) {
      setIsCanvasPointerActive(true)
      return
    }

    const editableTarget = event.target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="textbox"]')
    if (editableTarget) return

    setIsCanvasPointerActive(true)
  }, [])

  const handleSearchSelectNode = useCallback((node: Node) => {
    const perfSpan = startCanvasSpan(graphStoreApi, {
      operation: CANVAS_OPERATIONS.locate,
      metric: PERFORMANCE_METRICS.canvasQuery,
      module: 'canvasModel',
      params: { trigger: 'canvas-search', targetNodeId: node.id },
    })
    dismissCellRangeSelection(tabId)
    graph.selectNode(node.id)
    setIsSearchOpen(false)
    // 程序化跳转前记下当前视野；手动平移 / 滚轮缩放不经过这里，不会污染返回历史。
    rememberViewportJump(reactFlow, String(node.data?.label ?? node.id))
    const nodeRect = {
      x: node.position.x,
      y: node.position.y,
      width: node.width ?? 120,
      height: node.height ?? 52
    }
    const zoom = reactFlow.getZoom()
    const center = {
      x: nodeRect.x + nodeRect.width / 2,
      y: nodeRect.y + nodeRect.height / 2,
    }
    // 统一走「合法 scroll offset → 投影 viewport」，无动画直达：
    // 直接 setCenter 会绕过滚动条真源，写出滚动条到不了的非法偏移。
    // 外壳尚未挂载（applier 未注册）时回落原来的 300ms 镜头动画。
    const jumped = applyFixedViewport({ world: center, zoom })
    if (!jumped) reactFlow.setCenter(center.x, center.y, { zoom, duration: 300 })
    // 只量同步定位部分，动画时长如实记进上下文，不伪造耗时。
    perfSpan.end({ zoom: Number(zoom.toFixed(3)), animationMs: jumped ? 0 : 300 })
  }, [graph, reactFlow, graphStoreApi, tabId])

  return {
    state: {
      showGrid,
      connectingSourceId,
      nodes,
      edges,
      storedViewport,
      renderViewport,
      lodZoom,
      lodTier,
      zoomMode,
      roomPath,
      selectedNodeId,
      isEdgeFormatPainterActive,
      isNodeTemplatePainterActive,
      isSearchOpen,
    },
    graph,
    actions: {
      handleNodesChange,
      handlePaneClick,
      handleMove,
      handleMoveEnd,
      handleNodeContextMenu,
      handleEdgeClick,
      handleEdgeDoubleClick,
      handleEdgeContextMenu,
      handlePaneContextMenu,
      handleSelectionContextMenu,
      handleCanvasContextMenuFallback,
      handleConnectionMouseMove,
      handleConnectionMouseLeave,
      handleCanvasMouseLeave,
      handleCanvasMouseMove,
      handleCanvasMouseDown,
      setIsSearchOpen,
      handleSearchSelectNode,
    }
  }
}
