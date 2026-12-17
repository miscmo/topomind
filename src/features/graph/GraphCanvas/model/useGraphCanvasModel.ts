import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useReactFlow, useStoreApi, type Viewport, type NodeChange, type Node, type Edge } from '@xyflow/react'
import { getRoomGrid, useGraphUiStore } from '../../../../stores/graphUiStore'
import { useRightPanelStore } from '../../../../stores/rightPanelStore'
import { getActiveCanvasReadOnly, isCanvasReadOnly } from '../../../../stores/canvasReadOnlyStore'
import { useGraphStore, useGraphStoreApi } from '../../../../stores/graphStore'
import { CANVAS_OPERATIONS } from '../../../../shared/observability/performanceContract'
import {
  PERFORMANCE_METRICS,
  newPerformanceTraceId,
  recordPerformance,
} from '../../../../core/performance-log'
import { readCanvasScale, startCanvasSpan } from '../../../../hooks/useGraph/canvasPerformanceContext'
import { resolveGestureSampleTiming } from '../../../../shared/observability/gestureTiming'
import { useTabStore } from '../../../../stores/tabs/tabStore'
import { useGraphContext } from '../../../../contexts/GraphContext'
import { useEdgeRelationEditorStore, useEdgeRelationPickerStore } from '../../../../stores/edgeRelationPickerStore'
import { useShortcut } from '../../../../hooks/useShortcut'
import { logAction } from '../../../../core/log-backend'
import { buildRectSpatialIndex, distanceToRect, getNodeRect, queryRectSpatialIndex } from '../utils/math'
import { CARD_CONNECT_SNAP_DISTANCE, KEYBOARD_NEW_NODE_HORIZONTAL_GAP, KEYBOARD_NEW_NODE_VERTICAL_GAP } from '../constants'
import {
  ZOOM_REFERENCE,
  quantizeLodZoom,
  resolveLodStage,
} from '../../../../domain/graph/zoomScale'
import {
  normalizeZoomMode,
  rebaseViewportForMode,
} from '../../../../domain/graph/zoomModes'
import { planPersistedViewport } from '../../../../domain/graph/canvasViewportPersistence'
import { applyCanvasGridSnap } from '../../../../domain/graph/canvasGrid'
import {
  cellRangeSelectionRegions,
  flowPointToCell,
  isCellPointInsideRegions,
} from '../../../../domain/graph/cellRangeSelection'
import {
  dismissCellRangeSelection,
  getCellRangeSelectionForTab,
} from '../../../../stores/cellRangeSelectionStore'
import type { KnowledgeNode } from '../../../../types'
import { rememberViewportJump } from './viewportReturnStore'
import { publishCanvasZoom, resetCanvasZoom } from './canvasZoomRuntime'
import { applyFixedViewport, applyCanvasRawZoom } from './canvasPanRuntime'
import {
  beginCanvasDragSession,
  endCanvasDragSession,
  getCanvasDragSessionSnapshot,
} from './canvasDragSession'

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
  // zoomLevel 不再是 React state：镜头每帧变化只写外部运行时通道，
  // 展示比例的小组件各自订阅，画布主体在整个手势期间零重渲染。
  const zoomLevelRef = useRef(ZOOM_REFERENCE)
  // LOD 吃量化后的连续 zoom：滚轮每帧变，但只有跨 2% 显示比台阶才 setState。
  const [lodZoom, setLodZoom] = useState(() => quantizeLodZoom(ZOOM_REFERENCE))
  const lodZoomRef = useRef(lodZoom)
  // 粗档位只用来清空「搜索临时显示」，不参与可见性裁剪。
  const [lodTier, setLodTier] = useState(() => resolveLodStage(ZOOM_REFERENCE))
  const lodTierRef = useRef(lodTier)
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
  const previousBodyUserSelectRef = useRef<string | null>(null)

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

    previousBodyUserSelectRef.current = document.body.style.userSelect
    document.body.style.userSelect = 'none'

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
      window.removeEventListener('mouseup', releasePointerLock)
      window.removeEventListener('pointerup', releasePointerLock)
      window.removeEventListener('pointercancel', releasePointerLock)
      window.removeEventListener('dragend', releasePointerLock)
      window.removeEventListener('blur', releasePointerLock)
      document.body.style.userSelect = previousBodyUserSelectRef.current ?? ''
      previousBodyUserSelectRef.current = null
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

  // 只有 React Flow 真正派发的画布点击（带事件对象）才触发右栏自动折叠；
  // 关系浮层关闭等程序化 onPaneClick 不带事件，不能把用户正在看的面板一起收掉。
  const handlePaneClick = useCallback((event?: React.MouseEvent) => {
    onCloseContextMenu?.()

    // 节点模板格式刷：点空白画布即退出。不走 graph.onPaneClick（会清选中 / 切右栏），
    // 也不触发右栏自动折叠 —— 用户只是在退出格式刷，不是在「点空白放弃选中」。
    const uiStore = useGraphUiStore.getState()
    if (uiStore.nodeTemplatePainterId !== null) {
      uiStore.setNodeTemplatePainterId(null)
      return
    }

    // 连线格式刷是「点击即写」模式，点空白画布即退出
    if (uiStore.edgeFormatPainterStyle !== null) {
      uiStore.setEdgeFormatPainterStyle(null)
    }
    
    // Close search box if it's open
    setIsSearchOpen(false)
    
    graph.onPaneClick()
    if (event) useRightPanelStore.getState().applyRightPanelAutoVisibility(false)
  }, [graph, onCloseContextMenu])

  const updateZoomLevel = useCallback((nextZoom: number) => {
    const nextLodZoom = quantizeLodZoom(nextZoom)
    if (Math.abs(nextLodZoom - lodZoomRef.current) > 0.0001) {
      lodZoomRef.current = nextLodZoom
      setLodZoom(nextLodZoom)
    }
    const nextStage = resolveLodStage(nextZoom)
    if (nextStage !== lodTierRef.current) {
      lodTierRef.current = nextStage
      setLodTier(nextStage)
    }
    if (Math.abs(zoomLevelRef.current - nextZoom) <= 0.001) return
    zoomLevelRef.current = nextZoom
    publishCanvasZoom(nextZoom)
  }, [])

  // 区分"缩放"和"平移"：只有缩放会让大批节点进出视口，需要降级渲染。
  // 这里靠 zoom 是否变化来判断——onMove 对平移和缩放都会触发，但平移时 zoom 恒定。
  const zoomingRef = useRef(false)
  const lastMoveZoomRef = useRef<number | null>(null)
  const zoomEndTimerRef = useRef<number | null>(null)
  const gestureEndTimerRef = useRef<number | null>(null)
  const viewportGestureRef = useRef<{
    operation: 'zoom' | 'pan'
    traceId: string
    startedAt: number
    lastFrameAt: number
    frameCount: number
    maxFrameMs: number
    zoomFrom: number
    zoomTo: number
    hiddenBefore: number
  } | null>(null)

  // 缩放 / 平移按一次手势上报一条样本：每帧只更新 ref，帧内不写日志、不 setState。
  const finishViewportGesture = useCallback(() => {
    if (gestureEndTimerRef.current !== null) {
      window.clearTimeout(gestureEndTimerRef.current)
      gestureEndTimerRef.current = null
    }
    const gesture = viewportGestureRef.current
    if (!gesture) return
    viewportGestureRef.current = null
    const operation = gesture.operation === 'zoom' ? CANVAS_OPERATIONS.zoom : CANVAS_OPERATIONS.pan
    // durationMs 只取最慢一帧；总时长（含按住不动）另存 elapsedMs，见 gestureTiming.ts。
    const timing = resolveGestureSampleTiming({
      frameCount: gesture.frameCount,
      maxFrameMs: gesture.maxFrameMs,
      elapsedMs: performance.now() - gesture.startedAt,
      dropSingleFrame: false,
    })
    if (!timing) return
    recordPerformance(PERFORMANCE_METRICS.canvasGesture, timing.durationMs, {
      module: 'GraphCanvas',
      traceId: gesture.traceId,
      contextKey: roomPath,
      params: {
        frameCount: gesture.frameCount,
        maxFrameMs: timing.maxFrameMs,
        elapsedMs: timing.elapsedMs,
        zoomFrom: Number(gesture.zoomFrom.toFixed(3)),
        zoomTo: Number(gesture.zoomTo.toFixed(3)),
        hiddenBefore: gesture.hiddenBefore,
        hiddenAfter: getActiveCanvasReadOnly().hiddenNodeCount,
        ...readCanvasScale(graphStoreApi, { operation, roomPath }),
      },
    })
  }, [graphStoreApi, roomPath])

  const endZooming = useCallback(() => {
    if (zoomEndTimerRef.current !== null) {
      window.clearTimeout(zoomEndTimerRef.current)
      zoomEndTimerRef.current = null
    }
    finishViewportGesture()
    if (!zoomingRef.current) return
    zoomingRef.current = false
    useGraphUiStore.getState().setViewportZooming(false)
  }, [finishViewportGesture])

  const handleMove = useCallback((_: unknown, viewport: Viewport) => {
    updateZoomLevel(viewport.zoom)
    const previousZoom = lastMoveZoomRef.current
    lastMoveZoomRef.current = viewport.zoom
    const zoomChanged = previousZoom !== null && Math.abs(viewport.zoom - previousZoom) > 0.0005

    // 手势会话：逐帧只在 ref 里累加，绝不在这里写日志或 setState。
    const now = performance.now()
    let gesture = viewportGestureRef.current
    if (!gesture) {
      gesture = {
        operation: zoomChanged ? 'zoom' : 'pan',
        traceId: newPerformanceTraceId('viewport'),
        startedAt: now,
        lastFrameAt: now,
        frameCount: 0,
        maxFrameMs: 0,
        zoomFrom: previousZoom ?? viewport.zoom,
        zoomTo: viewport.zoom,
        hiddenBefore: getActiveCanvasReadOnly().hiddenNodeCount,
      }
      viewportGestureRef.current = gesture
    }
    gesture.frameCount += 1
    gesture.maxFrameMs = Math.max(gesture.maxFrameMs, now - gesture.lastFrameAt)
    gesture.lastFrameAt = now
    gesture.zoomTo = viewport.zoom
    if (zoomChanged) gesture.operation = 'zoom'
    if (gestureEndTimerRef.current !== null) window.clearTimeout(gestureEndTimerRef.current)
    gestureEndTimerRef.current = window.setTimeout(finishViewportGesture, 180)

    if (zoomChanged) {
      // 只在 false → true 时写 store，避免缩放期间每帧 setState
      if (!zoomingRef.current) {
        zoomingRef.current = true
        useGraphUiStore.getState().setViewportZooming(true)
      }
      // 兜底：程序化变换（fitView / setViewport）不一定触发 onMoveEnd，
      // 没有这个定时器会让所有节点永远停在最低细节档。
      if (zoomEndTimerRef.current !== null) window.clearTimeout(zoomEndTimerRef.current)
      zoomEndTimerRef.current = window.setTimeout(endZooming, 180)
    }
  }, [endZooming, finishViewportGesture, updateZoomLevel])

  useEffect(() => () => endZooming(), [endZooming])

  const handleMoveEnd = useCallback((_: unknown, viewport: Viewport) => {
    updateZoomLevel(viewport.zoom)
    endZooming()
    /**
     * 【比例按房间持久化 2026-12-09】画布恒为固定左上角：x/y 由滚动条派生，
     * 绝不写回落盘视口；只同步 zoom 分量并排一次 debounced 落盘，
     * 房间各自的 _graph.json 各存各的 zoom，互不串味。
     */
    const next = planPersistedViewport(storedViewport, viewport)
    if (next) {
      setStoredViewport(next)
      void graph.scheduleCurrentRoomSave()
    }
    finishViewportGesture()
  }, [endZooming, finishViewportGesture, graph, setStoredViewport, storedViewport, updateZoomLevel])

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
   * 切 tab 会重新挂载 GraphCanvas：全局比例读数通道必须对齐到**本房间**的落盘倍率，
   * 否则新房间默认 100% 时 updateZoomLevel 的等值短路会让读数残留上一个房间的 140%。
   * 只在挂载执行一次；后续手势仍由 updateZoomLevel / publishCanvasZoom 常规链路驱动。
   */
  const initialRoomZoomRef = useRef(renderViewport.zoom)
  useEffect(() => {
    resetCanvasZoom(initialRoomZoomRef.current)
  }, [])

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
    if (applyCanvasRawZoom(renderViewport.zoom)) return
    const frame = requestAnimationFrame(() => { applyCanvasRawZoom(renderViewport.zoom) })
    return () => cancelAnimationFrame(frame)
  }, [renderViewport.zoom, xyflowStore])

  const handleNodeContextMenu = useCallback((event: React.MouseEvent, node: Node) => {
    // 右键菜单里全是新建 / 删除 / 样式 / 移动 / 关联等编辑项：只读时干脆不弹出，
    // 顺手关掉可能残留的旧菜单，避免「菜单可见但点了没反应」。
    if (isCanvasReadOnly(tabId)) {
      event.preventDefault()
      event.stopPropagation()
      onCloseContextMenu?.()
      return
    }
    graph.onNodeContextMenu(event, node as KnowledgeNode)
    onNodeContextMenu?.(node.id, event)
  }, [graph, onNodeContextMenu, onCloseContextMenu, tabId])

  const handleEdgeClick = useCallback((event: React.MouseEvent, edge: Edge) => {
    // 节点模板格式刷激活时，连线属于「非节点内容」：直接退出，不选中连线、
    // 也不应用连线格式刷（两者共用同一份光标，叠加会让「点连线」语义错乱）。
    const ui = useGraphUiStore.getState()
    if (ui.nodeTemplatePainterId !== null) {
      ui.setNodeTemplatePainterId(null)
      return
    }
    graph.onEdgeClick(event, edge)
  }, [graph])

  /**
   * 双击连线 → 在双击处打开轻量关系编辑器（自定义关系名 / 切换关联·从属）。
   * 只读时与右键菜单一样干脆不弹；格式刷是「点击即写」模式，双击不抢它的语义。
   * 写入仍由 useGraph 的唯一写闸门兜底，这里只负责开浮层。
   */
  const handleEdgeDoubleClick = useCallback((event: React.MouseEvent, edge: Edge) => {
    if (isCanvasReadOnly(tabId)) return
    const ui = useGraphUiStore.getState()
    if (ui.edgeFormatPainterStyle) return
    event.stopPropagation()
    onCloseContextMenu?.()
    // 与「新建连线必选关系」浮层互斥，避免两个菜单叠在一起。
    useEdgeRelationPickerStore.getState().close()
    useEdgeRelationEditorStore.getState().open({
      edgeId: edge.id,
      anchor: { x: event.clientX, y: event.clientY },
    })
  }, [tabId, onCloseContextMenu])

  const handleEdgeContextMenu = useCallback((event: React.MouseEvent, edge: Edge) => {
    if (isCanvasReadOnly(tabId)) {
      event.preventDefault()
      event.stopPropagation()
      onCloseContextMenu?.()
      return
    }
    graph.onEdgeClick(event, edge)
    onEdgeContextMenu?.(edge.id, event)
  }, [graph, onEdgeContextMenu, onCloseContextMenu, tabId])

  const handlePaneContextMenu = useCallback((event: MouseEvent | React.MouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
    if (isCanvasReadOnly(tabId)) {
      onCloseContextMenu?.()
      return
    }
    // 【2026-12-11 全模式统一】选区矩形是 pointer-events:none 的标注层，右键会落到
    // pane 上。命中任一格区域就走多选菜单，取代已下线的 .react-flow__nodesselection-rect。
    const regions = cellRangeSelectionRegions(getCellRangeSelectionForTab(tabId))
    if (regions.length > 0) {
      // 同一条口径：右键落点判定也必须拿未吸附的连续世界坐标，
      // 否则格中心右/下半边的右键会被算进相邻格（screenToFlowPosition 默认跟 snapToGrid）。
      const world = reactFlow.screenToFlowPosition(
        { x: event.clientX, y: event.clientY },
        { snapToGrid: false },
      )
      const cell = flowPointToCell(world, getRoomGrid(roomPath))
      if (isCellPointInsideRegions(cell, regions)) {
        onSelectionContextMenu?.(
          event.clientX,
          event.clientY,
          graphStoreApi.getState().selectedNodeIds,
        )
        return
      }
    }
    // 【指针落点仲裁】右键空白与左键空白是同一语义：放弃一切选中（节点 / 连线 / 格选区）。
    // 旧实现只 preventDefault + 开菜单，从不碰选中态 —— 于是「选中 A → 右键空白 → 从菜单
    // 新建节点」会同时选中 A 与新节点。必须放在格选区判定之后：落在框选矩形内是
    // 「多选菜单」，那份选中必须原样保留。
    graph.onPaneClick()
    onPaneContextMenu?.(event.clientX, event.clientY)
  }, [onPaneContextMenu, onSelectionContextMenu, onCloseContextMenu, tabId, reactFlow, roomPath, graphStoreApi, graph])

  /**
   * 多选（框选 / 选中子树 / Shift 点选）后，xyflow 会在选中节点包围盒上盖一层
   * .react-flow__nodesselection-rect (pointer-events: all, z-index 3)。右键落在它上面时
   * 既不是 node、也不是 pane，旧实现两个回调都收不到 → 「右键呼不出任何菜单」。
   * 这里统一转成和 pane 右键相同的入口，由页面层用冻结的选中快照渲染多选菜单。
   */
  const handleSelectionContextMenu = useCallback((event: React.MouseEvent, selectedNodes: Node[]) => {
    event.preventDefault()
    event.stopPropagation()
    if (isCanvasReadOnly(tabId)) {
      onCloseContextMenu?.()
      return
    }
    onSelectionContextMenu?.(event.clientX, event.clientY, selectedNodes.map((node) => node.id))
  }, [onSelectionContextMenu, onCloseContextMenu, tabId])

  /**
   * 容器级兜底：上面三个 xyflow 回调都会 stopPropagation，被它们接住的事件不会冒泡到这里。
   * 只有「某个 react-flow 内部覆盖层把右键吞了、三个回调都没接到」时才会走到这里 ——
   * 这正是「框选后右键呼不出任何菜单」这类问题的通用形态。此时仍给画布一个可用菜单，
   * 而不是让右键毫无反应。工具栏 / 搜索框 / 缩略图等控件不在白名单内，不抢它们的菜单。
   */
  const handleCanvasContextMenuFallback = useCallback((event: React.MouseEvent) => {
    if (event.defaultPrevented) return
    const target = event.target
    if (!(target instanceof Element)) return
    const insideGraphLayer = target.closest(
      '.react-flow__pane, .react-flow__node, .react-flow__edge, .react-flow__nodesselection, .react-flow__selection, .react-flow__viewport'
    )
    if (!insideGraphLayer) return
    event.preventDefault()
    if (isCanvasReadOnly(tabId)) {
      onCloseContextMenu?.()
      return
    }
    // 与 pane 右键同一条落点仲裁：落在**空白**（pane / viewport）= 放弃选中
    // （见 handlePaneContextMenu）。落在节点 / 连线 / 选区层上不清选中 ——
    // 那些层的菜单由各自回调负责，兜底只是保证「右键有反应」，不该改写选中态。
    const onBlankLayer = !target.closest('.react-flow__node, .react-flow__edge, .react-flow__nodesselection, .react-flow__selection')
    if (onBlankLayer) graph.onPaneClick()
    onPaneContextMenu?.(event.clientX, event.clientY)
  }, [tabId, onPaneContextMenu, onCloseContextMenu, graph])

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
