/**
 * 画布手势投影模型（P0-2，2026-12-23）。
 *
 * 相机手势（滚动 / 滚轮 / 空白拖拽平移 / 阅读模式平移 / 缩放）期间，React Flow 的
 * DOM 节点层与连线层暂停绘制，由 Canvas2D 覆盖层按同一几何规则画轻量投影：
 *  - 节点：底色 / 标题条 / 标题文字 / 边框（选中 / 连线目标高亮）；
 *  - 连线：沿用 FloatingEdge 同一份 getEdgeParams + 路径函数（straight / curve / smoothstep）；
 *  - 编组：显示框矩形 + 双线/单线边框 + 标题；
 *  - 格线：与 React Flow Background 同一世界格点投影（transform.x/y + zoom）。
 *
 * 本文件保持纯函数（零 DOM / 零 canvas / 零 React），几何与可见性裁剪可被 Node 门禁
 * 直接 bundle 真跑；颜色允许保留 `var(--color-*)` / hex token，由渲染层一次性解析成
 * Canvas 可用色值。
 */
import {
  getSmoothStepPath,
  getStraightPath,
  type InternalNode,
} from '@xyflow/react'
import type { CSSProperties } from 'react'
import type { KnowledgeEdge, KnowledgeNode } from '../../../../types'
import type { CanvasGridSize } from '../../../../domain/graph/canvasGrid.ts'
import {
  gridCellsToDimensions,
  normalizeCanvasGridSize,
} from '../../../../domain/graph/canvasGrid.ts'
import type { NodeGroup } from '../../../../domain/graph/nodeGroups.ts'
import {
  groupFramePixels,
  planGroupDisplayFrame,
  planGroupHeaderBandRows,
} from '../../../../domain/graph/nodeGroups.ts'
import { STYLE_CONFIG_DEFAULTS } from '../../../../domain/style/styleDefaults.ts'
import type { DefaultNodeStyle } from '../../../../domain/style/styleTypes.ts'
import {
  cloneDefaultTemplateLibrary,
  resolveNodeAppearanceForNode,
  type NodeStyleTemplateLibrary,
} from '../../../../domain/style/nodeStyleTemplate.ts'
import {
  resolveNodeStyleColor,
} from '../../../../domain/style/nodeStyleColors.ts'
import {
  cloneDefaultGroupStyleTemplate,
  resolveGroupAppearance,
  type GroupStyleTemplate,
} from '../../../../domain/style/groupStyleTemplate.ts'
import { NODE_TITLE_HEADER_HEIGHT } from '../nodes/KnowledgeCard/model/cardSizeLimits.ts'
import { getCurvedEdgePath, getEdgeParams } from '../edges/floatingUtils.ts'

const FALLBACK_TEMPLATE_LIBRARY = cloneDefaultTemplateLibrary()
const FALLBACK_GROUP_TEMPLATE = cloneDefaultGroupStyleTemplate()

export interface ProjectionViewport {
  x: number
  y: number
  zoom: number
}

export interface ProjectionSize {
  width: number
  height: number
}

export interface ProjectionRect {
  x: number
  y: number
  width: number
  height: number
}

export interface ProjectionNode extends ProjectionRect {
  id: string
  label: string
  border: string
  borderWidth: number
  borderRadius: number
  headerBackground: string
  titleColor: string
  headerHeight: number
  showTitle: boolean
  fontSize: number
  fontWeight: 'normal' | 'bold'
  fontStyle: 'normal' | 'italic'
  textAlign: 'left' | 'center' | 'right'
  selected: boolean
}

export interface ProjectionEdge {
  id: string
  path: string
  minX: number
  minY: number
  maxX: number
  maxY: number
  stroke: string
  strokeWidth: number
  dash: number[] | null
  opacity: number
}

export interface ProjectionGroup extends ProjectionRect {
  id: string
  label: string
  border: string
  frameStyle: 'double' | 'solid'
  outerWidth: number
  innerWidth: number
  headerHeight: number
  headerAbove: boolean
  headerColor: string
  headerFontSize: number
  headerFontWeight: 'normal' | 'bold'
  headerFontStyle: 'normal' | 'italic'
  headerTextAlign: 'left' | 'center' | 'right'
}

export interface ProjectionScene {
  nodes: ProjectionNode[]
  edges: ProjectionEdge[]
  groups: ProjectionGroup[]
  grid: CanvasGridSize
}

export interface ProjectionSceneOptions {
  grid: CanvasGridSize
  nodeStyleTemplates?: NodeStyleTemplateLibrary
  defaultNodeStyle?: DefaultNodeStyle
  groupStyleTemplate?: GroupStyleTemplate
}

