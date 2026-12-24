import type { CardInfo, GraphMeta, KBEdge } from './model'
import type { EdgeLineMode, EdgeLineStyle, EdgeArrowShape, EdgeArrowPosition, EdgeRelation, EdgeWeight, KnowledgeNodeStyle, GraphNodeKind } from '../../types'
import { EDGE_ARROW_SIZE_LIMIT, EDGE_LINE_WIDTH_LIMIT, clampNumber } from '../style/styleConstraints.ts'
import { normalizeEdgeAnchor } from './edgeAnchors.ts'
import { normalizeCurveControl } from './edgeCurve.ts'
import { normalizeLinkedDocuments } from './linkedDocuments.ts'
import { normalizeEdgeRelationLabel, readEdgeRelationId } from './edgeRelations.ts'
import { normalizeTreeOrder } from './treeOrder.ts'
import { normalizeContainerRef } from './containerRef.ts'
import { normalizeCanvasGridSize } from './canvasGrid.ts'
import { normalizeNodeGroups } from './nodeGroups.ts'

const DEFAULT_VIEWPORT = { zoom: 1, pan: { x: 0, y: 0 } }
const DEFAULT_NODE_SIZE = { width: 120, height: 52 }

// 保存热路径缓存：同一份未变化的 node/edge 对象在多次保存间复用 normalizeGraphMeta
// 的结果，使下游 convertGraphToDB / planLayoutPatch 可以按引用短路，跳过整图重建与深比较。
// 只在输入自带显式 id 时缓存（缺 id 时结果依赖 map key，不适合按对象复用）。
const normalizedNodeCache = new WeakMap<object, GraphMeta['nodes'][string]>()
const normalizedEdgeCache = new WeakMap<object, KBEdge>()
// 整容器缓存：graphMapper 复用同一批节点表/边数组引用时，整张 normalized 节点表 /
// 边数组也可直接复用，避免每次保存重新遍历 4000 节点 / 3800 边做重复字段校验。
const normalizedNodesMapCache = new WeakMap<object, GraphMeta['nodes']>()
const normalizedEdgesArrayCache = new WeakMap<object, KBEdge[]>()
// 增量保存管线已按同一套规则完成归一化；storage service 落盘前再次归一化时直接复用对象，
// 避免重新遍历整图。只有显式标记的对象命中，普通输入仍走完整归一化。
const preNormalizedGraphMeta = new WeakSet<object>()
// 增量投影的 GraphMeta.nodes 是懒物化 getter；保存链路只做计数埋点时不应触发整表物化。
const graphMetaCounts = new WeakMap<object, { nodeCount: number; edgeCount: number }>()

export function markGraphMetaNormalized(meta: GraphMeta): GraphMeta {
  preNormalizedGraphMeta.add(meta)
  return meta
}

export function isGraphMetaNormalized(meta: GraphMeta | null | undefined): boolean {
  return !!meta && typeof meta === 'object' && preNormalizedGraphMeta.has(meta)
}

export function setGraphMetaCounts(meta: GraphMeta, counts: { nodeCount: number; edgeCount: number }): void {
  graphMetaCounts.set(meta, counts)
}

