/**
 * graphBuilder — Node/edge building utilities extracted from useGraph
 *
 * Responsibilities:
 * - Build React Flow nodes from graph metadata (with parallel child count reads)
 * - Build React Flow edges from graph metadata
 * - Serialize nodes+edges to _graph.json format
 */
import type { KnowledgeNode, KnowledgeEdge, KnowledgeNodeStyle, NodeStylePatch } from '../../types'
import type { GraphMeta } from '../../core/storage'
import { basenameRef, resolveRoomChildRef } from '../../domain/graph/path-utils'
import { graphMetaToRoomGraph, roomGraphToGraphMeta } from '../../domain/graph/graphMapper'
import { type RoomGraph, type RoomGraphEdge, type RoomGraphNode } from '../../domain/graph/model'
import { STYLE_CONFIG_DEFAULTS } from '../../domain/style/styleDefaults'
import { normalizeEdgeAnchor } from '../../domain/graph/edgeAnchors'
import { normalizeCurveControl, type CurveControl } from '../../domain/graph/edgeCurve'
import { normalizeLinkedDocuments } from '../../domain/graph/linkedDocuments'
import { normalizeContainerRef } from '../../domain/graph/containerRef'
import { normalizeEdgeRelationLabel, readEdgeRelationId } from '../../domain/graph/edgeRelations'
import { normalizeTreeOrder } from '../../domain/graph/treeOrder.ts'
import {
  DEFAULT_CANVAS_GRID_SIZE,
  gridCellsToDimensions,
  snapCanvasGridDimensions,
  snapCanvasGridPosition,
  type CanvasGridSize,
} from '../../domain/graph/canvasGrid.ts'
import { buildEdgeView } from './edgeView'

export function generateId(prefix: string): string {
  const randomUuid = globalThis.crypto?.randomUUID?.()
  if (randomUuid) return `${prefix}${randomUuid}`

  const randomBytes = new Uint8Array(16)
  globalThis.crypto?.getRandomValues?.(randomBytes)
  if (randomBytes.some((byte) => byte !== 0)) {
    return `${prefix}${Array.from(randomBytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`
  }

  return `${prefix}${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`
}

/** Return type — includes highlighted/faded so callers can extend it */
export interface SerializedEdge {
  id: string
  source: string
  target: string
  relation: string
  /** 本条连线的自定义关系名；不写则用全局关系定义名 */
  relationLabel?: string
  weight: string
  lineMode?: 'smoothstep' | 'straight' | 'curve'
  lineStyle?: 'solid' | 'dashed'
  curveControl?: CurveControl | null
  color?: string
  arrow?: boolean
  highlighted?: boolean
  faded?: boolean
}

export interface BuildNodeSummary {
  position?: { x: number; y: number }
  childCount: number
  hasDetail: boolean
}

