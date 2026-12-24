import type { CardInfo, GraphMeta } from './model'
import { basenameRef, normalizeRef } from './path-utils'
import { normalizeEdgeAnchor } from './edgeAnchors'
import { normalizeLinkedDocuments } from './linkedDocuments'
import { normalizeContainerRef } from './containerRef'
import { normalizeEdgeRelationLabel, readEdgeRelationId } from './edgeRelations'
import { normalizeTreeOrder } from './treeOrder.ts'
import { isGraphMetaNormalized } from './normalizeGraphMeta'
import {
  DEFAULT_NODE_SIZE,
  DEFAULT_VIEWPORT,
  type GraphPoint,
  type RoomGraph,
  type RoomGraphEdge,
  type RoomGraphNode,
} from './model'

function isFinitePoint(value: unknown): value is GraphPoint {
  if (!value || typeof value !== 'object') return false
  const point = value as Partial<GraphPoint>
  return Number.isFinite(point.x) && Number.isFinite(point.y)
}

function normalizePoint(value: unknown, fallback: GraphPoint): GraphPoint {
  return isFinitePoint(value) ? { x: value.x, y: value.y } : fallback
}

// 保存热路径缓存：RoomGraph 节点/边是不可变对象（未变化的条目跨保存复用引用），
// 转换结果按输入引用缓存；正常化 / 落盘转换 / 差量比较因此可以对未改动项按引用短路。
type MetaNode = GraphMeta['nodes'][string]
type MetaEdge = GraphMeta['edges'][number]
const metaNodeCache = new WeakMap<RoomGraphNode, MetaNode>()
const metaEdgeCache = new WeakMap<RoomGraphEdge, MetaEdge>()
// 整容器缓存：未变化的节点表/边数组直接复用上次转换结果（viewport/group 保存与
// 单侧改动场景跨层复用同一引用，下游 normalize / DB 转换 / 差量比较按引用短路）。
const metaNodesByRoomNodes = new WeakMap<object, GraphMeta['nodes']>()
const metaEdgesByRoomEdges = new WeakMap<object, GraphMeta['edges']>()

function roomNodeToMetaNode(node: RoomGraphNode): MetaNode {
  const cached = metaNodeCache.get(node)
  if (cached) return cached
  const metaNode: MetaNode = {
    id: node.id,
    card: {
      ref: node.cardRef,
      name: node.name,
      updatedAt: undefined,
    } as CardInfo,
    kind: node.kind,
    container: normalizeContainerRef(node.container),
    height: node.size?.height ?? DEFAULT_NODE_SIZE.height,
    width: node.size?.width ?? DEFAULT_NODE_SIZE.width,
    widthMode: node.widthMode,
    heightMode: node.heightMode,
    position: node.position,
    color: node.color,
    style: node.style,
    templateId: node.templateId,
    emojis: node.emojis,
    linkedDocuments: normalizeLinkedDocuments(node.linkedDocuments),
    treeOrder: normalizeTreeOrder(node.treeOrder),
    primaryDocumentId: node.primaryDocumentId,
    groupId: node.groupId,
  }
  metaNodeCache.set(node, metaNode)
  return metaNode
}

function roomEdgeToMetaEdge(edge: RoomGraphEdge): MetaEdge {
  const cached = metaEdgeCache.get(edge)
  if (cached) return cached
  const metaEdge: MetaEdge = {
    id: edge.id,
    source: { ref: edge.sourceRef, name: '', updatedAt: undefined } as CardInfo,
    target: { ref: edge.targetRef, name: '', updatedAt: undefined } as CardInfo,
    relation: readEdgeRelationId(edge.relation),
    relationLabel: normalizeEdgeRelationLabel(edge.relationLabel),
    weight: edge.weight,
    lineMode: edge.lineMode,
    lineStyle: edge.lineStyle,
    color: edge.color,
    lineWidth: edge.lineWidth,
    arrow: edge.arrow,
    arrowSize: edge.arrowSize,
    arrowShape: edge.arrowShape,
    arrowPosition: edge.arrowPosition,
    curveControl: edge.curveControl,
    sourceAnchor: normalizeEdgeAnchor(edge.sourceAnchor),
    targetAnchor: normalizeEdgeAnchor(edge.targetAnchor),
    highlighted: edge.highlighted,
    faded: edge.faded,
  }
  metaEdgeCache.set(edge, metaEdge)
  return metaEdge
}

/**
 * 已归一化 GraphMeta 的直达投影：读盘链路 convertDBToGraph 已产出与
 * normalizeGraphMeta 同口径的对象，这里直接做字段搬运，不再逐字段重复校验/克隆。
 * 输出与下方通用路径逐字段一致（marker 只在完整归一化产物上生效）。
 */