export function readGraphMetaCounts(meta: GraphMeta): { nodeCount: number; edgeCount: number } {
  const cached = graphMetaCounts.get(meta)
  if (cached) return cached
  return {
    nodeCount: Object.keys(meta?.nodes ?? {}).length,
    edgeCount: Array.isArray(meta?.edges) ? meta.edges.length : 0,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function asFiniteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function asString(value: unknown, fallback: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  return text || fallback
}

function normalizePoint(value: unknown, fallback: { x: number; y: number }) {
  if (!isRecord(value)) return fallback
  return {
    x: asFiniteNumber(value.x, fallback.x),
    y: asFiniteNumber(value.y, fallback.y),
  }
}

/**
 * 【用户决策 2026-11-08】磁盘已完成物理迁移，落盘值恒为两值之一。
 * 本函数是读写共用的落盘边界，统一走 readEdgeRelationId：
 *   - 旧档 / 导入 / 恢复备份里的中文值、四种旧内置 id、rel_* 都在这里自愈；
 *   - 任何未知值一律回退「关联」，保证写回磁盘的绝不会是脏字符串。
 */
export function normalizeRelation(value: unknown): EdgeRelation {
  return readEdgeRelationId(value)
}

export function normalizeWeight(value: unknown): EdgeWeight {
  return value === 'main' || value === 'minor' ? value : 'minor'
}

export function normalizeLineMode(value: unknown): EdgeLineMode | undefined {
  return value === 'smoothstep' || value === 'straight' || value === 'curve' ? value : undefined
}

export function normalizeLineStyle(value: unknown): EdgeLineStyle | undefined {
  return value === 'solid' || value === 'dashed' ? value : undefined
}

export function normalizeArrowShape(value: unknown): EdgeArrowShape | undefined {
  return value === 'solid' || value === 'hollow' ? value : undefined
}

export function normalizeArrowPosition(value: unknown): EdgeArrowPosition | undefined {
  return value === 'end' || value === 'start' || value === 'both' ? value : undefined
}

export function normalizeLineWidth(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return clampNumber(value, EDGE_LINE_WIDTH_LIMIT.min, EDGE_LINE_WIDTH_LIMIT.max)
}

export function normalizeArrowSize(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return clampNumber(value, EDGE_ARROW_SIZE_LIMIT.min, EDGE_ARROW_SIZE_LIMIT.max)
}

/** P1：只放行已知枚举，未知值回落 undefined（等价 knowledge），避免脏值污染磁盘。 */
export function normalizeNodeKind(value: unknown): GraphNodeKind | undefined {
  return value === 'knowledge' || value === 'shape' || value === 'container' ? value : undefined
}

export function normalizeCard(value: unknown, fallbackRef: string): CardInfo {
  const card = isRecord(value) ? value : {}
  const ref = asString(card.ref, fallbackRef)
  return {
    ref,
    name: asString(card.name, ref),
    updatedAt: typeof card.updatedAt === 'string' ? card.updatedAt : undefined,
  }
}

export function normalizeNodeStyle(value: unknown): KnowledgeNodeStyle | undefined {
  if (!isRecord(value)) return undefined
  const style: KnowledgeNodeStyle = {}
  if (Number.isFinite(value.headerFontSize)) style.headerFontSize = value.headerFontSize as number
  if (Number.isFinite(value.bodyFontSize)) style.bodyFontSize = value.bodyFontSize as number
  if (typeof value.headerColor === 'string') style.headerColor = value.headerColor
  if (typeof value.headerBackgroundColor === 'string') style.headerBackgroundColor = value.headerBackgroundColor
  if (value.headerFontWeight === 'normal' || value.headerFontWeight === 'bold') style.headerFontWeight = value.headerFontWeight
  if (value.headerFontStyle === 'normal' || value.headerFontStyle === 'italic') style.headerFontStyle = value.headerFontStyle
  // 标题文字对齐也是模板级外观：老档散装快照放行后才能被惰性迁移识别并清理。
  if (value.headerTextAlign === 'left' || value.headerTextAlign === 'center' || value.headerTextAlign === 'right') style.headerTextAlign = value.headerTextAlign
  if (typeof value.borderColor === 'string') style.borderColor = value.borderColor
  if (Number.isFinite(value.borderWidth)) style.borderWidth = value.borderWidth as number
  if (Number.isFinite(value.borderRadius)) style.borderRadius = value.borderRadius as number
  // 标题显隐 / 排布方向是节点级配置，随 nodeStyle 一起读写磁盘；漏放行会「画面生效、刷新即丢」。
  if (typeof value.showNodeTitle === 'boolean') style.showNodeTitle = value.showNodeTitle
  if (value.titleLayout === 'horizontal' || value.titleLayout === 'vertical') style.titleLayout = value.titleLayout
  return Object.keys(style).length > 0 ? style : undefined
}

export function normalizeGraphMeta(input: unknown): GraphMeta {
  if (isRecord(input) && preNormalizedGraphMeta.has(input)) return input as unknown as GraphMeta
  const raw = isRecord(input) ? input : {}
  // 组表归一化：矩形脏的组整条丢弃（没有矩形就画不出框、也没有任何成员）。
  const groups = normalizeNodeGroups(raw.groups)
  const rawNodesRecord = isRecord(raw.nodes) ? raw.nodes : null
  const cachedNodesMap = rawNodesRecord ? normalizedNodesMapCache.get(rawNodesRecord) : undefined
  let nodes: GraphMeta['nodes']
  if (cachedNodesMap) {
    nodes = cachedNodesMap
  } else {
    nodes = {}
    const rawNodes = rawNodesRecord ?? {}
    for (const [key, rawNode] of Object.entries(rawNodes)) {
      if (!isRecord(rawNode)) continue
      const explicitId = typeof rawNode.id === 'string' ? rawNode.id.trim() : ''
      const id = explicitId || key
      if (!id) continue
      if (explicitId) {
        const cached = normalizedNodeCache.get(rawNode)
        if (cached) {
          nodes[id] = cached
          continue
        }
      }
      const card = normalizeCard(rawNode.card, id)
      const normalizedNode: GraphMeta['nodes'][string] = {
        id,
        card,
        kind: normalizeNodeKind(rawNode.kind),
        container: normalizeContainerRef(rawNode.container),
        height: asFiniteNumber(rawNode.height, DEFAULT_NODE_SIZE.height),
        width: asFiniteNumber(rawNode.width, DEFAULT_NODE_SIZE.width),
        widthMode: rawNode.widthMode === 'manual' ? 'manual' : (rawNode.widthMode === 'auto' ? 'auto' : undefined),
        heightMode: rawNode.heightMode === 'manual' ? 'manual' : (rawNode.heightMode === 'auto' ? 'auto' : undefined),
        position: isRecord(rawNode.position)
          ? normalizePoint(rawNode.position, { x: 0, y: 0 })
          : undefined,
        color: typeof rawNode.color === 'string' ? rawNode.color : undefined,
        style: normalizeNodeStyle(rawNode.style),
        // 模板引用必须显式放行：读写两端都过 normalizeGraphMeta，漏在这里会让
        // 切模板「画面生效、刷新即丢」。老档没有该字段时保持 undefined，由首载惰性迁移补齐。
        templateId: typeof rawNode.templateId === 'string' && rawNode.templateId
          ? rawNode.templateId
          : undefined,
        emojis: Array.isArray(rawNode.emojis) ? rawNode.emojis.filter((emoji): emoji is string => typeof emoji === 'string') : undefined,
        linkedDocuments: normalizeLinkedDocuments(rawNode.linkedDocuments),
        treeOrder: normalizeTreeOrder(rawNode.treeOrder),
        // 节点正文主文档指针：读写两端都过 normalizeGraphMeta，漏在这里会让
        // _graph.json 永远没有该字段（画面生效但刷新即丢），必须显式放行。
        primaryDocumentId: typeof rawNode.primaryDocumentId === 'string' && rawNode.primaryDocumentId
          ? rawNode.primaryDocumentId
          : undefined,
        // 显式归属必须双向放行：只写不读会「编入后刷新即丢」，只读不写会画面生效却不落盘。
        // 老档没有该字段时保持 undefined（= 不属于任何组），不做任何迁移。
        groupId: typeof rawNode.groupId === 'string' && rawNode.groupId ? rawNode.groupId : undefined,
      }
      if (explicitId) normalizedNodeCache.set(rawNode, normalizedNode)
      nodes[id] = normalizedNode
    }
    if (rawNodesRecord) normalizedNodesMapCache.set(rawNodesRecord, nodes)
  }

  const rawEdges = Array.isArray(raw.edges) ? raw.edges : null
  const cachedEdgesArray = rawEdges ? normalizedEdgesArrayCache.get(rawEdges) : undefined
  let edges: KBEdge[]
  if (cachedEdgesArray) {
    edges = cachedEdgesArray
  } else {
    edges = []
    const edgeIds = new Set<string>()
    for (const rawEdge of rawEdges ?? []) {
      if (!isRecord(rawEdge)) continue
      const id = typeof rawEdge.id === 'string' ? rawEdge.id.trim() : ''
      if (!id || edgeIds.has(id)) continue
      const cachedEdge = normalizedEdgeCache.get(rawEdge)
      if (cachedEdge) {
        edgeIds.add(id)
        edges.push(cachedEdge)
        continue
      }
      const source = normalizeCard(rawEdge.source, '')
      const target = normalizeCard(rawEdge.target, '')
      if (!source.ref || !target.ref) continue

      const normalizedEdge: KBEdge = {
        id,
        source,
        target,
        relation: normalizeRelation(rawEdge.relation),
        relationLabel: normalizeEdgeRelationLabel(rawEdge.relationLabel),
        weight: normalizeWeight(rawEdge.weight),
        lineMode: normalizeLineMode(rawEdge.lineMode),
        lineStyle: normalizeLineStyle(rawEdge.lineStyle),
        color: typeof rawEdge.color === 'string' ? rawEdge.color : undefined,
        arrow: typeof rawEdge.arrow === 'boolean' ? rawEdge.arrow : undefined,
        lineWidth: normalizeLineWidth(rawEdge.lineWidth),
        arrowSize: normalizeArrowSize(rawEdge.arrowSize),
        arrowShape: normalizeArrowShape(rawEdge.arrowShape),
        arrowPosition: normalizeArrowPosition(rawEdge.arrowPosition),
        curveControl: normalizeCurveControl(rawEdge.curveControl, rawEdge.curveBend),
        sourceAnchor: normalizeEdgeAnchor(rawEdge.sourceAnchor),
        targetAnchor: normalizeEdgeAnchor(rawEdge.targetAnchor),
        highlighted: typeof rawEdge.highlighted === 'boolean' ? rawEdge.highlighted : undefined,
        faded: typeof rawEdge.faded === 'boolean' ? rawEdge.faded : undefined,
      }
      normalizedEdgeCache.set(rawEdge, normalizedEdge)
      edgeIds.add(id)
      edges.push(normalizedEdge)
    }
    if (rawEdges) normalizedEdgesArrayCache.set(rawEdges, edges)
  }

  const rawViewport = isRecord(raw.viewport) ? raw.viewport : {}
  return {
    nodes,
    edges,
    viewport: {
      zoom: asFiniteNumber(rawViewport.zoom, DEFAULT_VIEWPORT.zoom),
      pan: normalizePoint(rawViewport.pan, DEFAULT_VIEWPORT.pan),
    },
    // 房间级格子尺寸：顶层字段，读写两端都过这里，漏放行会让设置刷新即丢。
    grid: normalizeCanvasGridSize(raw.grid),
    // 房间级组表：矩形是落盘真源，成员与嵌套层级全部由矩形几何派生。
    groups,
  }
}
