/**
 * 连线批量绘制层（2026-12-19）。
 *
 * 【为什么不再走 xyflow 的 EdgeRenderer】
 * xyflow 为每条可见边挂一个 EdgeWrapper：独立一个 `<svg style={{ zIndex }}>` 根
 * （各自建立层叠上下文 / 绘制层）、`<g>`、两个 `<path>`，外加每边 2 个 store 订阅
 * 与若干事件包装。5000 节点 / 4999 边、30% 缩放下只挂约 650 条边，但 650 个独立
 * svg 仍让 Chromium 每次镜头更新都要重算几百个绘制层 —— 这是远景拖动掉帧余下的
 * 主成本（无正文裸卡片夹具上 detail 预算已无法再降）。
 *
 * 这里把整张图的可见连线收进**一个** `<svg>`，每条边只剩一个 `<g>` + 两个
 * `<path>`（几何 / 样式 / 浮层仍由 FloatingEdge 渲染，逐像素不变）：
 *  - 单根 svg 只有一个绘制层，所有边共享同一层；
 *  - 不再把 edges 交给 ReactFlow（传空数组）：xyflow 的 EdgeWrapper / 每边 svg
 *    包装 / 每边订阅与事件包装全部消失；
 *  - 可见性裁剪按 xyflow 同一口径（isEdgeVisible）自己实现，避免全量挂 4999 条；
 *  - 点击 / 双击 / 右键直接落到 `<g>` 上，复用画布既有的三个处理入口。
 *
 * 宿主是 `.react-flow__edges`（CanvasEdgesPortal）：仍在节点层下方，层级不变；
 * 事件沿组件树冒泡到 GraphCanvas，与改造前一致。
 */
import { memo, useCallback, useRef } from 'react'
import { useStore, type Edge, type InternalNode, type ReactFlowState } from '@xyflow/react'
import { shallow } from 'zustand/shallow'
import type { KnowledgeEdge } from '../../../../types'
import { CanvasEdgesPortal } from '../components/CanvasLayerPortals'
import FloatingEdge from './FloatingEdge'

const EMPTY_VISIBLE_EDGES: KnowledgeEdge[] = []
const EDGE_VISIBILITY_OVERSCAN_RATIO = 0.25

interface EdgeWorldRect {
  left: number
  top: number
  right: number
  bottom: number
}

interface EdgeCandidate extends EdgeWorldRect {
  edge: KnowledgeEdge
}

