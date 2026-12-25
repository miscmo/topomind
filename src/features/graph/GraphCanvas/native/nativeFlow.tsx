/**
 * 自研画布内核（Phase 1：替换 React Flow 运行时，保留现有 DOM 契约与坐标语义）。
 *
 * 为什么自研：
 *  - React Flow 的 transform 模型、d3-drag 容器 rect 缓存与我们的固定左上角
 *    原生滚动/视觉镜头通道长期互相打架；
 *  - 节点窗口、边批量层、网格、标尺、滚动条、连接吸附都已是自研，React Flow
 *    只剩节点 wrapper / 拖拽 / resize / 坐标换算 / Handle 一层。
 *
 * 本模块提供与现有代码相同的最小 API：`useReactFlow`、`useStoreApi`、`useStore`、
 * `Handle`、`NodeResizer`、`Panel`、`ReactFlow`（重命名为 `NativeFlow`）与
 * `ReactFlowProvider`（`NativeFlowProvider`）。坐标语义保持不变：
 *   screen = rootRect.left + transform.x + world.x * transform.zoom
 * 以便后续把平移切到原生滚动时，只需替换坐标源与 DOM 滚动。
 */
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ComponentType,
  type MutableRefObject,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import type { Connection, Edge, FinalConnectionState, InternalNode, Node, NodeChange, Viewport } from '@xyflow/react'
import { getVisualViewport } from '../model/canvasViewportRuntime'

export interface NativeFlowState {
  domNode: HTMLElement | null
  transform: [number, number, number]
  width: number
  height: number
  nodes: Node[]
  edgeList: Edge[]
  nodeLookup: Map<string, InternalNode>
  panZoom: { syncViewport: (viewport: Viewport) => void } | null
  rfId: string
}

export interface NativeFlowApi {
  getState: () => NativeFlowState
  setState: (partial: Partial<NativeFlowState>) => void
  subscribe: (listener: (state: NativeFlowState, previous: NativeFlowState) => void) => () => void
  tabId: string
}

export interface NativeNodeComponentProps {
  id: string
  data: Node['data']
  selected: boolean
  dragging: boolean
  width: number
  height: number
  type: string | undefined
  hiddenBorderSides?: string
}

export type NativeNodeComponent = ComponentType<NativeNodeComponentProps>

export interface NativeConnectionLineProps {
  fromX: number
  fromY: number
  toX: number
  toY: number
  fromNode: Node | undefined
  connectionLineStyle: CSSProperties | undefined
}

export type NativeConnectionLineComponent = ComponentType<NativeConnectionLineProps>

export interface ConnectStartParams {
  nodeId: string | null
  handleId: string | null
  handleType: 'source' | 'target'
}

type DragEventLike = MouseEvent | PointerEvent | ReactMouseEvent | ReactPointerEvent

interface FlowHandlers {
  /** 全图节点（含池窗口外节点）：拖拽多选时按全量选中集移动，渲染仍只用 nodes。 */
  allNodes?: Node[]
  onNodesChange?: (changes: NodeChange[]) => void
  onNodeClick?: (event: ReactMouseEvent, node: Node) => void
  onNodeContextMenu?: (event: ReactMouseEvent, node: Node) => void
  onPaneClick?: (event: ReactMouseEvent) => void
  onPaneContextMenu?: (event: MouseEvent | ReactMouseEvent) => void
  onNodeDragStart?: (event: DragEventLike, node: Node, nodes: Node[]) => void
  onNodeDragStop?: (event: DragEventLike, node: Node, nodes: Node[]) => void
  onSelectionDragStart?: (event: DragEventLike, nodes: Node[]) => void
  onSelectionDragStop?: (event: DragEventLike, nodes: Node[]) => void
  onConnect?: (connection: Connection) => void
  onConnectStart?: (event: unknown, params: ConnectStartParams) => void
  onConnectEnd?: (event: MouseEvent | TouchEvent, state: FinalConnectionState) => void
  onMove?: (event: unknown, viewport: Viewport) => void
  onMoveEnd?: (event: unknown, viewport: Viewport) => void
  nodesDraggable?: boolean
  nodesConnectable?: boolean
  connectionLineComponent?: NativeConnectionLineComponent | null
}

interface NativeFlowContextValue {
  api: NativeFlowApi
  tabId: string
  handlersRef: MutableRefObject<FlowHandlers>
  startConnectionRef: MutableRefObject<((nodeId: string, event: ReactPointerEvent) => void) | null>
  syncNodeChangeRef: MutableRefObject<((id: string, updates: Partial<Node>, dragging?: boolean) => void) | null>
  suppressClickUntilRef: MutableRefObject<number>
}

const NativeFlowContext = createContext<NativeFlowContextValue | null>(null)

export function useNativeFlowContext(): NativeFlowContextValue {
  const ctx = useContext(NativeFlowContext)
  if (!ctx) throw new Error('NativeFlow hooks must be used inside NativeFlowProvider')
  return ctx
}