/** Convert nodes+edges to adapter GraphMeta format */
export function buildMetaFromNodesEdges(
  nodes: KnowledgeNode[],
  edges: KnowledgeEdge[],
  viewport?: { zoom: number; pan: { x: number; y: number } } | null,
  grid?: CanvasGridSize
): GraphMeta {
  const roomNodes: RoomGraph['nodes'] = {}
  const fallbackSize = gridCellsToDimensions(
    STYLE_CONFIG_DEFAULTS.defaultNodeSize,
    grid ?? DEFAULT_CANVAS_GRID_SIZE,
  )
  for (const node of nodes) {
    const currentWidth = node.width ?? node.initialWidth ?? node.measured?.width ?? fallbackSize.width
    const currentHeight = node.height ?? node.initialHeight ?? node.measured?.height ?? fallbackSize.height
    // 展开态由「当前尺寸 == 记录过的展开尺寸」判定，不再用 160×96 像素阈值：
    // 格子尺寸房间级可调，同一个 6×4 格节点换成 8px 格子只有 48×32，
    // 像素阈值会把它误判成折叠态，刷新后占格数就变了。
    const expandedWidth = node.data.expandedWidth
    const expandedHeight = node.data.expandedHeight
    const isExpanded = typeof expandedWidth === 'number' && Number.isFinite(expandedWidth)
      && typeof expandedHeight === 'number' && Number.isFinite(expandedHeight)
      && Math.abs(currentWidth - expandedWidth) < 1
      && Math.abs(currentHeight - expandedHeight) < 1
    // 缺省折叠尺寸也按格数给，不能留 120×36 这种非整格的旧像素常量。
    const collapsedWidth = node.data.collapsedWidth ?? (isExpanded ? fallbackSize.width : currentWidth)
    const collapsedHeight = node.data.collapsedHeight ?? (isExpanded ? fallbackSize.height : currentHeight)
    roomNodes[node.id] = {
      id: node.id,
      cardRef: node.id,
      name: node.data.label,
      // P1：kind 随 node.data 一路写进 RoomGraphNode → GraphMeta.nodes → _graph.json。
      kind: node.data.kind,
      // 容器载荷指针同样随节点写盘；只放在 node.data 里会在刷新后丢失。
      container: normalizeContainerRef(node.data.container),
      position: node.position,
      size: {
        width: collapsedWidth,
        height: collapsedHeight,
      },
      // 手动尺寸模式必须随节点写回 _graph.json。NodeResizer 结束拖拽时
      // applyNodeDimensionChanges 会把 widthMode/heightMode 切成 manual 放进 node.data，
      // 这里漏写的话磁盘里永远没有标记，重开知识库后 useKnowledgeCardModel 按缺省
      // 'auto' 用文本测量尺寸渲染，auto-size effect 还会把落盘的自定义宽高覆盖掉。
      widthMode: node.data.widthMode,
      heightMode: node.data.heightMode,
      expanded: isExpanded,
      color: node.data.domainColor,
      style: node.data.nodeStyle,
      expandedWidth: node.data.expandedWidth,
      expandedHeight: node.data.expandedHeight,
      emojis: node.data.emojis,
      // 关联文档必须随节点一起写回 _graph.json；只放在 node.data 里会在刷新后丢失。
      linkedDocuments: normalizeLinkedDocuments(node.data.linkedDocuments),
      // 节点树排序同样随节点一起写回；只放在列表状态里会在刷新后丢失。
      treeOrder: normalizeTreeOrder(node.data.treeOrder),
      // 节点正文文档指针必须随节点写回 _graph.json；只放在 node.data 里刷新后会丢。
      primaryDocumentId: node.data.primaryDocumentId,
    }
  }
  const roomEdges: RoomGraphEdge[] = edges.map((e) => ({
    id: e.id,
    sourceRef: e.source,
    targetRef: e.target,
    relation: readEdgeRelationId(e.data?.relation),
    relationLabel: normalizeEdgeRelationLabel(e.data?.relationLabel),
    weight: e.data?.weight ?? 'minor',
    lineMode: e.data?.lineMode ?? STYLE_CONFIG_DEFAULTS.defaultEdgeStyle.lineMode,
    lineStyle: e.data?.lineStyle ?? STYLE_CONFIG_DEFAULTS.defaultEdgeStyle.lineStyle,
    curveControl: normalizeCurveControl(e.data?.curveControl) ?? undefined,
    color: e.data?.color ?? STYLE_CONFIG_DEFAULTS.defaultEdgeStyle.color,
    lineWidth: e.data?.lineWidth ?? STYLE_CONFIG_DEFAULTS.defaultEdgeStyle.lineWidth,
    arrow: e.data?.arrow ?? STYLE_CONFIG_DEFAULTS.defaultEdgeStyle.arrow,
    arrowSize: e.data?.arrowSize ?? STYLE_CONFIG_DEFAULTS.defaultEdgeStyle.arrowSize,
    arrowShape: e.data?.arrowShape ?? STYLE_CONFIG_DEFAULTS.defaultEdgeStyle.arrowShape,
    arrowPosition: e.data?.arrowPosition ?? STYLE_CONFIG_DEFAULTS.defaultEdgeStyle.arrowPosition,
    sourceAnchor: normalizeEdgeAnchor(e.data?.sourceAnchor),
    targetAnchor: normalizeEdgeAnchor(e.data?.targetAnchor),
    highlighted: e.data?.highlighted ?? false,
    faded: e.data?.faded ?? false,
  }))
  return roomGraphToGraphMeta({
    roomRef: '',
    nodes: roomNodes,
    edges: roomEdges,
    viewport: viewport ?? { zoom: 1, pan: { x: 0, y: 0 } },
    grid,
  })
}

