/**
 * graphBuilder — Node/edge building utilities extracted from useGraph
 *
 * Responsibilities:
 * - Build React Flow nodes from graph metadata (with parallel child count reads)
 * - Build React Flow edges from graph metadata
 * - Serialize nodes+edges to _graph.json format
 */
import type { KnowledgeNode, KnowledgeEdge, KnowledgeNodeStyle } from '../../types'
import type { GraphMeta } from '../../core/storage'
import { basenameRef, normalizeRef, resolveRoomChildRef } from '../../domain/graph/path-utils'
import { graphMetaToRoomGraph, roomGraphToGraphMeta } from '../../domain/graph/graphMapper'
import { isGraphMetaNormalized } from '../../domain/graph/normalizeGraphMeta'
import { type RoomGraph, type RoomGraphEdge, type RoomGraphNode } from '../../domain/graph/model'
import type { NodeGroup } from '../../domain/graph/nodeGroups'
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

/**
 * 保存热路径缓存：图 store 的节点/边更新是不可变替换（拖拽/编辑只换被改的条目），
 * 因此未变化的节点/边可以在多次保存之间复用同一层转换结果；下游 normalize /
 * convertGraphToDB / 差量规划都按引用短路，未改动节点不再重复做字段投影与深比较。
 * WeakMap 按源对象弱引用，旧版本节点离开 store 后自动回收。
 */
interface CachedRoomNode {
  gridKey: string
  node: RoomGraphNode
}
const roomNodeCache = new WeakMap<KnowledgeNode, CachedRoomNode>()
const roomEdgeCache = new WeakMap<KnowledgeEdge, RoomGraphEdge>()
// 整数组缓存：视口/组表保存时 nodes/edges 数组引用不变，直接复用上一轮映射；
// 拖拽节点时 edges 数组引用不变，仍可省掉 3800 条边的逐条投影。
const roomNodesByInput = new WeakMap<KnowledgeNode[], { gridKey: string; nodes: RoomGraph['nodes'] }>()
const roomEdgesByInput = new WeakMap<KnowledgeEdge[], RoomGraphEdge[]>()

function toRoomGraphNode(
  node: KnowledgeNode,
  fallbackSize: { width: number; height: number },
  gridKey: string,
): RoomGraphNode {
  const cached = roomNodeCache.get(node)
  if (cached && cached.gridKey === gridKey) return cached.node
  const currentWidth = node.width ?? node.initialWidth ?? node.measured?.width ?? fallbackSize.width
  const currentHeight = node.height ?? node.initialHeight ?? node.measured?.height ?? fallbackSize.height
  // 节点只有一份尺寸：没有展开 / 折叠两套状态，落盘写的就是当前尺寸。
  const roomNode: RoomGraphNode = {
    id: node.id,
    cardRef: node.id,
    name: node.data.label,
    // P1：kind 随 node.data 一路写进 RoomGraphNode → GraphMeta.nodes → _graph.json。
    kind: node.data.kind,
    // 容器载荷指针同样随节点写盘；只放在 node.data 里会在刷新后丢失。
    container: normalizeContainerRef(node.data.container),
    position: node.position,
    size: {
      width: currentWidth,
      height: currentHeight,
    },
    // 手动尺寸模式必须随节点写回 _graph.json。NodeResizer 结束拖拽时
    // applyNodeDimensionChanges 会把 widthMode/heightMode 切成 manual 放进 node.data，
    // 这里漏写的话磁盘里永远没有标记，重开知识库后 useKnowledgeCardModel 按缺省
    // 'auto' 用文本测量尺寸渲染，auto-size effect 还会把落盘的自定义宽高覆盖掉。
    widthMode: node.data.widthMode,
    heightMode: node.data.heightMode,
    color: node.data.domainColor,
    style: node.data.nodeStyle,
    // 模板引用必须随节点写回 _graph.json；只放在 node.data 里会在刷新后丢失。
    templateId: node.data.templateId,
    emojis: node.data.emojis,
    // 关联文档必须随节点一起写回 _graph.json；只放在 node.data 里会在刷新后丢失。
    linkedDocuments: normalizeLinkedDocuments(node.data.linkedDocuments),
    // 顺序字段同样随节点一起写回；只放在运行时状态里会在刷新后丢失。
    treeOrder: normalizeTreeOrder(node.data.treeOrder),
    // 节点正文文档指针必须随节点写回 _graph.json；只放在 node.data 里刷新后会丢。
    primaryDocumentId: node.data.primaryDocumentId,
    // 显式归属必须随节点写回 _graph.json；只放在 node.data 里刷新后会丢。
    groupId: node.data.groupId,
  }
  roomNodeCache.set(node, { gridKey, node: roomNode })
  return roomNode
}