export interface ProjectionVisibility {
  worldRect: ProjectionRect
  nodes: ProjectionNode[]
  edges: ProjectionEdge[]
  groups: ProjectionGroup[]
}

export interface ProjectionGridOrigin {
  stepX: number
  stepY: number
  startX: number
  startY: number
}

function finite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function positiveModulo(value: number, step: number): number {
  if (!(step > 0) || !Number.isFinite(step)) return 0
  const mod = value % step
  if (mod === 0) return 0
  return mod < 0 ? mod + step : mod
}

function resolveNodeSize(
  node: KnowledgeNode,
  fallback: { width: number; height: number },
): { width: number; height: number } {
  const width = finite(node.width ?? node.initialWidth ?? node.measured?.width, fallback.width)
  const height = finite(node.height ?? node.initialHeight ?? node.measured?.height, fallback.height)
  return { width: Math.max(1, width), height: Math.max(1, height) }
}

function resolveNodePosition(node: KnowledgeNode): { x: number; y: number } {
  return {
    x: finite(node.position?.x, 0),
    y: finite(node.position?.y, 0),
  }
}

function createNodeAppearanceResolver(
  library: NodeStyleTemplateLibrary,
  defaultStyle: DefaultNodeStyle,
): (node: KnowledgeNode) => DefaultNodeStyle {
  const templateCache = new Map<string, DefaultNodeStyle>()
  const legacyCache = new WeakMap<object, DefaultNodeStyle>()
  const fallback = resolveNodeAppearanceForNode(library, {}, defaultStyle)
  return (node) => {
    const data = node.data ?? {}
    const templateId = typeof data.templateId === 'string' && data.templateId.length > 0
      ? data.templateId
      : ''
    if (templateId) {
      let resolved = templateCache.get(templateId)
      if (!resolved) {
        resolved = resolveNodeAppearanceForNode(library, data, defaultStyle)
        templateCache.set(templateId, resolved)
      }
      return resolved
    }
    const legacy = data.nodeStyle
    if (legacy && typeof legacy === 'object') {
      let resolved = legacyCache.get(legacy)
      if (!resolved) {
        resolved = resolveNodeAppearanceForNode(library, data, defaultStyle)
        legacyCache.set(legacy, resolved)
      }
      return resolved
    }
    return fallback
  }
}

function readEdgeStyle(edge: KnowledgeEdge): {
  stroke: string
  strokeWidth: number
  dash: number[] | null
  opacity: number
} {
  const defaults = STYLE_CONFIG_DEFAULTS.defaultEdgeStyle
  const data = edge.data
  const style = (edge.style ?? {}) as CSSProperties
  const selected = data?.selected === true
  const color = selected
    ? 'var(--color-accent)'
    : typeof style.stroke === 'string'
      ? style.stroke
      : (data?.color ?? defaults.color)
  const width = typeof style.strokeWidth === 'number'
    ? style.strokeWidth
    : (data?.weight === 'main' ? (data?.lineWidth ?? defaults.lineWidth) * 1.25 : (data?.lineWidth ?? defaults.lineWidth))
  const opacity = selected
    ? 1
    : typeof style.opacity === 'number' ? style.opacity : 0.6
  const dashSource = typeof style.strokeDasharray === 'string'
    ? style.strokeDasharray
    : data?.lineStyle === 'dashed' ? '6 4' : ''
  const dash = dashSource
    ? dashSource.split(/[,\s]+/).map((part) => Number(part)).filter((value) => Number.isFinite(value) && value >= 0)
    : []
  return {
    stroke: color,
    strokeWidth: Math.max(0.1, finite(width, defaults.lineWidth)),
    dash: dash.length > 0 ? dash : null,
    opacity: Math.min(1, Math.max(0, finite(opacity, 0.6))),
  }
}

function fakeInternalNode(rect: ProjectionRect): InternalNode {
  return {
    measured: { width: rect.width, height: rect.height },
    width: rect.width,
    height: rect.height,
    internals: {
      positionAbsolute: { x: rect.x, y: rect.y },
    },
  } as unknown as InternalNode
}

