import type { CardInfo, GraphMeta } from './model'
import { basenameRef, normalizeRef } from './path-utils'
import { normalizeEdgeAnchor } from './edgeAnchors'
import { normalizeLinkedDocuments } from './linkedDocuments'
import { normalizeContainerRef } from './containerRef'
import { normalizeEdgeRelationLabel, readEdgeRelationId } from './edgeRelations'
import { normalizeTreeOrder } from './treeOrder.ts'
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

export function graphMetaToRoomGraph(roomRef: string, meta: GraphMeta): RoomGraph {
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
      expanded: node.expanded,
      color: node.color,
      style: node.style,
      expandedWidth: node.expandedWidth,
      expandedHeight: node.expandedHeight,
      emojis: node.emojis,
      linkedDocuments: normalizeLinkedDocuments(node.linkedDocuments),
      treeOrder: normalizeTreeOrder(node.treeOrder),
      primaryDocumentId: node.primaryDocumentId,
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
  }
}

export function roomGraphToGraphMeta(graph: RoomGraph): GraphMeta {
  const nodes: GraphMeta['nodes'] = {}

  for (const node of Object.values(graph.nodes)) {
    nodes[node.id] = {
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
      expanded: node.expanded,
      color: node.color,
      style: node.style,
      expandedWidth: node.expandedWidth,
      expandedHeight: node.expandedHeight,
      emojis: node.emojis,
      linkedDocuments: normalizeLinkedDocuments(node.linkedDocuments),
      treeOrder: normalizeTreeOrder(node.treeOrder),
      primaryDocumentId: node.primaryDocumentId,
    }
  }

  return {
    nodes,
    edges: graph.edges.map((edge) => ({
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
    })),
    viewport: graph.viewport,
    grid: graph.grid,
  }
}