function createApi(tabId: string): NativeFlowApi {
  let state: NativeFlowState = {
    domNode: null,
    transform: [0, 0, 1],
    width: 0,
    height: 0,
    nodes: [],
    edgeList: [],
    nodeLookup: new Map(),
    panZoom: { syncViewport: () => {} },
    rfId: tabId || 'canvas',
  }
  const listeners = new Set<(state: NativeFlowState, previous: NativeFlowState) => void>()
  return {
    tabId,
    getState: () => state,
    setState: (partial) => {
      const previous = state
      state = { ...state, ...partial }
      listeners.forEach((listener) => listener(state, previous))
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

export function NativeFlowProvider({ tabId, children }: { tabId: string; children: ReactNode }) {
  const value = useMemo<NativeFlowContextValue>(() => ({
    api: createApi(tabId),
    tabId,
    handlersRef: { current: {} },
    startConnectionRef: { current: null },
    syncNodeChangeRef: { current: null },
    suppressClickUntilRef: { current: 0 },
  }), [tabId])
  return <NativeFlowContext.Provider value={value}>{children}</NativeFlowContext.Provider>
}

/** 兼容旧名：现有代码从 @xyflow/react 引入 ReactFlowProvider。 */
export const ReactFlowProvider = NativeFlowProvider

export function useStoreApi(): NativeFlowApi {
  return useNativeFlowContext().api
}

export function useStore<T>(selector: (state: NativeFlowState) => T, equalityFn?: (a: T, b: T) => boolean): T {
  const { api } = useNativeFlowContext()
  const cacheRef = useRef<{
    state: NativeFlowState
    selector: (state: NativeFlowState) => T
    equalityFn: ((a: T, b: T) => boolean) | undefined
    value: T
  } | null>(null)
  const getSnapshot = useCallback(() => {
    const state = api.getState()
    const cached = cacheRef.current
    if (cached && cached.state === state && cached.selector === selector && cached.equalityFn === equalityFn) {
      return cached.value
    }
    const next = selector(state)
    if (cached && (Object.is(cached.value, next) || (equalityFn && equalityFn(cached.value, next)))) {
      cacheRef.current = { state, selector, equalityFn, value: cached.value }
      return cached.value
    }
    cacheRef.current = { state, selector, equalityFn, value: next }
    return next
  }, [api, equalityFn, selector])
  return useSyncExternalStore(api.subscribe, getSnapshot, getSnapshot)
}

export function useReactFlow() {
  /**
   * 坐标 / 视口语义由 CanvasScrollFrame 统一投影（固定左上角 + 合法滚动域），
   * 这里只做最小 API 兼容。`duration` / 过渡动画选项刻意不实现：走这里仅是
   * 外壳尚未挂载时的同步回落，交互型镜头（搜索跳转 / 返回视野 / 恢复 100%）
   * 在正常路径都会优先命中 canvasPanRuntime 的 applier；`zoomTo` 保持 x/y 不变。
   */
  const { api, tabId } = useNativeFlowContext()
  return useMemo(() => {
    const readViewport = (): Viewport => {
      const t = api.getState().transform
      return { x: t[0], y: t[1], zoom: t[2] }
    }
    const setTransform = (x: number, y: number, zoom: number) => {
      api.setState({ transform: [x, y, zoom] })
    }
    return {
      getViewport: readViewport,
      getZoom: () => readViewport().zoom,
      setViewport: (viewport: Viewport, _options?: unknown) => {
        setTransform(viewport.x, viewport.y, viewport.zoom)
      },
      zoomTo: (zoom: number, _options?: unknown) => {
        const current = readViewport()
        setTransform(current.x, current.y, zoom)
      },
      setCenter: (x: number, y: number, options?: { zoom?: number; duration?: number }) => {
        const state = api.getState()
        const zoom = options?.zoom ?? (state.transform[2] || 1)
        const width = state.width || state.domNode?.clientWidth || 0
        const height = state.height || state.domNode?.clientHeight || 0
        setTransform(width / 2 - x * zoom, height / 2 - y * zoom, zoom)
      },
      screenToFlowPosition: (point: { x: number; y: number }, options?: { snapToGrid?: boolean; snapGrid?: [number, number] }) => {
        const state = api.getState()
        const domNode = state.domNode
        if (!domNode) return point
        const rect = domNode.getBoundingClientRect()
        const vp = getVisualViewport(tabId)
        const useVisual = vp.width > 0 && vp.height > 0 && Number.isFinite(vp.zoom) && vp.zoom > 0
        const [tx, ty, zoom] = useVisual ? [vp.x, vp.y, vp.zoom] : state.transform
        let x = (point.x - rect.left - tx) / zoom
        let y = (point.y - rect.top - ty) / zoom
        if (options?.snapToGrid && options.snapGrid) {
          x = Math.round(x / options.snapGrid[0]) * options.snapGrid[0]
          y = Math.round(y / options.snapGrid[1]) * options.snapGrid[1]
        }
        return { x, y }
      },
      flowToScreenPosition: (point: { x: number; y: number }) => {
        const state = api.getState()
        const domNode = state.domNode
        if (!domNode) return point
        const rect = domNode.getBoundingClientRect()
        const vp = getVisualViewport(tabId)
        const useVisual = vp.width > 0 && vp.height > 0 && Number.isFinite(vp.zoom) && vp.zoom > 0
        const [tx, ty, zoom] = useVisual ? [vp.x, vp.y, vp.zoom] : state.transform
        return { x: rect.left + tx + point.x * zoom, y: rect.top + ty + point.y * zoom }
      },
      tabId,
    }
  }, [api, tabId])
}

const NodeIdContext = createContext<string | null>(null)

function readNodeSize(node: Node, fallbackW = 120, fallbackH = 48) {
  const width = Number(node.width ?? node.measured?.width ?? node.initialWidth ?? fallbackW)
  const height = Number(node.height ?? node.measured?.height ?? node.initialHeight ?? fallbackH)
  return {
    width: Number.isFinite(width) && width > 0 ? width : fallbackW,
    height: Number.isFinite(height) && height > 0 ? height : fallbackH,
  }
}

const internalNodeCache = new WeakMap<Node, InternalNode>()

function getInternalNode(node: Node): InternalNode {
  const cached = internalNodeCache.get(node)
  if (cached) return cached
  const { width, height } = readNodeSize(node)
  const position = node.position ?? { x: 0, y: 0 }
  const userNode = { ...node, measured: { width, height } }
  const internal = {
    ...node,
    width,
    height,
    measured: { width, height },
    internals: {
      positionAbsolute: position,
      userNode,
    },
  } as unknown as InternalNode
  internalNodeCache.set(node, internal)
  return internal
}

function buildNodeLookup(nodes: Node[]): Map<string, InternalNode> {
  const map = new Map<string, InternalNode>()
  for (const node of nodes) {
    map.set(node.id, getInternalNode(node))
  }
  return map
}

function sameTransform(a: [number, number, number], b: [number, number, number]) {
  return Math.abs(a[0] - b[0]) < 0.001
    && Math.abs(a[1] - b[1]) < 0.001
    && Math.abs(a[2] - b[2]) < 0.00001
}

export interface NativeFlowProps {
  id?: string
  nodes?: Node[]
  allNodes?: Node[]
  children?: ReactNode
  nodeTypes?: Record<string, NativeNodeComponent>
  nodeBorderHiddenSides?: Map<string, string>
  defaultViewport?: Viewport
  style?: CSSProperties
  className?: string
  nodesDraggable?: boolean
  nodesConnectable?: boolean
  elevateNodesOnSelect?: boolean
  snapToGrid?: boolean
  snapGrid?: [number, number]
  connectionLineComponent?: NativeConnectionLineComponent
  onNodesChange?: (changes: NodeChange[]) => void
  onNodeClick?: (event: ReactMouseEvent, node: Node) => void
  onNodeContextMenu?: (event: ReactMouseEvent, node: Node) => void
  onNodeDragStart?: (event: DragEventLike, node: Node, nodes: Node[]) => void
  onNodeDragStop?: (event: DragEventLike, node: Node, nodes: Node[]) => void
  onSelectionDragStart?: (event: DragEventLike, nodes: Node[]) => void
  onSelectionDragStop?: (event: DragEventLike, nodes: Node[]) => void
  onPaneClick?: (event: ReactMouseEvent) => void
  onPaneContextMenu?: (event: MouseEvent | ReactMouseEvent) => void
  onConnectStart?: (event: unknown, params: ConnectStartParams) => void
  onConnectEnd?: (event: MouseEvent | TouchEvent, state: FinalConnectionState) => void
  onConnect?: (connection: Connection) => void
  onMove?: (event: unknown, viewport: Viewport) => void
  onMoveEnd?: (event: unknown, viewport: Viewport) => void
  [key: string]: unknown
}

interface DragState {
  pointerId: number
  nodeId: string
  startClient: { x: number; y: number }
  startWorld: { x: number; y: number }
  started: boolean
  targets: Array<{ id: string; x: number; y: number }>
  lastTargets: Array<{ id: string; x: number; y: number }>
  cleanup: () => void
}

interface ConnectionState {
  sourceId: string
  fromX: number
  fromY: number
  toX: number
  toY: number
}

export const NativeFlow = memo(function NativeFlow({
  id,
  nodes = [],
  allNodes,
  children,
  nodeTypes,
  nodeBorderHiddenSides,
  defaultViewport,
  style,
  className,
  nodesDraggable = true,
  nodesConnectable = true,
  elevateNodesOnSelect = true,
  connectionLineComponent,
  onNodesChange,
  onNodeClick,
  onNodeContextMenu,
  onNodeDragStart,
  onNodeDragStop,
  onSelectionDragStart,
  onSelectionDragStop,
  onPaneClick,
  onPaneContextMenu,
  onConnectStart,
  onConnectEnd,
  onConnect,
  onMove,
  onMoveEnd,
}: NativeFlowProps) {
  const ctx = useNativeFlowContext()
  const { api, handlersRef, startConnectionRef } = ctx
  const rootRef = useRef<HTMLDivElement | null>(null)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const initializedRef = useRef(false)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  const connectionCleanupRef = useRef<(() => void) | null>(null)
  const suppressClickUntilRef = ctx.suppressClickUntilRef
  const [draggingIds, setDraggingIds] = useState<Set<string>>(() => new Set())
  const [connection, setConnection] = useState<ConnectionState | null>(null)
  const nodeLookup = useMemo(() => buildNodeLookup(nodes), [nodes])

  useLayoutEffect(() => {
    handlersRef.current = {
      allNodes,
      onNodesChange,
      onNodeClick,
      onNodeContextMenu,
      onPaneClick,
      onPaneContextMenu,
      onNodeDragStart,
      onNodeDragStop,
      onSelectionDragStart,
      onSelectionDragStop,
      onConnect,
      onConnectStart,
      onConnectEnd,
      onMove,
      onMoveEnd,
      nodesDraggable,
      nodesConnectable,
      connectionLineComponent: connectionLineComponent ?? null,
    }
  })

  const screenToWorld = useCallback((clientX: number, clientY: number) => {
    const state = api.getState()
    const domNode = state.domNode ?? rootRef.current
    if (!domNode) return { x: 0, y: 0 }
    const rect = domNode.getBoundingClientRect()
    const vp = getVisualViewport(ctx.tabId)
    const useVisual = vp.width > 0 && vp.height > 0 && Number.isFinite(vp.zoom) && vp.zoom > 0
    const [tx, ty, zoom] = useVisual ? [vp.x, vp.y, vp.zoom] : state.transform
    return {
      x: (clientX - rect.left - tx) / zoom,
      y: (clientY - rect.top - ty) / zoom,
    }
  }, [api, ctx.tabId])

  // 首次挂载的默认视口（与 React Flow defaultViewport 对齐）。
  useLayoutEffect(() => {
    if (initializedRef.current) return
    initializedRef.current = true
    if (defaultViewport && Number.isFinite(defaultViewport.x) && Number.isFinite(defaultViewport.y)
      && Number.isFinite(defaultViewport.zoom) && defaultViewport.zoom > 0) {
      api.setState({ transform: [defaultViewport.x, defaultViewport.y, defaultViewport.zoom] })
    }
  }, [api, defaultViewport])

  // 同步节点/节点查找表到 store。
  useLayoutEffect(() => {
    api.setState({ nodes, nodeLookup })
  }, [api, nodes, nodeLookup])

  // domNode / 视口尺寸同步：尺寸由 ResizeObserver 回调给出，commit 阶段不读布局。
  useLayoutEffect(() => {
    const el = rootRef.current
    if (!el) return
    api.setState({ domNode: el })
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (!entry) return
      api.setState({ width: entry.contentRect.width, height: entry.contentRect.height })
    })
    observer.observe(el)
    return () => {
      observer.disconnect()
      if (api.getState().domNode === el) api.setState({ domNode: null })
    }
  }, [api])

  // 订阅 transform 变化，派发 onMove / onMoveEnd（替代 xyflow panZoom 事件）。
  useEffect(() => {
    let previous = api.getState().transform
    let endTimer: number | null = null
    const unsubscribe = api.subscribe((state) => {
      const next = state.transform
      if (next === previous || sameTransform(next, previous)) return
      previous = next
      const viewport: Viewport = { x: next[0], y: next[1], zoom: next[2] }
      handlersRef.current.onMove?.(null, viewport)
      if (endTimer !== null) window.clearTimeout(endTimer)
      endTimer = window.setTimeout(() => {
        endTimer = null
        handlersRef.current.onMoveEnd?.(null, viewport)
      }, 80)
    })
    return () => {
      unsubscribe()
      if (endTimer !== null) window.clearTimeout(endTimer)
    }
  }, [api, handlersRef])

  useEffect(() => () => {
    dragCleanupRef.current?.()
    connectionCleanupRef.current?.()
  }, [])

  const beginNodeDrag = useCallback((event: ReactPointerEvent, node: Node) => {
    if (!nodesDraggable || event.button !== 0) return
    const target = event.target instanceof Element ? event.target : null
    if (target?.closest('input,textarea,select,button,a,[contenteditable="true"],[contenteditable=""],.nodrag,.react-flow__handle,.react-flow__resize-control,[data-tm-no-drag]')) return
    const startClient = { x: event.clientX, y: event.clientY }
    const startWorld = screenToWorld(event.clientX, event.clientY)
    const pointerId = event.pointerId

    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return
      const dx = moveEvent.clientX - startClient.x
      const dy = moveEvent.clientY - startClient.y
      if (!dragState.started) {
        if (Math.hypot(dx, dy) < 3) return
        dragState.started = true
        // 多选拖拽必须按全图选中集移动：窗口外但已选中的节点也要跟着走，
        // 不能只看当前挂载的池窗口 nodes 子集（否则选区会被窗口边界剪切）。
        const liveNodes = handlersRef.current.allNodes ?? api.getState().nodes
        const selected = liveNodes.filter((item) => item.selected === true)
        const chosen = selected.some((item) => item.id === node.id)
          ? selected
          : [liveNodes.find((item) => item.id === node.id) ?? node]
        dragState.targets = chosen.map((item) => ({
          id: item.id,
          x: item.position?.x ?? 0,
          y: item.position?.y ?? 0,
        }))
        setDraggingIds(new Set(dragState.targets.map((item) => item.id)))
        handlersRef.current.onNodeDragStart?.(event, node, chosen)
      }
      const current = screenToWorld(moveEvent.clientX, moveEvent.clientY)
      const worldDx = current.x - startWorld.x
      const worldDy = current.y - startWorld.y
      dragState.lastTargets = dragState.targets.map((item) => ({
        id: item.id,
        x: item.x + worldDx,
        y: item.y + worldDy,
      }))
      handlersRef.current.onNodesChange?.(dragState.lastTargets.map((item) => ({
        id: item.id,
        type: 'position',
        position: { x: item.x, y: item.y },
        dragging: true,
      })) as NodeChange[])
    }
    const onUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== pointerId) return
      dragState.cleanup()
      if (!dragState.started) return
      // 松手只结束拖拽，不再用 pointerup 的坐标重算位置：自动滚的一帧可能刚好
      // 尚未同步到视觉视口，重算会把节点多推一格再吸附，松手时出现可见跳变。
      const finalTargets = dragState.lastTargets.length ? dragState.lastTargets : dragState.targets
      handlersRef.current.onNodesChange?.(finalTargets.map((item) => ({
        id: item.id,
        type: 'position',
        position: { x: item.x, y: item.y },
        dragging: false,
      })) as NodeChange[])
      handlersRef.current.onNodeDragStop?.(
        upEvent,
        node,
        (handlersRef.current.allNodes ?? api.getState().nodes).filter((item) => item.id === node.id || item.selected),
      )
      suppressClickUntilRef.current = performance.now() + 120
      setDraggingIds(new Set())
    }
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      dragCleanupRef.current = null
    }
    dragCleanupRef.current?.()
    const dragState: DragState = {
      pointerId,
      nodeId: node.id,
      startClient,
      startWorld,
      started: false,
      targets: [],
      lastTargets: [],
      cleanup,
    }
    dragCleanupRef.current = cleanup
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }, [api, handlersRef, nodesDraggable, screenToWorld, suppressClickUntilRef])

  const startConnection = useCallback((nodeId: string, event: ReactPointerEvent) => {
    const handlers = handlersRef.current
    if (!handlers.nodesConnectable) return
    handlers.onConnectStart?.(event, { nodeId, handleId: null, handleType: 'source' })
    const handleEl = event.currentTarget as HTMLElement
    const rect = handleEl.getBoundingClientRect()
    const from = screenToWorld(rect.left + rect.width / 2, rect.top + rect.height / 2)
    const pointerId = event.pointerId
    let current: ConnectionState = {
      sourceId: nodeId,
      fromX: from.x,
      fromY: from.y,
      toX: from.x,
      toY: from.y,
    }
    setConnection(current)
    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return
      const p = screenToWorld(moveEvent.clientX, moveEvent.clientY)
      current = { ...current, toX: p.x, toY: p.y }
      setConnection(current)
    }
    const resolveTargetHandle = (upEvent: PointerEvent): { nodeId: string; handleId: string | null } | null => {
      if (!handlers.nodesConnectable) return null
      if (upEvent.type === 'pointercancel') return null
      const element = document.elementFromPoint(upEvent.clientX, upEvent.clientY)
      const handleEl = element instanceof Element
        ? element.closest<HTMLElement>('.react-flow__handle.target')
        : null
      if (!handleEl
        || !handleEl.classList.contains('connectable')
        || !handleEl.classList.contains('connectableend')) return null
      const targetNodeId = handleEl.getAttribute('data-nodeid')
      if (!targetNodeId || targetNodeId === nodeId) return null
      const targetHandleId = handleEl.getAttribute('data-handleid')
      return { nodeId: targetNodeId, handleId: targetHandleId || null }
    }
    const onUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== pointerId) return
      const target = resolveTargetHandle(upEvent)
      cleanup()
      setConnection(null)
      if (target) {
        // 命中可连接目标 Handle：按 React Flow 语义先派发 onConnect 再收尾；
        // isValid=true 让 onConnectEnd 只回填落点、不再重复合成连线。
        handlers.onConnect?.({
          source: nodeId,
          target: target.nodeId,
          sourceHandle: null,
          targetHandle: target.handleId,
        })
        handlers.onConnectEnd?.(upEvent, { isValid: true } as FinalConnectionState)
        return
      }
      handlers.onConnectEnd?.(upEvent, { isValid: false } as FinalConnectionState)
    }
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      connectionCleanupRef.current = null
    }
    connectionCleanupRef.current?.()
    connectionCleanupRef.current = cleanup
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }, [handlersRef, screenToWorld])

  useLayoutEffect(() => {
    startConnectionRef.current = startConnection
    return () => {
      if (startConnectionRef.current === startConnection) startConnectionRef.current = null
    }
  }, [startConnection, startConnectionRef])

  const syncNodeChangeRef = ctx.syncNodeChangeRef
  const syncNodeChange = useCallback((nodeId: string, updates: Partial<Node>, dragging?: boolean) => {
    const live = api.getState().nodeLookup.get(nodeId)
    const position = updates.position ?? live?.position ?? { x: 0, y: 0 }
    const size = { width: updates.width ?? live?.width ?? 0, height: updates.height ?? live?.height ?? 0 }
    const changes: NodeChange[] = []
    if (updates.position) {
      changes.push({ id: nodeId, type: 'position', position, dragging: dragging === true } as NodeChange)
    }
    if (updates.width !== undefined || updates.height !== undefined) {
      changes.push({
        id: nodeId,
        type: 'dimensions',
        dimensions: size,
        resizing: dragging === true,
        origin: 'manual',
      } as NodeChange)
    }
    if (changes.length) handlersRef.current.onNodesChange?.(changes)
  }, [api, handlersRef])
  useLayoutEffect(() => {
    syncNodeChangeRef.current = syncNodeChange
  })

  useLayoutEffect(() => {
    const vp = viewportRef.current
    if (!vp) return
    const t = api.getState().transform
    vp.style.transform = 'translate(' + t[0] + 'px,' + t[1] + 'px) scale(' + t[2] + ')'
  }, [api])

  const width = useStore((state) => state.width)
  const height = useStore((state) => state.height)
  const ConnectionLine: NativeConnectionLineComponent | null = connectionLineComponent ?? null

  return (
    <div
      ref={rootRef}
      className={['react-flow', className].filter(Boolean).join(' ')}
      style={{
        width: '100%',
        height: '100%',
        background: 'var(--color-canvas-bg)',
        // 与 React Flow wrapperStyle 对齐：根节点必须建立 z-index:0 层的层叠上下文
        // 并裁掉溢出，否则负 z-index 的网格背景会落到根背景后面而整张不可见。
        overflow: 'hidden',
        position: 'relative',
        zIndex: 0,
        ...style,
      }}
      data-testid="rf__wrapper"
      role="application"
      id={id}
    >
      <div className="react-flow__renderer" style={{ position: 'absolute', width: '100%', height: '100%', top: 0, left: 0 }}>
        <div
          className="react-flow__pane"
          style={{ position: 'absolute', width: '100%', height: '100%', top: 0, left: 0 }}
          onClick={(event) => {
            if (performance.now() < suppressClickUntilRef.current) return
            if (event.target === event.currentTarget) handlersRef.current.onPaneClick?.(event)
          }}
          onContextMenu={(event) => {
            if (event.target === event.currentTarget) handlersRef.current.onPaneContextMenu?.(event)
          }}
        >
          <div
            ref={viewportRef}
            className="react-flow__viewport xyflow__viewport react-flow__container"
          >
            <div className="react-flow__edges" />
            {connection && ConnectionLine && (
              <svg
                className="react-flow__connectionline"
                width={width}
                height={height}
                style={{ width, height, top: 0, left: 0 }}
              >
                <g className="react-flow__connection">
                  <ConnectionLine
                    fromX={connection.fromX}
                    fromY={connection.fromY}
                    toX={connection.toX}
                    toY={connection.toY}
                    fromNode={api.getState().nodes.find((item) => item.id === connection.sourceId)}
                    connectionLineStyle={undefined}
                  />
                </g>
              </svg>
            )}
            <div className="react-flow__edgelabel-renderer" />
            <div className="react-flow__nodes" style={{ position: 'absolute', width: '100%', height: '100%', top: 0, left: 0 }}>
              {nodes.map((node) => {
                const { width: nodeWidth, height: nodeHeight } = readNodeSize(node)
                const NodeComponent = nodeTypes?.[node.type ?? 'default']
                const isDragging = draggingIds.has(node.id)
                if (!NodeComponent) return null
                return (
                  <div
                    key={node.id}
                    className={[
                      'react-flow__node',
                      `react-flow__node-${node.type ?? 'default'}`,
                      'nopan',
                      'selectable',
                      nodesDraggable ? 'draggable' : '',
                      node.selected ? 'selected' : '',
                      isDragging ? 'dragging' : '',
                    ].filter(Boolean).join(' ')}
                    data-id={node.id}
                    data-testid={`rf__node-${node.id}`}
                    tabIndex={0}
                    role="group"
                    aria-roledescription="node"
                    style={{
                      position: 'absolute',
                      left: 0,
                      top: 0,
                      width: nodeWidth,
                      height: nodeHeight,
                      transform: `translate(${node.position?.x ?? 0}px, ${node.position?.y ?? 0}px)`,
                      zIndex: node.selected && elevateNodesOnSelect ? 1000 : 0,
                    }}
                    onPointerDown={(event) => beginNodeDrag(event, node)}
                    onClick={(event) => {
                      if (performance.now() < suppressClickUntilRef.current) return
                      handlersRef.current.onNodeClick?.(event, node)
                    }}
                    onContextMenu={(event) => {
                      handlersRef.current.onNodeContextMenu?.(event, node)
                    }}
                  >
                    <NodeIdContext.Provider value={node.id}>
                      <NodeComponent
                        id={node.id}
                        data={node.data}
                        selected={node.selected === true}
                        dragging={isDragging}
                        width={nodeWidth}
                        height={nodeHeight}
                        type={node.type}
                        hiddenBorderSides={nodeBorderHiddenSides?.get(node.id)}
                      />
                    </NodeIdContext.Provider>
                  </div>
                )
              })}
            </div>
            <div className="react-flow__viewport-portal" />
          </div>
        </div>
      </div>
      {children}
    </div>
  )
})

