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
function normalizeRelation(value: unknown): EdgeRelation {
  return readEdgeRelationId(value)
}

function normalizeWeight(value: unknown): EdgeWeight {
  return value === 'main' || value === 'minor' ? value : 'minor'
}

function normalizeLineMode(value: unknown): EdgeLineMode | undefined {
  return value === 'smoothstep' || value === 'straight' || value === 'curve' ? value : undefined
}

function normalizeLineStyle(value: unknown): EdgeLineStyle | undefined {
  return value === 'solid' || value === 'dashed' ? value : undefined
}

function normalizeArrowShape(value: unknown): EdgeArrowShape | undefined {
  return value === 'solid' || value === 'hollow' ? value : undefined
}

function normalizeArrowPosition(value: unknown): EdgeArrowPosition | undefined {
  return value === 'end' || value === 'start' || value === 'both' ? value : undefined
}

function normalizeLineWidth(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return clampNumber(value, EDGE_LINE_WIDTH_LIMIT.min, EDGE_LINE_WIDTH_LIMIT.max)
}

function normalizeArrowSize(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return clampNumber(value, EDGE_ARROW_SIZE_LIMIT.min, EDGE_ARROW_SIZE_LIMIT.max)
}

/** P1：只放行已知枚举，未知值回落 undefined（等价 knowledge），避免脏值污染磁盘。 */
function normalizeNodeKind(value: unknown): GraphNodeKind | undefined {
  return value === 'knowledge' || value === 'shape' || value === 'container' ? value : undefined
}

function normalizeCard(value: unknown, fallbackRef: string): CardInfo {
  const card = isRecord(value) ? value : {}
  const ref = asString(card.ref, fallbackRef)
  return {
    ref,
    name: asString(card.name, ref),
    updatedAt: typeof card.updatedAt === 'string' ? card.updatedAt : undefined,
  }
}

function normalizeNodeStyle(value: unknown): KnowledgeNodeStyle | undefined {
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
  const raw = isRecord(input) ? input : {}
  const rawNodes = isRecord(raw.nodes) ? raw.nodes : {}
  // 组表归一化：矩形脏的组整条丢弃（没有矩形就画不出框、也没有任何成员）。
  const groups = normalizeNodeGroups(raw.groups)
  const nodes: GraphMeta['nodes'] = {}

  for (const [key, rawNode] of Object.entries(rawNodes)) {
    if (!isRecord(rawNode)) continue
    const id = asString(rawNode.id, key)
    if (!id) continue
    const card = normalizeCard(rawNode.card, id)
    nodes[id] = {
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
  }

  const edgeIds = new Set<string>()
  const rawEdges = Array.isArray(raw.edges) ? raw.edges : []
  const edges: KBEdge[] = []

  for (const rawEdge of rawEdges) {
    if (!isRecord(rawEdge)) continue
    const id = asString(rawEdge.id, '')
    if (!id || edgeIds.has(id)) continue
    const source = normalizeCard(rawEdge.source, '')
    const target = normalizeCard(rawEdge.target, '')
    if (!source.ref || !target.ref) continue

    edgeIds.add(id)
    edges.push({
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
    })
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