function toRoomGraphEdge(e: KnowledgeEdge): RoomGraphEdge {
  const cached = roomEdgeCache.get(e)
  if (cached) return cached
  const roomEdge: RoomGraphEdge = {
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
  }
  roomEdgeCache.set(e, roomEdge)
  return roomEdge
}

/** Convert nodes+edges to adapter GraphMeta format */
export function buildMetaFromNodesEdges(
  nodes: KnowledgeNode[],
  edges: KnowledgeEdge[],
  viewport?: { zoom: number; pan: { x: number; y: number } } | null,
  grid?: CanvasGridSize,
  groups?: Record<string, NodeGroup>
): GraphMeta {
  const fallbackSize = gridCellsToDimensions(
    STYLE_CONFIG_DEFAULTS.defaultNodeSize,
    grid ?? DEFAULT_CANVAS_GRID_SIZE,
  )
  const gridKey = `${fallbackSize.width}x${fallbackSize.height}`
  const cachedNodes = roomNodesByInput.get(nodes)
  let roomNodes = cachedNodes && cachedNodes.gridKey === gridKey ? cachedNodes.nodes : null
  if (!roomNodes) {
    roomNodes = {}
    for (const node of nodes) {
      roomNodes[node.id] = toRoomGraphNode(node, fallbackSize, gridKey)
    }
    roomNodesByInput.set(nodes, { gridKey, nodes: roomNodes })
  }
  let roomEdges = roomEdgesByInput.get(edges)
  if (!roomEdges) {
    roomEdges = edges.map(toRoomGraphEdge)
    roomEdgesByInput.set(edges, roomEdges)
  }
  return roomGraphToGraphMeta({
    roomRef: '',
    nodes: roomNodes,
    edges: roomEdges,
    viewport: viewport ?? { zoom: 1, pan: { x: 0, y: 0 } },
    grid,
    // 组表是房间级顶层字段（矩形是落盘真源）：v2 索引原样透传，主进程无需感知。
    groups,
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
  /** 新建节点继承的模板（= 模板库当前默认模板），由调用方从 store 注入，保持本函数零 IO。 */
  templateId?: string
  /** 「在组内新建」的显式归属：建好就属于该组，且随乐观插入的节点一起写盘。 */
  groupId?: string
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
        ...(options.groupId ? { groupId: options.groupId } : {}),
      },
    },
    edges: [],
    viewport: { zoom: 1, pan: { x: 0, y: 0 } },
  }, {}, kbPath)
  return {
    ...node,
    selected: true,
    data: {
      ...(editTitle ? { ...node.data, titleEditRequested: true } : { ...node.data }),
      // 模板引用必须随乐观插入的节点一起进内存，否则后台写盘时新建节点会退回
      // 「无 templateId → 旧默认样式」的兼容分支，和模板库的默认模板不一致。
      ...(options.templateId ? { templateId: options.templateId } : {}),
    },
  }
}