export default NativeFlow

export function Panel({
  position = 'top-left',
  className,
  children,
  style,
}: {
  position?: string
  className?: string
  children?: ReactNode
  style?: CSSProperties
}) {
  const classes = ['react-flow__panel', className, ...position.split('-')].filter(Boolean).join(' ')
  return <div className={classes} style={style}>{children}</div>
}

export const Position = {
  Left: 'left',
  Top: 'top',
  Right: 'right',
  Bottom: 'bottom',
} as const

export type PositionValue = typeof Position[keyof typeof Position]

export interface NativeHandleProps {
  type: 'source' | 'target'
  position: PositionValue
  isConnectable?: boolean
  isConnectableStart?: boolean
  isConnectableEnd?: boolean
  className?: string
  style?: CSSProperties
  children?: ReactNode
}

export const Handle = memo(function Handle({
  type,
  position,
  isConnectable = true,
  isConnectableStart = true,
  isConnectableEnd = true,
  className,
  style,
  children,
}: NativeHandleProps) {
  const nodeId = useContext(NodeIdContext)
  const ctx = useContext(NativeFlowContext)
  if (!nodeId || !ctx) return null
  const isTarget = type === 'target'
  const classes = [
    'react-flow__handle',
    `react-flow__handle-${position}`,
    'nodrag',
    'nopan',
    className,
    isTarget ? 'target' : 'source',
    isConnectable ? 'connectable' : '',
    isConnectableStart ? 'connectablestart' : '',
    isConnectableEnd ? 'connectableend' : '',
    isConnectable && !isTarget ? 'connectionindicator' : '',
  ].filter(Boolean).join(' ')
  return (
    <div
      data-handleid=""
      data-nodeid={nodeId}
      data-handlepos={position}
      data-id={`${ctx.tabId}-${nodeId}--${type}`}
      className={classes}
      style={style}
      onPointerDown={(event) => {
        if (type !== 'source' || !isConnectable || !isConnectableStart) return
        event.stopPropagation()
        ctx.startConnectionRef.current?.(nodeId, event)
      }}
    >
      {children}
    </div>
  )
})

