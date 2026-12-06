import type { EdgeRelation, EdgeWeight, EdgeLineMode, EdgeLineStyle, EdgeArrowShape, EdgeArrowPosition, KnowledgeNodeStyle, NodeSizingMode, GraphNodeKind, ContainerRef } from '../../types'
import type { EdgeAnchor } from './edgeAnchors'
import type { CurveControl } from './edgeCurve'
import type { LinkedDocumentRef } from './linkedDocuments'
import type { CanvasGridSize } from './canvasGrid.ts'

export interface CardInfo {
  ref: string
  name: string
  updatedAt?: string
}

export interface GraphPoint {
  x: number
  y: number
}

export interface GraphSize {
  width: number
  height: number
}

export interface RoomGraphNode {
  id: string
  cardRef: string
  name: string
  /** P1 schema 预留：知识节点 / 纯画布图形节点，缺省 = knowledge */
  kind?: GraphNodeKind
  /** 容器载荷指针；随 GraphMeta 全链路往返 */
  container?: ContainerRef
  position?: GraphPoint
  size?: GraphSize
  widthMode?: NodeSizingMode
  heightMode?: NodeSizingMode
  expanded?: boolean
  color?: string
  style?: KnowledgeNodeStyle
  expandedWidth?: number
  expandedHeight?: number
  emojis?: string[]
  /** 关联到别处已有文档；不参与布局，不进格式刷 */
  linkedDocuments?: LinkedDocumentRef[]
  /** 节点正文文档（全库 docId）：画布节点只读预览它，右栏文档列表置顶并标记 */
  primaryDocumentId?: string
  /** 左侧节点树同级顺序；缺省 = 按遍历顺序追加尾部 */
  treeOrder?: number
}

export interface RoomGraphEdge {
  id: string
  sourceRef: string
  targetRef: string
  relation: EdgeRelation
  /** 本条连线的自定义关系名；随 GraphMeta 全链路往返 */
  relationLabel?: string
  weight: EdgeWeight
  lineMode?: EdgeLineMode
  lineStyle?: EdgeLineStyle
  color?: string
  /** 线条粗细（px） */
  lineWidth?: number
  arrow?: boolean
  /** 箭头长度（px） */
  arrowSize?: number
  arrowShape?: EdgeArrowShape
  arrowPosition?: EdgeArrowPosition
  /** 曲线弯曲度：归一化 [-1, 1]，0 ≈ 直线；仅 lineMode='curve' 时生效 */
  curveControl?: CurveControl | null
  /** 起点端 / 终点端锚点（节点边框上的归一化位置，只决定出线位置），绑定在本条边上 */
  sourceAnchor?: EdgeAnchor | null
  targetAnchor?: EdgeAnchor | null
  highlighted?: boolean
  faded?: boolean
}

export interface RoomGraphViewport {
  zoom: number
  pan: GraphPoint
}

export interface KBNode {
  id: string
  card: CardInfo
  /** P1 schema 预留，缺省 = knowledge；随 GraphMeta 全链路往返 */
  kind?: GraphNodeKind
  /** 容器载荷指针；随 GraphMeta 全链路往返 */
  container?: ContainerRef
  height: number
  width: number
  widthMode?: NodeSizingMode
  heightMode?: NodeSizingMode
  position?: GraphPoint
  expanded?: boolean
  color?: string
  style?: KnowledgeNodeStyle
  expandedWidth?: number
  expandedHeight?: number
  emojis?: string[]
  /** 关联到别处已有文档；随 GraphMeta 全链路往返 */
  linkedDocuments?: LinkedDocumentRef[]
  /** 节点正文文档（全库 docId）；随 GraphMeta 全链路往返 */
  primaryDocumentId?: string
  /** 左侧节点树同级顺序；随 GraphMeta 全链路往返 */
  treeOrder?: number
}

export interface KBEdge {
  id: string
  source: CardInfo
  target: CardInfo
  relation: EdgeRelation
  /** 本条连线的自定义关系名；缺省 = 用全局关系定义名 */
  relationLabel?: string
  weight: EdgeWeight
  lineMode?: EdgeLineMode
  lineStyle?: EdgeLineStyle
  color?: string
  /** 线条粗细（px） */
  lineWidth?: number
  arrow?: boolean
  /** 箭头长度（px） */
  arrowSize?: number
  arrowShape?: EdgeArrowShape
  arrowPosition?: EdgeArrowPosition
  /** 曲线弯曲度：归一化 [-1, 1]，0 ≈ 直线；仅 lineMode='curve' 时生效 */
  curveControl?: CurveControl | null
  /** 起点端 / 终点端锚点（节点边框上的归一化位置，只决定出线位置），绑定在本条边上 */
  sourceAnchor?: EdgeAnchor | null
  targetAnchor?: EdgeAnchor | null
  highlighted?: boolean
  faded?: boolean
}

export interface GraphMeta {
  nodes: Record<string, KBNode>
  edges: KBEdge[]
  viewport: RoomGraphViewport
  /** 房间级格子尺寸（画布像素）。缺省/旧档 = DEFAULT_CANVAS_GRID_SIZE。 */
  grid?: CanvasGridSize
}

export interface RoomGraph {
  roomRef: string
  nodes: Record<string, RoomGraphNode>
  edges: RoomGraphEdge[]
  viewport: RoomGraphViewport
  grid?: CanvasGridSize
}

export const DEFAULT_VIEWPORT: RoomGraphViewport = {
  zoom: 1,
  pan: { x: 0, y: 0 },
}

export const DEFAULT_NODE_SIZE: GraphSize = {
  width: 120,
  height: 52,
}