function normalizedMetaToRoomGraph(roomRef: string, meta: GraphMeta): RoomGraph {
  const normalizedRoomRef = normalizeRef(roomRef)
  const nodes: Record<string, RoomGraphNode> = {}
  for (const [nodeKey, node] of Object.entries(meta.nodes ?? {})) {
    const id = normalizeRef(node.id || nodeKey)
    const cardRef = normalizeRef(node.card?.ref || id)
    nodes[id] = {
      id,
      cardRef,
      name: node.card?.name || basenameRef(cardRef) || basenameRef(id),
      kind: node.kind,
      container: node.container,
      position: node.position ? { x: node.position.x, y: node.position.y } : undefined,
      size: {
        width: Number.isFinite(node.width) ? node.width : DEFAULT_NODE_SIZE.width,
        height: Number.isFinite(node.height) ? node.height : DEFAULT_NODE_SIZE.height,
      },
      widthMode: node.widthMode,
      heightMode: node.heightMode,
      color: node.color,
      style: node.style,
      templateId: node.templateId,
      emojis: node.emojis,
      linkedDocuments: node.linkedDocuments,
      treeOrder: node.treeOrder,
      primaryDocumentId: node.primaryDocumentId,
      groupId: node.groupId,
    }
  }
  return {
    roomRef: normalizedRoomRef,
    nodes,
    edges: (meta.edges ?? []).map<RoomGraphEdge>((edge) => ({
      id: edge.id,
      sourceRef: normalizeRef(edge.source.ref),
      targetRef: normalizeRef(edge.target.ref),
      relation: edge.relation,
      relationLabel: edge.relationLabel,
      weight: edge.weight,
      lineMode: edge.lineMode,
      lineStyle: edge.lineStyle,
      color: edge.color,
      lineWidth: edge.lineWidth,
      arrow: edge.arrow,
      arrowSize: edge.arrowSize,
      arrowShape: edge.arrowShape,
      arrowPosition: edge.arrowPosition,
      curveControl: edge.curveControl,
      sourceAnchor: edge.sourceAnchor,
      targetAnchor: edge.targetAnchor,
      highlighted: edge.highlighted,
      faded: edge.faded,
    })),
    viewport: {
      zoom: Number.isFinite(meta.viewport?.zoom) ? meta.viewport.zoom : DEFAULT_VIEWPORT.zoom,
      pan: meta.viewport?.pan
        ? { x: meta.viewport.pan.x, y: meta.viewport.pan.y }
        : DEFAULT_VIEWPORT.pan,
    },
    grid: meta.grid,
    groups: meta.groups,
  }
}

export function graphMetaToRoomGraph(roomRef: string, meta: GraphMeta): RoomGraph {
  if (isGraphMetaNormalized(meta)) return normalizedMetaToRoomGraph(roomRef, meta)
  const nodes: Record<string, RoomGraphNode> = {}
  const normalizedRoomRef = normalizeRef(roomRef)

  for (const [nodeKey, node] of Object.entries(meta.nodes ?? {})) {
    const id = normalizeRef(node.id || nodeKey)
    const cardRef = normalizeRef(node.card?.ref || id)
    nodes[id] = {
      id,
      cardRef,
      name: node.card?.name || basenameRef(cardRef) || basenameRef(id),
      kind: node.kind,
      container: normalizeContainerRef(node.container),
      position: isFinitePoint(node.position) ? normalizePoint(node.position, { x: 0, y: 0 }) : undefined,
      size: {
        width: Number.isFinite(node.width) ? node.width : DEFAULT_NODE_SIZE.width,
        height: Number.isFinite(node.height) ? node.height : DEFAULT_NODE_SIZE.height,
      },
      widthMode: node.widthMode,
      heightMode: node.heightMode,
      color: node.color,
      style: node.style,
      templateId: node.templateId,
      emojis: node.emojis,
      linkedDocuments: normalizeLinkedDocuments(node.linkedDocuments),
      treeOrder: normalizeTreeOrder(node.treeOrder),
      primaryDocumentId: node.primaryDocumentId,
      groupId: node.groupId,
    }
  }

  return {
    roomRef: normalizedRoomRef,
    nodes,
    edges: (meta.edges ?? []).map<RoomGraphEdge>((edge) => ({
      id: edge.id,
      sourceRef: normalizeRef(edge.source.ref),
      targetRef: normalizeRef(edge.target.ref),
      relation: readEdgeRelationId(edge.relation),
      relationLabel: normalizeEdgeRelationLabel(edge.relationLabel),
      weight: edge.weight,
      lineMode: edge.lineMode,
      lineStyle: edge.lineStyle,
      color: edge.color,
      lineWidth: edge.lineWidth,
      arrow: edge.arrow,
      arrowSize: edge.arrowSize,
      arrowShape: edge.arrowShape,
      arrowPosition: edge.arrowPosition,
      curveControl: edge.curveControl,
      sourceAnchor: normalizeEdgeAnchor(edge.sourceAnchor),
      targetAnchor: normalizeEdgeAnchor(edge.targetAnchor),
      highlighted: edge.highlighted,
      faded: edge.faded,
    })),
    viewport: {
      zoom: Number.isFinite(meta.viewport?.zoom) ? meta.viewport.zoom : DEFAULT_VIEWPORT.zoom,
      pan: normalizePoint(meta.viewport?.pan, DEFAULT_VIEWPORT.pan),
    },
    grid: meta.grid,
    groups: meta.groups,
  }
}

export function roomGraphToGraphMeta(graph: RoomGraph): GraphMeta {
  let nodes = metaNodesByRoomNodes.get(graph.nodes)
  if (!nodes) {
    nodes = {}
    for (const node of Object.values(graph.nodes)) {
      nodes[node.id] = roomNodeToMetaNode(node)
    }
    metaNodesByRoomNodes.set(graph.nodes, nodes)
  }
  let edges = metaEdgesByRoomEdges.get(graph.edges)
  if (!edges) {
    edges = graph.edges.map(roomEdgeToMetaEdge)
    metaEdgesByRoomEdges.set(graph.edges, edges)
  }

  return {
    nodes,
    edges,
    viewport: graph.viewport,
    grid: graph.grid,
    groups: graph.groups,
  }
}