/**
 * 新建节点的唯一构造入口（纯函数，零 IO）。
 *
 * 复用 buildNodes 的字段契约：乐观插入内存的节点必须与「从磁盘加载出来的节点」
 * data 完全一致，否则后台 buildMetaFromNodesEdges 写盘时会静默丢字段。
 * 只构造一个节点，不读盘、不碰其它节点 —— 这是「点击即出现」的前提。
 */
export function buildCreatedKnowledgeNode(options: {
  roomPath: string
  kbPath: string
  cardId: string
  name: string
  position?: { x: number; y: number }
  size?: { width: number; height: number }
  editTitle?: boolean
  /** 未显式给坐标时，按房间现有节点数复现 buildNodes 的默认排布。 */
  fallbackIndex?: number
  /** 目标房间的格子尺寸；缺省按 30×24。新建节点的位置与尺寸都必须是整格。 */
  grid?: CanvasGridSize
}): KnowledgeNode {
  const { roomPath, kbPath, cardId, name, size, editTitle, fallbackIndex = 0 } = options
  const grid = options.grid ?? DEFAULT_CANVAS_GRID_SIZE
  const nodeCount = fallbackIndex + 1
  const spacingX = Math.max(60, 200 - nodeCount * 5)
  const spacingY = Math.max(50, 120 - nodeCount * 3)
  const rawPosition = options.position ?? {
    x: 50 + fallbackIndex * spacingX,
    y: 50 + fallbackIndex * spacingY,
  }
  // 新建节点是程序化插入，不经过 applyCanvasGridSnap 的 change 链路：
  // 这里必须自己把左上角钉到格点，否则它会落在两条格线之间。
  const position = snapCanvasGridPosition(rawPosition, grid)
  const fallbackSize = gridCellsToDimensions(STYLE_CONFIG_DEFAULTS.defaultNodeSize, grid)
  // 调用方偶尔会直接给像素尺寸（AI 工具 / 旧调用点）：在这里统一吸附，
  // 保证「新建节点一定是整数格」不依赖每个调用方自觉。
  const dimensions = snapCanvasGridDimensions({
    width: size?.width ?? fallbackSize.width,
    height: size?.height ?? fallbackSize.height,
  }, grid)
  const [node] = buildNodes(roomPath, {
    nodes: {
      [cardId]: {
        id: cardId,
        card: { ref: cardId, name },
        width: dimensions.width,
        height: dimensions.height,
        position,
      },
    },
    edges: [],
    viewport: { zoom: 1, pan: { x: 0, y: 0 } },
  }, {}, kbPath)
  return {
    ...node,
    selected: true,
    data: editTitle ? { ...node.data, titleEditRequested: true } : { ...node.data },
  }
}