function buildProjectionEdge(
  edge: KnowledgeEdge,
  rectById: Map<string, ProjectionRect>,
): ProjectionEdge | null {
  const sourceRect = rectById.get(edge.source)
  const targetRect = rectById.get(edge.target)
  if (!sourceRect || !targetRect || edge.hidden) return null
  const data = edge.data
  const { sx, sy, tx, ty, sourcePos, targetPos } = getEdgeParams(
    fakeInternalNode(sourceRect),
    fakeInternalNode(targetRect),
    { sourceAnchor: data?.sourceAnchor, targetAnchor: data?.targetAnchor },
  )
  const isCurve = data?.lineMode === 'curve' || edge.type === 'curve'
  const isStraight = data?.lineMode === 'straight' || edge.type === 'straight'
  let path: string
  if (isCurve) {
    ;[path] = getCurvedEdgePath(sx, sy, tx, ty, data?.curveControl)
  } else if (isStraight) {
    ;[path] = getStraightPath({ sourceX: sx, sourceY: sy, targetX: tx, targetY: ty })
  } else {
    ;[path] = getSmoothStepPath({
      sourceX: sx,
      sourceY: sy,
      sourcePosition: sourcePos,
      targetPosition: targetPos,
      targetX: tx,
      targetY: ty,
      borderRadius: 16,
    })
  }
  const style = readEdgeStyle(edge)
  const minX = Math.min(sourceRect.x, targetRect.x)
  const minY = Math.min(sourceRect.y, targetRect.y)
  let maxX = Math.max(sourceRect.x + sourceRect.width, targetRect.x + targetRect.width)
  let maxY = Math.max(sourceRect.y + sourceRect.height, targetRect.y + targetRect.height)
  if (maxX === minX) maxX += 1
  if (maxY === minY) maxY += 1
  return {
    id: edge.id,
    path,
    minX,
    minY,
    maxX,
    maxY,
    stroke: style.stroke,
    strokeWidth: style.strokeWidth,
    dash: style.dash,
    opacity: style.opacity,
  }
}

/** 构建供 Canvas2D 绘制与测试共用的投影场景（按当前 store 快照一次构建，跨帧复用）。 */
export function buildProjectionScene(
  input: {
    nodes: readonly KnowledgeNode[]
    edges: readonly KnowledgeEdge[]
    groups: Readonly<Record<string, NodeGroup>>
  },
  options: ProjectionSceneOptions,
): ProjectionScene {
  const grid = normalizeCanvasGridSize(options.grid)
  const fallbackSize = gridCellsToDimensions(STYLE_CONFIG_DEFAULTS.defaultNodeSize, grid)
  const library = options.nodeStyleTemplates ?? FALLBACK_TEMPLATE_LIBRARY
  const defaultStyle = options.defaultNodeStyle ?? STYLE_CONFIG_DEFAULTS.defaultNodeStyle
  const groupTemplate = options.groupStyleTemplate ?? FALLBACK_GROUP_TEMPLATE
  const resolveAppearance = createNodeAppearanceResolver(library, defaultStyle)

  const nodes: ProjectionNode[] = []
  const rectById = new Map<string, ProjectionRect>()
  for (const node of input.nodes) {
    if (!node || typeof node.id !== 'string' || !node.id) continue
    const position = resolveNodePosition(node)
    const size = resolveNodeSize(node, fallbackSize)
    const rect: ProjectionRect = { x: position.x, y: position.y, width: size.width, height: size.height }
    rectById.set(node.id, rect)
    const data = node.data ?? {}
    const appearance = resolveAppearance(node)
    const selected = node.selected === true
    const hasBody = typeof data.primaryDocumentId === 'string' && data.primaryDocumentId.length > 0
    const showTitle = !hasBody || data.nodeStyle?.showNodeTitle === true
    const headerHeight = showTitle
      ? (hasBody
          ? Math.max(0, Math.min(NODE_TITLE_HEADER_HEIGHT, size.height - 36))
          : size.height)
      : 0
    const headerFontSize = Math.max(1, finite(appearance.headerFontSize, 11))
    const borderWidth = Math.max(0, finite(appearance.borderWidth, 1))
    nodes.push({
      ...rect,
      id: node.id,
      label: typeof data.label === 'string' ? data.label : node.id,
      border: selected
        ? 'var(--color-accent)'
        : resolveNodeStyleColor('borderColor', appearance.borderColor),
      borderWidth: selected ? Math.max(2, borderWidth) : borderWidth,
      borderRadius: Math.max(0, finite(appearance.borderRadius, 0)),
      headerBackground: resolveNodeStyleColor('headerBackgroundColor', appearance.headerBackgroundColor),
      titleColor: resolveNodeStyleColor('headerColor', appearance.headerColor),
      headerHeight,
      showTitle,
      fontSize: headerFontSize,
      fontWeight: appearance.headerFontWeight === 'bold' ? 'bold' : 'normal',
      fontStyle: appearance.headerFontStyle === 'italic' ? 'italic' : 'normal',
      textAlign: appearance.headerTextAlign === 'left' || appearance.headerTextAlign === 'right'
        ? appearance.headerTextAlign
        : 'center',
      selected,
    })
  }
  // 选中节点最后画：近似 elevateNodesOnSelect，避免选中描边被相邻节点盖掉。
  nodes.sort((a, b) => Number(a.selected) - Number(b.selected))

  const edges: ProjectionEdge[] = []
  for (const edge of input.edges) {
    const projected = buildProjectionEdge(edge, rectById)
    if (projected) edges.push(projected)
  }

  const groups: ProjectionGroup[] = []
  const headerRows = planGroupHeaderBandRows(grid)
  for (const group of Object.values(input.groups ?? {})) {
    if (!group || !group.frame) continue
    const extended = planGroupDisplayFrame(group.frame, headerRows)
    const headerAbove = extended.row !== group.frame.row
    const pixels = groupFramePixels(headerAbove ? extended : group.frame, grid)
    const appearance = resolveGroupAppearance(groupTemplate, group)
    groups.push({
      id: group.id,
      x: pixels.x,
      y: pixels.y,
      width: pixels.width,
      height: pixels.height,
      label: typeof group.name === 'string' ? group.name : group.id,
      border: appearance.borderColor,
      frameStyle: appearance.frameStyle,
      outerWidth: appearance.outerWidth,
      innerWidth: appearance.innerWidth,
      headerHeight: headerAbove ? headerRows * grid.height : NODE_TITLE_HEADER_HEIGHT,
      headerAbove,
      headerColor: appearance.headerColor,
      headerFontSize: appearance.headerFontSize,
      headerFontWeight: appearance.headerFontWeight === 'bold' ? 'bold' : 'normal',
      headerFontStyle: appearance.headerFontStyle === 'italic' ? 'italic' : 'normal',
      headerTextAlign: appearance.headerTextAlign === 'center' || appearance.headerTextAlign === 'right'
        ? appearance.headerTextAlign
        : 'left',
    })
  }

  return { nodes, edges, groups, grid }
}