interface ResizerParams {
  x: number
  y: number
  width: number
  height: number
}

export interface NodeResizerProps {
  isVisible?: boolean
  minWidth?: number
  minHeight?: number
  maxWidth?: number
  maxHeight?: number
  keepAspectRatio?: boolean
  handleClassName?: string
  handleStyle?: CSSProperties
  onResizeStart?: (event: unknown, params: ResizerParams) => void
  onResize?: (event: unknown, params: ResizerParams) => void
  onResizeEnd?: (event: unknown, params: ResizerParams) => void
}

/** 有意只保留四角 resize 手柄：不渲染四边控制条（容器四边手势归外框移动层）。 */
const RESIZE_CORNERS = [
  { key: 'top-left', dirs: ['top', 'left'], sx: -1, sy: -1 },
  { key: 'top-right', dirs: ['top', 'right'], sx: 1, sy: -1 },
  { key: 'bottom-left', dirs: ['bottom', 'left'], sx: -1, sy: 1 },
  { key: 'bottom-right', dirs: ['bottom', 'right'], sx: 1, sy: 1 },
] as const

export const NodeResizer = memo(function NodeResizer({
  isVisible = true,
  minWidth = 10,
  minHeight = 10,
  maxWidth = Number.MAX_VALUE,
  maxHeight = Number.MAX_VALUE,
  keepAspectRatio = false,
  handleClassName,
  handleStyle,
  onResizeStart,
  onResize,
  onResizeEnd,
}: NodeResizerProps) {
  const nodeId = useContext(NodeIdContext)
  const ctx = useContext(NativeFlowContext)
  if (!isVisible || !nodeId || !ctx) return null

  const beginResize = (event: ReactPointerEvent, corner: typeof RESIZE_CORNERS[number]) => {
    event.stopPropagation()
    event.preventDefault()
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // 合成事件 / 老环境不支持指针捕获时退回 window 监听。
    }
    const state = ctx.api.getState()
    const node = state.nodeLookup.get(nodeId)
    if (!node) return
    const startX = node.position?.x ?? 0
    const startY = node.position?.y ?? 0
    const startW = node.width ?? node.measured?.width ?? 120
    const startH = node.height ?? node.measured?.height ?? 48
    const domNode = state.domNode
    if (!domNode) return
    const rect = domNode.getBoundingClientRect()
    const vp = getVisualViewport(ctx.tabId)
    const useVisual = vp.width > 0 && vp.height > 0 && Number.isFinite(vp.zoom) && vp.zoom > 0
    const [tx, ty, zoom] = useVisual ? [vp.x, vp.y, vp.zoom] : state.transform
    const pointerToWorld = (clientX: number, clientY: number) => ({
      x: (clientX - rect.left - tx) / zoom,
      y: (clientY - rect.top - ty) / zoom,
    })
    const startWorld = pointerToWorld(event.clientX, event.clientY)
    const pointerId = event.pointerId
    let last = { x: startX, y: startY, width: startW, height: startH }
    let moved = false
    const emit = (resizing: boolean) => {
      ctx.syncNodeChangeRef.current?.(nodeId, {
        position: { x: last.x, y: last.y },
        width: last.width,
        height: last.height,
      }, resizing)
    }
    onResizeStart?.(event, { ...last })
    emit(true)

    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return
      const currentState = ctx.api.getState()
      const dom = currentState.domNode
      if (!dom) return
      const r = dom.getBoundingClientRect()
      const vpNow = getVisualViewport(ctx.tabId)
      const useNow = vpNow.width > 0 && vpNow.height > 0 && Number.isFinite(vpNow.zoom) && vpNow.zoom > 0
      const [cx, cy, cz] = useNow ? [vpNow.x, vpNow.y, vpNow.zoom] : currentState.transform
      const currentWorld = {
        x: (moveEvent.clientX - r.left - cx) / cz,
        y: (moveEvent.clientY - r.top - cy) / cz,
      }
      const dx = currentWorld.x - startWorld.x
      const dy = currentWorld.y - startWorld.y
      let width = corner.sx > 0 ? startW + dx : startW - dx
      let height = corner.sy > 0 ? startH + dy : startH - dy
      width = Math.min(maxWidth, Math.max(minWidth, width))
      height = Math.min(maxHeight, Math.max(minHeight, height))
      if (keepAspectRatio && startW > 0 && startH > 0) {
        const ratio = startW / startH
        if (Math.abs(dx) >= Math.abs(dy)) height = Math.max(minHeight, width / ratio)
        else width = Math.max(minWidth, height * ratio)
        width = Math.min(maxWidth, width)
        height = Math.min(maxHeight, height)
      }
      let x = startX
      let y = startY
      if (corner.sx < 0) x = startX + (startW - width)
      if (corner.sy < 0) y = startY + (startH - height)
      last = { x, y, width, height }
      moved = moved || Math.abs(width - startW) > 0.5 || Math.abs(height - startH) > 0.5
        || Math.abs(x - startX) > 0.5 || Math.abs(y - startY) > 0.5
      onResize?.(moveEvent, { ...last })
      emit(true)
    }
    const onUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== pointerId) return
      cleanup()
      if (moved) ctx.suppressClickUntilRef.current = performance.now() + 150
      onResizeEnd?.(upEvent, { ...last })
      emit(false)
    }
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  return (
    <>
      {RESIZE_CORNERS.map((corner) => (
        <div
          key={corner.key}
          className={[
            'react-flow__resize-control',
            'nodrag',
            'handle',
            ...corner.dirs,
            handleClassName ?? '',
          ].filter(Boolean).join(' ')}
          data-resize-control={corner.key}
          style={handleStyle}
          onPointerDown={(event) => beginResize(event, corner)}
        />
      ))}
    </>
  )
})

export { NativeFlow as ReactFlow }
