/**
 * 连线批量绘制层（2026-12-25，远景聚合 path 版）。
 *
 * 所有可见连线收进**一个** `<svg>`（portal 到 `.react-flow__edges`），按画布细节档位分两条路径：
 *  - 近景档 L0（canvasDetailTier === 0）：每条边一个 `<g>` + `FloatingEdge`（关系名 / 锚点 /
 *    弯曲手柄 / 工具栏等中点浮层完整保留）；
 *  - 远景档 L1/L2：不挂中点浮层，也不建逐边 DOM，而是按（样式 + 箭头 + 选中/动画 + 世界分桶）
 *    把池窗口内所有边合并成少量聚合 `<path>`，平移期间零 DOM 改动；事件用坐标命中测试 +
 *    `domNode` 捕获委托处理。
 * 边集合由画布可见性窗口统一驱动：
 *  - 节点窗口与边窗口解耦：节点按池窗口挂载，边按更紧的可见窗口同步换批；
 *  - 聚合模式覆盖池窗口内全部边，命中测试只用可见窗口 queryRect 内的边；
 *  - 批内边节点引用随项下发，FloatingEdge 不再逐条订阅 xyflow store。
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, type CSSProperties } from 'react'
import type { Edge, InternalNode } from '@xyflow/react'
import { useNativeFlowContext, useReactFlow, useStore, type NativeFlowState } from '../native/nativeFlow'
import { shallow } from 'zustand/shallow'
import type { KnowledgeEdge } from '../../../../types'
import { useGraphUiStore } from '../../../../stores/graphUiStore'
import { CanvasEdgesPortal } from '../components/CanvasLayerPortals'
import type { CanvasVisibilityRect } from '../model/useCanvasVisibilityWindow'
import FloatingEdge, { resolveSimpleEdgeGeometry } from './FloatingEdge'

const EMPTY_VISIBLE_EDGES: EdgeRenderItem[] = []
/**
 * 远景聚合 path 的世界分桶大小：单条巨型 path 的包围盒覆盖整张图，会让 Skia
 * 每帧无法按视口裁剪、整条重栅格化；分桶后离屏桶能被外层裁剪跳过。
 */
const MERGED_EDGE_TILE_SIZE = 400

interface MergedEdgeGroup {
  key: string
  d: string
  style: CSSProperties | undefined
  markerStart: string | undefined
  markerEnd: string | undefined
  selected: boolean
  animated: boolean
  className: string
}

let edgeHitContext: CanvasRenderingContext2D | null = null
function getEdgeHitContext(): CanvasRenderingContext2D | null {
  if (edgeHitContext) return edgeHitContext
  if (typeof document === 'undefined') return null
  edgeHitContext = document.createElement('canvas').getContext('2d')
  return edgeHitContext
}

interface EdgeCandidate extends CanvasVisibilityRect {
  edge: KnowledgeEdge
  sourceNode: InternalNode
  targetNode: InternalNode
}

/** 传给 FloatingEdge 的静态几何项：边组件不再逐条订阅 xyflow store。 */
export interface EdgeRenderItem {
  edge: KnowledgeEdge
  sourceNode: InternalNode
  targetNode: InternalNode
}

interface EdgeVisibilityCache {
  edges: readonly KnowledgeEdge[]
  nodeLookup: NativeFlowState['nodeLookup']
  nodes: NativeFlowState['nodes']
  queryRect: CanvasVisibilityRect
  visible: EdgeRenderItem[]
}

/** 节点外包盒（口径同 xyflow system 的 nodeToBox：measured → width → initialWidth） */
function getNodeBox(node: InternalNode) {
  const position = node.internals.positionAbsolute
  return {
    x: position.x,
    y: position.y,
    x2: position.x + (node.measured?.width ?? node.width ?? node.initialWidth ?? 0),
    y2: position.y + (node.measured?.height ?? node.height ?? node.initialHeight ?? 0),
  }
}

function candidateIntersects(candidate: EdgeCandidate, rect: CanvasVisibilityRect): boolean {
  const overlapX = Math.max(0, Math.min(candidate.right, rect.right) - Math.max(candidate.left, rect.left))
  const overlapY = Math.max(0, Math.min(candidate.bottom, rect.bottom) - Math.max(candidate.top, rect.top))
  return Math.ceil(overlapX * overlapY) > 0
}