/** Build React Flow nodes from graph metadata and preloaded child-room summaries. */
export function buildNodes(
  dirPath: string,
  meta: GraphMeta,
  summaries: Record<string, BuildNodeSummary>,
  kbPath: string,
  // 加载房间时由 roomLoader 复用同一次转换结果，避免 buildNodes / buildEdges
  // 各自全量跑一遍 graphMetaToRoomGraph（每次都同时转 nodes 与 edges）。
  roomGraphOverride?: RoomGraph
): KnowledgeNode[] {
  const roomGraph = roomGraphOverride ?? graphMetaToRoomGraph(dirPath, meta)
  const normalizedChildren = Object.values(roomGraph.nodes).map((roomNode) => {
    const nodeId = roomNode.id || roomNode.cardRef
    const childPath = resolveRoomChildRef(dirPath, roomNode.cardRef || nodeId)
    return [nodeId, childPath, roomNode] as [string, string, RoomGraphNode]
  })

  const nodeCount = normalizedChildren.length

  const spacingX = Math.max(60, 200 - nodeCount * 5)
  const spacingY = Math.max(50, 120 - nodeCount * 3)

  return normalizedChildren.map(([nodeId, childPath, roomNode], i) => {
    const summary = summaries[childPath] ?? { childCount: 0, hasDetail: false }
    const { childCount, hasDetail } = summary
    const saved = summary.position
    const isExpanded = roomNode.expanded === true
    const position = roomNode.position ?? saved ?? {
      x: 50 + i * spacingX,
      y: 50 + i * spacingY,
    }

    return {
      id: nodeId,
      // kind 只做粗分类：container 走容器渲染器，其余（knowledge / shape / 旧档缺省）
      // 一律回落 knowledgeCard。新增容器类型不必再改这里。
      type: roomNode.kind === 'container' ? 'containerCard' : 'knowledgeCard',
      position,
      width: isExpanded ? (roomNode.expandedWidth ?? roomNode.size?.width) : roomNode.size?.width,
      height: isExpanded ? (roomNode.expandedHeight ?? roomNode.size?.height) : roomNode.size?.height,
      data: {
        label: roomNode.name || basenameRef(childPath),
        kind: roomNode.kind,
        container: roomNode.container,
        parent: dirPath || kbPath || undefined,
        cardRef: roomNode.cardRef || nodeId,
        domainColor: roomNode.color, // Only use explicitly saved color
        childCount,
        hasContent: false,
        hasDetail,
        primaryDocumentId: roomNode.primaryDocumentId,
        nodeStyle: roomNode.style,
        expandedWidth: roomNode.expandedWidth,
        expandedHeight: roomNode.expandedHeight,
        collapsedWidth: roomNode.size?.width,
        collapsedHeight: roomNode.size?.height,
        widthMode: roomNode.widthMode,
        heightMode: roomNode.heightMode,
        emojis: roomNode.emojis,
        linkedDocuments: roomNode.linkedDocuments,
        treeOrder: roomNode.treeOrder,
      },
    }
  })
}

/** Build React Flow edges from graph metadata */
/**
 * 批量样式纯函数：一次遍历完成，未变更节点保持原引用；无实质变化返回 null，
 * 让调用方连一次 setNodes 都不发。旧实现在 forEach 里逐个 updateNode，
 * 每个节点都会触发一次「全量 map + new Map + 全量 selection 扫描」的 store 更新，
 * 选中 K 个节点就是 O(K·N)，万级图批量改样式会明显卡顿。
 */
export function applyNodeStylePatch(
  nodes: KnowledgeNode[],
  nodeIds: string[],
  patch: NodeStylePatch,
): KnowledgeNode[] | null {
  const ids = new Set(nodeIds)
  // null = 清除该键（恢复默认）。比较与合并前统一折算成 undefined，
  // 「清除一个本就没设置的键」才能正确判为无变化，不发多余的 setNodes。
  const patchEntries = Object.entries(patch).map(
    ([key, value]) => [key, value === null ? undefined : value] as const,
  )
  let changed = false
  const next = nodes.map((node) => {
    if (!ids.has(node.id)) return node
    const current = node.data.nodeStyle ?? {}
    if (!patchEntries.some(([key, value]) => current[key as keyof KnowledgeNodeStyle] !== value)) return node
    changed = true
    const merged: Record<string, unknown> = { ...current }
    for (const [key, value] of patchEntries) {
      if (value === undefined) delete merged[key]
      else merged[key] = value
    }
    return { ...node, data: { ...node.data, nodeStyle: merged as KnowledgeNodeStyle } }
  })
  return changed ? next : null
}