function buildNodesFromNormalizedMeta(
  dirPath: string,
  meta: GraphMeta,
  summaries: Record<string, BuildNodeSummary>,
  kbPath: string,
): KnowledgeNode[] {
  const entries = Object.entries(meta.nodes ?? {})
  const nodeCount = entries.length
  const spacingX = Math.max(60, 200 - nodeCount * 5)
  const spacingY = Math.max(50, 120 - nodeCount * 3)
  return entries.map(([nodeKey, node], i) => {
    const nodeId = normalizeRef(node.id || nodeKey)
    const cardRef = normalizeRef(node.card?.ref || nodeId)
    const childPath = resolveRoomChildRef(dirPath, cardRef || nodeId)
    const summary = summaries[childPath] ?? { childCount: 0, hasDetail: false }
    const saved = summary.position
    const position = node.position
      ? { x: node.position.x, y: node.position.y }
      : saved ?? { x: 50 + i * spacingX, y: 50 + i * spacingY }
    return {
      id: nodeId,
      type: node.kind === 'container' ? 'containerCard' : 'knowledgeCard',
      position,
      width: node.width,
      height: node.height,
      data: {
        label: node.card?.name || basenameRef(childPath),
        kind: node.kind,
        container: node.container,
        parent: dirPath || kbPath || undefined,
        cardRef: cardRef || nodeId,
        domainColor: node.color,
        childCount: summary.childCount,
        hasContent: false,
        hasDetail: summary.hasDetail,
        primaryDocumentId: node.primaryDocumentId,
        nodeStyle: node.style,
        templateId: node.templateId,
        widthMode: node.widthMode,
        heightMode: node.heightMode,
        emojis: node.emojis,
        linkedDocuments: node.linkedDocuments,
        treeOrder: node.treeOrder,
        groupId: node.groupId,
      },
    }
  })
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
  if (!roomGraphOverride && isGraphMetaNormalized(meta)) {
    return buildNodesFromNormalizedMeta(dirPath, meta, summaries, kbPath)
  }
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
      width: roomNode.size?.width,
      height: roomNode.size?.height,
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
        templateId: roomNode.templateId,
        widthMode: roomNode.widthMode,
        heightMode: roomNode.heightMode,
        emojis: roomNode.emojis,
        linkedDocuments: roomNode.linkedDocuments,
        treeOrder: roomNode.treeOrder,
        groupId: roomNode.groupId,
      },
    }
  })
}

/** Build React Flow edges from graph metadata */
/** 节点级可写补丁：模板引用 + 不属于模板的排版配置（显示标题 / 横竖向）。 */
export interface NodeTemplatePatch {
  templateId?: string
  showNodeTitle?: boolean
  titleLayout?: 'horizontal' | 'vertical'
}

/**
 * 模板化改造 P2：批量切模板 / 改节点级排版，一次遍历一次 setNodes。
 * 只碰 templateId 与 nodeStyle 里的两个排版键，旧档残留的外观快照原样保留
 * （P4 才会惰性清理），绝不在这里写散装外观。
 */
export function applyNodeTemplatePatch(
  nodes: KnowledgeNode[],
  nodeIds: string[],
  patch: NodeTemplatePatch,
): KnowledgeNode[] | null {
  const ids = new Set(nodeIds)
  let changed = false
  const next = nodes.map((node) => {
    if (!ids.has(node.id)) return node
    const data = node.data
    let nextData = data
    if (patch.templateId !== undefined && data.templateId !== patch.templateId) {
      nextData = { ...nextData, templateId: patch.templateId }
    }
    if (patch.showNodeTitle !== undefined || patch.titleLayout !== undefined) {
      const style: KnowledgeNodeStyle = { ...(data.nodeStyle ?? {}) }
      if (patch.showNodeTitle !== undefined) style.showNodeTitle = patch.showNodeTitle
      if (patch.titleLayout !== undefined) style.titleLayout = patch.titleLayout
      nextData = { ...nextData, nodeStyle: style }
    }
    if (nextData === data) return node
    changed = true
    return { ...node, data: nextData }
  })
  return changed ? next : null
}

function buildEdgesFromNormalizedMeta(meta: GraphMeta): KnowledgeEdge[] {
  return (meta.edges ?? []).map((e) => {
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
      source: normalizeRef(e.source.ref),
      target: normalizeRef(e.target.ref),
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
        sourceAnchor: e.sourceAnchor,
        targetAnchor: e.targetAnchor,
        highlighted: e.highlighted ?? false,
        faded: e.faded ?? false,
      },
    }
  })
}

export function buildEdges(meta: GraphMeta, dirPath = '', roomGraphOverride?: RoomGraph): KnowledgeEdge[] {
  if (!roomGraphOverride && isGraphMetaNormalized(meta)) return buildEdgesFromNormalizedMeta(meta)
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