/** 边包围盒（两端节点盒并集，世界坐标），与可见性裁剪同口径。 */
function getEdgeBox(sourceNode: InternalNode, targetNode: InternalNode): CanvasVisibilityRect {
  const sourceBox = getNodeBox(sourceNode)
  const targetBox = getNodeBox(targetNode)
  const left = Math.min(sourceBox.x, targetBox.x)
  const top = Math.min(sourceBox.y, targetBox.y)
  let right = Math.max(sourceBox.x2, targetBox.x2)
  let bottom = Math.max(sourceBox.y2, targetBox.y2)
  if (left === right) right += 1
  if (top === bottom) bottom += 1
  return { left, top, right, bottom }
}

function collectEdgesInRect(
  state: NativeFlowState,
  edges: readonly KnowledgeEdge[],
  queryRect: CanvasVisibilityRect,
): EdgeRenderItem[] {
  const visible: EdgeRenderItem[] = []
  for (const edge of edges) {
    if (edge.hidden) continue
    const sourceNode = state.nodeLookup.get(edge.source)
    const targetNode = state.nodeLookup.get(edge.target)
    if (!sourceNode || !targetNode) continue
    const box = getEdgeBox(sourceNode, targetNode)
    const candidate: EdgeCandidate = { edge, sourceNode, targetNode, ...box }
    if (candidateIntersects(candidate, queryRect)) {
      visible.push({ edge, sourceNode, targetNode })
    }
  }
  return visible
}

/**
 * 兼容旧导出：按给定 state 视口矩形精确筛选（不依赖可见性窗口）。
 * 批量层实际走 window queryRect，避免每帧随 transform 重算边集合。
 */
export function selectVisibleEdges(
  state: NativeFlowState,
  edges: readonly KnowledgeEdge[],
): KnowledgeEdge[] {
  if (!state.width || !state.height) return []
  const [translateX, translateY, zoom] = state.transform
  if (!Number.isFinite(zoom) || zoom <= 0) return []
  const left = -translateX / zoom
  const top = -translateY / zoom
  const viewRect: CanvasVisibilityRect = {
    left,
    top,
    right: left + state.width / zoom,
    bottom: top + state.height / zoom,
  }
  return collectEdgesInRect(state, edges, viewRect).map((item) => item.edge)
}

/** 复刻 EdgeWrapper 的 `<g>` 类名契约：CSS 虚线动画 / 选中态 / pointer-events 都靠它 */
function edgeGroupClassName(edge: KnowledgeEdge): string {
  const classes = [
    'react-flow__edge',
    `react-flow__edge-${edge.type ?? 'default'}`,
    'nopan',
    'selectable',
  ]
  if (edge.className) classes.push(edge.className)
  if (edge.data?.selected === true) classes.push('selected')
  if (edge.animated) classes.push('animated')
  return classes.join(' ')
}

export interface CanvasEdgesLayerProps {
  edges: readonly KnowledgeEdge[]
  queryRect: CanvasVisibilityRect | null
  onEdgeClick: (event: React.MouseEvent, edge: Edge) => void
  onEdgeDoubleClick: (event: React.MouseEvent, edge: Edge) => void
  onEdgeContextMenu: (event: React.MouseEvent, edge: Edge) => void
}