/** 批量清除自有样式：与 applyNodeStylePatch 同口径，一次 setNodes 即可。 */
export function clearNodeStyles(nodes: KnowledgeNode[], nodeIds: string[]): KnowledgeNode[] | null {
  const ids = new Set(nodeIds)
  let changed = false
  const next = nodes.map((node) => {
    if (!ids.has(node.id) || !node.data.nodeStyle) return node
    changed = true
    const { nodeStyle: _nodeStyle, ...nextData } = node.data
    return { ...node, data: nextData }
  })
  return changed ? next : null
}

/**
 * 左侧节点树拖动排序：一次遍历写完同一父下所有兄弟的 treeOrder，
 * 未变更节点保持引用；无变化返回 null（连一次 setNodes 都不发）。
 * 只改 data.treeOrder，position / 尺寸 / data 其余字段一律不动，画布布局零影响。
 */
export function applyTreeOrderPatch(
  nodes: KnowledgeNode[],
  updates: ReadonlyArray<{ id: string; treeOrder: number }>,
): KnowledgeNode[] | null {
  if (updates.length === 0) return null
  const nextOrder = new Map(updates.map((item) => [item.id, normalizeTreeOrder(item.treeOrder)]))
  let changed = false
  const next = nodes.map((node) => {
    if (!nextOrder.has(node.id)) return node
    const value = nextOrder.get(node.id)
    if (node.data.treeOrder === value) return node
    changed = true
    return { ...node, data: { ...node.data, treeOrder: value } }
  })
  return changed ? next : null
}

export function buildEdges(meta: GraphMeta, dirPath = '', roomGraphOverride?: RoomGraph): KnowledgeEdge[] {
  const roomGraph = roomGraphOverride ?? graphMetaToRoomGraph(dirPath, meta)
  return roomGraph.edges.map((e) => {
    const lineMode = e.lineMode ?? STYLE_CONFIG_DEFAULTS.defaultEdgeStyle.lineMode
    const lineStyle = e.lineStyle ?? STYLE_CONFIG_DEFAULTS.defaultEdgeStyle.lineStyle
    const curveControl = normalizeCurveControl(e.curveControl) ?? undefined
    const color = e.color ?? STYLE_CONFIG_DEFAULTS.defaultEdgeStyle.color
    const lineWidth = e.lineWidth ?? STYLE_CONFIG_DEFAULTS.defaultEdgeStyle.lineWidth
    const arrow = e.arrow ?? STYLE_CONFIG_DEFAULTS.defaultEdgeStyle.arrow
    const arrowSize = e.arrowSize ?? STYLE_CONFIG_DEFAULTS.defaultEdgeStyle.arrowSize
    const arrowShape = e.arrowShape ?? STYLE_CONFIG_DEFAULTS.defaultEdgeStyle.arrowShape
    const arrowPosition = e.arrowPosition ?? STYLE_CONFIG_DEFAULTS.defaultEdgeStyle.arrowPosition

    return {
      id: e.id,
      source: e.sourceRef,
      target: e.targetRef,
      ...buildEdgeView({ lineMode, lineStyle, color, lineWidth, arrow, arrowSize, arrowShape, arrowPosition, weight: e.weight }),
      data: {
        relation: e.relation,
        relationLabel: e.relationLabel,
        weight: e.weight,
        lineMode,
        lineStyle,
        curveControl,
        color,
        lineWidth,
        arrow,
        arrowSize,
        arrowShape,
        arrowPosition,
        sourceAnchor: normalizeEdgeAnchor(e.sourceAnchor),
        targetAnchor: normalizeEdgeAnchor(e.targetAnchor),
        highlighted: e.highlighted ?? false,
        faded: e.faded ?? false,
      },
    }
  })
}
