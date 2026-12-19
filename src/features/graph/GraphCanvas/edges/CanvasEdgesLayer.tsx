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
import { memo, useCallback } from 'react'
import { useStore, type Edge, type InternalNode, type ReactFlowState } from '@xyflow/react'
import { shallow } from 'zustand/shallow'
import type { KnowledgeEdge } from '../../../../types'
import { CanvasEdgesPortal } from '../components/CanvasLayerPortals'
import FloatingEdge from './FloatingEdge'

const EMPTY_VISIBLE_EDGES: KnowledgeEdge[] = []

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

/**
 * 可见边筛选：与 xyflow 的 isEdgeVisible 逐字同口径 —— 两端节点外包盒的并集与
 * 视口矩形的重叠面积（向上取整）> 0 即视为可见；退化成一个点的盒子补 1 单位宽高。
 */
function selectVisibleEdges(state: ReactFlowState, edges: readonly KnowledgeEdge[]): KnowledgeEdge[] {
  if (!state.width || !state.height) return EMPTY_VISIBLE_EDGES
  const [translateX, translateY, zoom] = state.transform
  if (!Number.isFinite(zoom) || zoom <= 0) return EMPTY_VISIBLE_EDGES
  const viewLeft = -translateX / zoom
  const viewTop = -translateY / zoom
  const viewRight = viewLeft + state.width / zoom
  const viewBottom = viewTop + state.height / zoom
  const visible: KnowledgeEdge[] = []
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
    const overlapX = Math.max(0, Math.min(right, viewRight) - Math.max(left, viewLeft))
    const overlapY = Math.max(0, Math.min(bottom, viewBottom) - Math.max(top, viewTop))
    if (Math.ceil(overlapX * overlapY) > 0) visible.push(edge)
  }
  return visible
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
  // 每次 xyflow store 更新（平移 / 缩放每帧一次）只跑这一个 selector；返回的边数组
  // 按引用浅比较，可见集合没变就不触发重渲染 —— 与 xyflow 的 useVisibleEdgeIds 同构。
  const selector = useCallback(
    (state: ReactFlowState) => selectVisibleEdges(state, edges),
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