export default memo(function CanvasEdgesLayer({
  edges,
  queryRect,
  onEdgeClick,
  onEdgeDoubleClick,
  onEdgeContextMenu,
}: CanvasEdgesLayerProps) {
  // queryRect 由可见性窗口批量更新；同一窗口内 xyflow store 的 transform 更新
  // 直接返回缓存数组，不遍历边、不触发重渲染。
  const cacheRef = useRef<EdgeVisibilityCache | null>(null)
  const selector = useCallback(
    (state: NativeFlowState) => {
      if (!queryRect) return EMPTY_VISIBLE_EDGES
      const cache = cacheRef.current
      if (cache
        && cache.edges === edges
        && cache.nodeLookup === state.nodeLookup
        && cache.nodes === state.nodes
        && cache.queryRect === queryRect) {
        return cache.visible
      }
      const visible = collectEdgesInRect(state, edges, queryRect)
      cacheRef.current = {
        edges,
        nodeLookup: state.nodeLookup,
        nodes: state.nodes,
        queryRect,
        visible,
      }
      return visible
    },
    [edges, queryRect],
  )
  const visibleEdges = useStore(selector, shallow)
  const domNode = useStore((state) => state.domNode)
  const nodeLookup = useStore((state) => state.nodeLookup)
  const { suppressClickUntilRef } = useNativeFlowContext()
  const flow = useReactFlow()
  // 远景档（L1/L2）边不挂中点浮层，走聚合 path；近景（L0）才走完整 FloatingEdge。
  const canvasDetailTier = useGraphUiStore((s) => s.canvasDetailTier)
  const mergedMode = canvasDetailTier !== 0
  const visibleEdgesRef = useRef<EdgeRenderItem[]>([])

  /**
   * 大批量远景：按样式把**池窗口内全部**边合并成聚合 path（d 拼接），一次挂载、平移零改动。
   * 节点池换批导致 nodeLookup 变化时才重建（80 帧平移里通常 1~2 次），
   * 不再每隔几帧换边一批 DOM，也就没有成片的边卸载 / 重建与 Layerize 尖峰。
   */
  const mergedGroups = useMemo<MergedEdgeGroup[] | null>(() => {
    if (!mergedMode) return null
    const groups = new Map<string, {
      style: CSSProperties | undefined
      markerStart: string | undefined
      markerEnd: string | undefined
      selected: boolean
      animated: boolean
      className: string
      parts: string[]
    }>()
    for (const edge of edges) {
      if (edge.hidden) continue
      const sourceNode = nodeLookup.get(edge.source)
      const targetNode = nodeLookup.get(edge.target)
      if (!sourceNode || !targetNode) continue
      const geometry = resolveSimpleEdgeGeometry(edge.data, edge.style, sourceNode, targetNode)
      const style = edge.style as CSSProperties | undefined
      const selected = edge.data?.selected === true
      const animated = edge.animated === true
      const className = edge.className ?? ''
      // 按源节点所在世界网格分桶：单条巨型 path 的包围盒覆盖整张图，会让 Skia
      // 每帧无法按视口裁剪、整条重栅格化；分桶后离屏桶能被外层裁剪跳过。
      const sourcePos = sourceNode.internals?.positionAbsolute ?? sourceNode.position ?? { x: 0, y: 0 }
      const tileX = Math.floor(sourcePos.x / MERGED_EDGE_TILE_SIZE)
      const tileY = Math.floor(sourcePos.y / MERGED_EDGE_TILE_SIZE)
      const key = `${style ? JSON.stringify(style) : ''}|${className}|${geometry.markerStart ?? ''}|${geometry.markerEnd ?? ''}|${selected ? 1 : 0}|${animated ? 1 : 0}|${tileX}|${tileY}`
      let group = groups.get(key)
      if (!group) {
        group = {
          style,
          markerStart: geometry.markerStart,
          markerEnd: geometry.markerEnd,
          selected,
          animated,
          className,
          parts: [],
        }
        groups.set(key, group)
      }
      group.parts.push(geometry.edgePath)
    }
    return [...groups.entries()].map(([key, group]) => ({
      key,
      d: group.parts.join(' '),
      style: group.style,
      markerStart: group.markerStart,
      markerEnd: group.markerEnd,
      selected: group.selected,
      animated: group.animated,
      className: group.className,
    }))
  }, [edges, mergedMode, nodeLookup])

  useLayoutEffect(() => {
    visibleEdgesRef.current = visibleEdges
  }, [visibleEdges])

  const hitTestEdge = useCallback((clientX: number, clientY: number): KnowledgeEdge | null => {
    const items = visibleEdgesRef.current
    if (items.length === 0) return null
    const world = flow.screenToFlowPosition({ x: clientX, y: clientY }, { snapToGrid: false })
    const zoom = flow.getZoom() || 1
    const tolerance = 8 / zoom
    const ctx = getEdgeHitContext()
    if (!ctx) return null
    ctx.lineJoin = 'round'
    ctx.lineCap = 'round'
    for (const { edge, sourceNode, targetNode } of items) {
      const geometry = resolveSimpleEdgeGeometry(edge.data, edge.style, sourceNode, targetNode)
      const rawWidth = Number((edge.style as CSSProperties | undefined)?.strokeWidth ?? 1.2)
      const baseWidth = Number.isFinite(rawWidth) ? rawWidth : 1.2
      ctx.lineWidth = Math.max(baseWidth + tolerance * 2, tolerance * 2)
      if (ctx.isPointInStroke(new Path2D(geometry.edgePath), world.x, world.y)) return edge
    }
    return null
  }, [flow])

  useEffect(() => {
    if (!mergedMode || !domNode) return
    const resolve = (event: MouseEvent) => {
      const target = event.target
      if (target instanceof Element
        && target.closest('.react-flow__node,.react-flow__panel,.react-flow__resize-control,.react-flow__handle,[data-tm-group-frames],button,input,textarea,select,a')) {
        return null
      }
      return hitTestEdge(event.clientX, event.clientY)
    }
    const onClick = (event: MouseEvent) => {
      if (event.button !== 0) return
      // 节点拖拽 / NodeResizer 结束后的抑制窗口：松手恰好压在边上不误选连线。
      if (performance.now() < suppressClickUntilRef.current) return
      const edge = resolve(event)
      if (!edge) return
      event.stopPropagation()
      event.preventDefault()
      onEdgeClick(event as unknown as React.MouseEvent, edge as unknown as Edge)
    }
    const onDoubleClick = (event: MouseEvent) => {
      if (performance.now() < suppressClickUntilRef.current) return
      const edge = resolve(event)
      if (!edge) return
      event.stopPropagation()
      event.preventDefault()
      onEdgeDoubleClick(event as unknown as React.MouseEvent, edge as unknown as Edge)
    }
    const onContextMenu = (event: MouseEvent) => {
      const edge = resolve(event)
      if (!edge) return
      event.stopPropagation()
      event.preventDefault()
      onEdgeContextMenu(event as unknown as React.MouseEvent, edge as unknown as Edge)
    }
    domNode.addEventListener('click', onClick, true)
    domNode.addEventListener('dblclick', onDoubleClick, true)
    domNode.addEventListener('contextmenu', onContextMenu, true)
    return () => {
      domNode.removeEventListener('click', onClick, true)
      domNode.removeEventListener('dblclick', onDoubleClick, true)
      domNode.removeEventListener('contextmenu', onContextMenu, true)
    }
  }, [mergedMode, domNode, hitTestEdge, onEdgeClick, onEdgeDoubleClick, onEdgeContextMenu, suppressClickUntilRef])

  if (visibleEdges.length === 0 && (!mergedGroups || mergedGroups.length === 0)) return null

  return (
    <CanvasEdgesPortal>
      {/* 根 svg 由 xyflow CSS 统一设为 absolute / overflow:visible / pointer-events:none；
          近景命中只发生在每条边 `<g>` 的描边上，远景由 domNode 捕获委托按坐标判定。 */}
      <svg className="tm-canvas-edges-svg">
        {mergedGroups ? mergedGroups.map((group) => (
          <path
            key={group.key}
            className={[
              'react-flow__edge-path',
              'tm-canvas-merged-edge',
              group.selected ? 'selected' : '',
              group.animated ? 'animated' : '',
              group.className,
            ].filter(Boolean).join(' ')}
            d={group.d}
            fill="none"
            style={group.style}
            markerStart={group.markerStart}
            markerEnd={group.markerEnd}
          />
        )) : visibleEdges.map(({ edge, sourceNode, targetNode }) => {
          // 三个事件入口沿用 Edge 类型（画布层历史上一直按 Edge 传递）
          const reactFlowEdge = edge as unknown as Edge
          return (
            <g
              key={edge.id}
              className={edgeGroupClassName(edge)}
              data-id={edge.id}
              data-testid={`rf__edge-${edge.id}`}
              role="img"
              aria-roledescription="edge"
              aria-label={`Edge from ${edge.source} to ${edge.target}`}
              onClick={(event) => onEdgeClick(event, reactFlowEdge)}
              onDoubleClick={(event) => onEdgeDoubleClick(event, reactFlowEdge)}
              onContextMenu={(event) => onEdgeContextMenu(event, reactFlowEdge)}
            >
              <FloatingEdge
                id={edge.id}
                source={edge.source}
                target={edge.target}
                style={edge.style}
                data={edge.data}
                sourceNode={sourceNode}
                targetNode={targetNode}
              />
            </g>
          )
        })}
      </svg>
    </CanvasEdgesPortal>
  )
})