interface EdgeVisibilityCache {
  edges: readonly KnowledgeEdge[]
  nodeLookup: ReactFlowState['nodeLookup']
  queryRect: EdgeWorldRect
  viewRect: EdgeWorldRect
  /** 视口各边界在可见集合保持不变的前提下还能移动的安全距离。 */
  safeLeft: number
  safeRight: number
  safeUp: number
  safeDown: number
  visible: KnowledgeEdge[]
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

function viewportWorldRect(state: ReactFlowState, overscanRatio: number): EdgeWorldRect | null {
  if (!state.width || !state.height) return null
  const [translateX, translateY, zoom] = state.transform
  if (!Number.isFinite(zoom) || zoom <= 0) return null
  const left = -translateX / zoom
  const top = -translateY / zoom
  const width = state.width / zoom
  const height = state.height / zoom
  const padX = width * overscanRatio
  const padY = height * overscanRatio
  return {
    left: left - padX,
    top: top - padY,
    right: left + width + padX,
    bottom: top + height + padY,
  }
}

function candidateIntersects(candidate: EdgeCandidate, rect: EdgeWorldRect): boolean {
  const overlapX = Math.max(0, Math.min(candidate.right, rect.right) - Math.max(candidate.left, rect.left))
  const overlapY = Math.max(0, Math.min(candidate.bottom, rect.bottom) - Math.max(candidate.top, rect.top))
  return Math.ceil(overlapX * overlapY) > 0
}

/**
 * 计算当前可见集合不发生变化时，视口四条边界还能移动的最大安全距离。
 * 任一条边界越过最近的 candidate 边界（edge 进入/离开）就必须重算可见集合。
 */
function edgeBoundaryMargins(
  ref: EdgeWorldRect,
  candidates: readonly EdgeCandidate[],
): { left: number; right: number; up: number; down: number } {
  let left = Number.POSITIVE_INFINITY
  let right = Number.POSITIVE_INFINITY
  let up = Number.POSITIVE_INFINITY
  let down = Number.POSITIVE_INFINITY
  for (const candidate of candidates) {
    if (candidate.right > ref.left) right = Math.min(right, candidate.right - ref.left)
    if (candidate.left >= ref.right) right = Math.min(right, candidate.left - ref.right)
    if (candidate.right <= ref.left) left = Math.min(left, ref.left - candidate.right)
    if (candidate.left < ref.right) left = Math.min(left, ref.right - candidate.left)
    if (candidate.bottom > ref.top) down = Math.min(down, candidate.bottom - ref.top)
    if (candidate.top >= ref.bottom) down = Math.min(down, candidate.top - ref.bottom)
    if (candidate.bottom <= ref.top) up = Math.min(up, ref.top - candidate.bottom)
    if (candidate.top < ref.bottom) up = Math.min(up, ref.bottom - candidate.top)
  }
  const EPSILON = 1e-4
  const margin = (value: number) => (Number.isFinite(value) ? Math.max(0, value - EPSILON) : value)
  return { left: margin(left), right: margin(right), up: margin(up), down: margin(down) }
}

/**
 * 可见边候选收集：仍按 xyflow isEdgeVisible 同口径（两端节点外包盒并集与查询矩形
 * 重叠面积向上取整 > 0），但用扩大后的查询矩形一次扫全量；外层 selector 在缓存
 * 查询框仍覆盖当前视口时只过滤候选集，避免平移每帧 O(E) 扫描。
 */
function collectEdgeCandidates(
  state: ReactFlowState,
  edges: readonly KnowledgeEdge[],
  overscanRatio: number,
): { queryRect: EdgeWorldRect; candidates: EdgeCandidate[] } | null {
  const queryRect = viewportWorldRect(state, overscanRatio)
  if (!queryRect) return null
  const candidates: EdgeCandidate[] = []
  for (const edge of edges) {
    if (edge.hidden) continue
    const sourceNode = state.nodeLookup.get(edge.source)
    const targetNode = state.nodeLookup.get(edge.target)
    if (!sourceNode || !targetNode) continue
    const sourceBox = getNodeBox(sourceNode)
    const targetBox = getNodeBox(targetNode)
    const left = Math.min(sourceBox.x, targetBox.x)
    const top = Math.min(sourceBox.y, targetBox.y)
    let right = Math.max(sourceBox.x2, targetBox.x2)
    let bottom = Math.max(sourceBox.y2, targetBox.y2)
    if (left === right) right += 1
    if (top === bottom) bottom += 1
    const candidate: EdgeCandidate = { edge, left, top, right, bottom }
    if (candidateIntersects(candidate, queryRect)) candidates.push(candidate)
  }
  return { queryRect, candidates }
}

/**
 * 可见边筛选：与 xyflow 的 isEdgeVisible 逐字同口径 —— 两端节点外包盒的并集与
 * 视口矩形的重叠面积（向上取整）> 0 即视为可见；退化成一个点的盒子补 1 单位宽高。
 */
export function selectVisibleEdges(
  state: ReactFlowState,
  edges: readonly KnowledgeEdge[],
  overscanRatio = 0,
): KnowledgeEdge[] {
  const viewRect = viewportWorldRect(state, 0)
  if (!viewRect) return EMPTY_VISIBLE_EDGES
  const collected = collectEdgeCandidates(state, edges, overscanRatio)
  if (!collected) return EMPTY_VISIBLE_EDGES
  return collected.candidates
    .filter((candidate) => candidateIntersects(candidate, viewRect))
    .map((candidate) => candidate.edge)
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
  onEdgeClick: (event: React.MouseEvent, edge: Edge) => void
  onEdgeDoubleClick: (event: React.MouseEvent, edge: Edge) => void
  onEdgeContextMenu: (event: React.MouseEvent, edge: Edge) => void
}

export default memo(function CanvasEdgesLayer({
  edges,
  onEdgeClick,
  onEdgeDoubleClick,
  onEdgeContextMenu,
}: CanvasEdgesLayerProps) {
  // 每次 xyflow store 更新（平移 / 缩放每帧一次）走 O(1) 缓存 selector：
  //  - 查询框（视口外扩 25%）覆盖当前视口，且四条边界都在可见集合不变的
  //    安全距离内时，直接返回缓存结果，不遍历任何边；
  //  - 越过任一 candidate 边界 / 视口越出查询框 / 节点或边变化时才 O(E) 重算；
  //  - 返回的边数组按引用浅比较，可见集合没变就不触发重渲染。
  const cacheRef = useRef<EdgeVisibilityCache | null>(null)
  const selector = useCallback(
    (state: ReactFlowState) => {
      const viewRect = viewportWorldRect(state, 0)
      if (!viewRect) return EMPTY_VISIBLE_EDGES
      const cache = cacheRef.current
      if (cache
        && cache.edges === edges
        && cache.nodeLookup === state.nodeLookup
        && viewRect.left >= cache.queryRect.left
        && viewRect.top >= cache.queryRect.top
        && viewRect.right <= cache.queryRect.right
        && viewRect.bottom <= cache.queryRect.bottom
        && viewRect.left >= cache.viewRect.left - cache.safeLeft
        && viewRect.left <= cache.viewRect.left + cache.safeRight
        && viewRect.right >= cache.viewRect.right - cache.safeLeft
        && viewRect.right <= cache.viewRect.right + cache.safeRight
        && viewRect.top >= cache.viewRect.top - cache.safeUp
        && viewRect.top <= cache.viewRect.top + cache.safeDown
        && viewRect.bottom >= cache.viewRect.bottom - cache.safeUp
        && viewRect.bottom <= cache.viewRect.bottom + cache.safeDown) {
        return cache.visible
      }
      const collected = collectEdgeCandidates(state, edges, EDGE_VISIBILITY_OVERSCAN_RATIO)
      if (!collected) return EMPTY_VISIBLE_EDGES
      const visible = collected.candidates
        .filter((candidate) => candidateIntersects(candidate, viewRect))
        .map((candidate) => candidate.edge)
      const margins = edgeBoundaryMargins(viewRect, collected.candidates)
      cacheRef.current = {
        edges,
        nodeLookup: state.nodeLookup,
        queryRect: collected.queryRect,
        viewRect,
        safeLeft: margins.left,
        safeRight: margins.right,
        safeUp: margins.up,
        safeDown: margins.down,
        visible,
      }
      return visible
    },
    [edges],
  )
  const visibleEdges = useStore(selector, shallow)
  if (visibleEdges.length === 0) return null

  return (
    <CanvasEdgesPortal>
      {/* 根 svg 由 xyflow CSS 统一设为 absolute / overflow:visible / pointer-events:none；
          命中只发生在每条边 `<g>` 的描边上，空白处穿透到 pane。 */}
      <svg className="tm-canvas-edges-svg">
        {visibleEdges.map((edge) => {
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
              />
            </g>
          )
        })}
      </svg>
    </CanvasEdgesPortal>
  )
})