/** 屏幕视口在当前 transform 下对应的世界矩形（用于可见性裁剪）。 */
export function projectionViewportWorldRect(
  transform: ProjectionViewport,
  size: ProjectionSize,
): ProjectionRect {
  const zoom = finite(transform.zoom, 1) > 0 ? transform.zoom : 1
  const x = finite(transform.x, 0)
  const y = finite(transform.y, 0)
  const width = Math.max(0, finite(size.width, 0)) / zoom
  const height = Math.max(0, finite(size.height, 0)) / zoom
  return {
    x: -x / zoom,
    y: -y / zoom,
    width,
    height,
  }
}

export function projectionRectsIntersect(a: ProjectionRect, b: ProjectionRect): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x
    && a.y < b.y + b.height && a.y + a.height > b.y
}

/** 与 React Flow Background 同口径的格线起点：世界格点 → 屏幕坐标取模。 */
export function projectionGridLineOrigin(
  transform: ProjectionViewport,
  grid: CanvasGridSize,
): ProjectionGridOrigin {
  const normalized = normalizeCanvasGridSize(grid)
  const zoom = finite(transform.zoom, 1) > 0 ? transform.zoom : 1
  const stepX = normalized.width * zoom
  const stepY = normalized.height * zoom
  return {
    stepX,
    stepY,
    startX: positiveModulo(finite(transform.x, 0), stepX),
    startY: positiveModulo(finite(transform.y, 0), stepY),
  }
}

/**
 * 按当前 transform / 视口尺寸筛出可见条目。节点/编组按矩形重叠；边按 xyflow 同口径
 * 的两端节点外包盒并集重叠（不按路径 bbox，超长斜线不会在穿越视口时被误裁）。
 */
export function selectVisibleProjectionItems(
  scene: ProjectionScene,
  transform: ProjectionViewport,
  size: ProjectionSize,
): ProjectionVisibility {
  const worldRect = projectionViewportWorldRect(transform, size)
  const visibleGroups = scene.groups.length > 0
    ? scene.groups.filter((group) => projectionRectsIntersect(group, worldRect))
    : []
  const visibleEdges: ProjectionEdge[] = []
  for (const edge of scene.edges) {
    if (edge.minX < worldRect.x + worldRect.width && edge.maxX > worldRect.x
      && edge.minY < worldRect.y + worldRect.height && edge.maxY > worldRect.y) {
      visibleEdges.push(edge)
    }
  }
  const visibleNodes: ProjectionNode[] = []
  for (const node of scene.nodes) {
    if (projectionRectsIntersect(node, worldRect)) visibleNodes.push(node)
  }
  return { worldRect, nodes: visibleNodes, edges: visibleEdges, groups: visibleGroups }
}
