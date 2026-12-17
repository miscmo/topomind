/**
 * GraphContext — Single source of truth for graph state
 *
 * All components that need graph state MUST use this context
 * instead of calling useGraph() directly. Calling useGraph()
 * multiple times creates independent React state instances,
 * causing fragmented and inconsistent graph state.
 */
import { createContext, useContext, useMemo, type Context } from 'react'
import { useGraph } from '../hooks/useGraph'
import type { KnowledgeNodeData, EdgeRelation, EdgeWeight, EdgeStylePatch } from '../types'
import type { EdgeAnchorPatch } from '../domain/graph/edgeAnchors'
import type { CanvasGridSize } from '../domain/graph/canvasGrid'
import type { GroupCellRect } from '../domain/graph/nodeGroups'
import type {
  CellRegion,
  CellRegionShiftDirection,
  CellRegionShiftPlan,
} from '../domain/graph/cellRegionShift'
import type { Node, Edge, NodeChange, EdgeChange, Connection, FinalConnectionState } from '@xyflow/react'

export interface GraphContextValue {
  // Room lifecycle
  loadRoom: (dirPath: string) => Promise<void>
  /** 原地刷新会话当前房间（不切房间、不跳相机）；跨房间移动的撤销/前进专用 */
  refreshCurrentRoom: () => Promise<void>
  navigateBack: () => Promise<void>
  navigateToRoom: (index: number) => Promise<void>
  navigateToRoot: () => Promise<void>

  // React Flow handlers — typed with proper Node<KnowledgeNodeData> signatures
  onNodesChange: (changes: NodeChange[]) => void
  onEdgesChange: (changes: EdgeChange[]) => void
  onConnect: (connection: Connection) => void
  onNodeClick: (event: React.MouseEvent, node: Node<KnowledgeNodeData>) => void
  onEdgeClick: (event: React.MouseEvent, edge: Edge) => void
  selectEdge: (edgeId: string) => void
  onPaneClick: () => void
  onConnectStart: (event: unknown, params: { nodeId?: string | null }) => void
  onConnectEnd: (event: MouseEvent | TouchEvent, connectionState: FinalConnectionState) => void
  navigateToChildRoom: (childPath: string, childName: string) => Promise<void>
  onNodeContextMenu: (event: React.MouseEvent, node: Node<KnowledgeNodeData>) => void

  // Node operations
  /** size 是像素且须已是整格；粘贴导入用它给整批节点紧凑尺寸，避免套默认 4×3 格重叠 */
  createChildNode: (name: string, parentId?: string, position?: { x: number; y: number }, options?: { editTitle?: boolean; size?: { width: number; height: number } }) => Promise<string | null>
  deleteChildNode: (nodeId: string) => Promise<boolean>
  /** 多选批量删除：返回真正进回收站的 id 列表（部分失败时少于入参） */
  deleteChildNodes: (nodeIds: readonly string[]) => Promise<string[]>
  renameNode: (nodeId: string, newName: string) => Promise<boolean>
  /** 节点外观由全局模板统一管理；这里只切 templateId + 节点级排版（显示标题、横竖向） */
  applyNodeTemplate: (nodeIds: string[], patch: { templateId?: string; showNodeTitle?: boolean; titleLayout?: 'horizontal' | 'vertical' }) => Promise<void>
  /** 调整当前房间的格子尺寸：按格数不变重算全部节点并即时落盘，其它房间不动 */
  updateRoomGridSize: (patch: Partial<CanvasGridSize>) => Promise<void>
  updateNodeEmojis: (nodeId: string, emojis: string[] | undefined) => Promise<void>
  /** 写回节点正文主文档指针；走 saveLater 把 primaryDocumentId 合并进 _graph.json */
  setNodeBodyDocumentId: (nodeId: string, documentId: string) => Promise<void>
  /** 移除节点正文：只清指针，文档保留为 _docs 里的普通文档；同样走 saveLater */
  clearNodeBodyDocumentId: (nodeId: string) => Promise<void>
  selectNode: (nodeId: string) => void
  deselectNode: () => void
  createEdge: (source: string, target: string) => Promise<string | null>
  /** 多选 >=2 个节点时沿选区中轴水平镜像；只读 / 选区不足时返回 false */
  flipSelectionHorizontally: () => Promise<boolean>
  /** 以传入节点（省略则用当前选中）为根选中整棵从属子树；返回 false = 无有效根 */
  selectSubtree: (rootIds?: readonly string[]) => boolean
  /** 替换式批量选中：只有 ids 里的节点保持选中，其余一律取消；纯视图态 */
  selectNodeIds: (nodeIds: readonly string[]) => void

  // 编组（矩形是落盘真源，成员与嵌套层级全部由矩形几何派生；组表是房间级顶层字段）
  /**
   * 编组：用选中节点的包围盒 + 外扩一格生成一个矩形落盘。返回组 id，失败为 null。
   * 成员关系是派生的 —— 之后节点拖进 / 拖出框自动加入 / 脱离，不需要任何写操作。
   */
  createGroup: (nodeIds: readonly string[], name?: string) => Promise<string | null>
  /** 解散组：只删组表条目，成员节点本身不动 */
  dissolveGroup: (groupId: string) => Promise<boolean>
  /** 改组名：矩形不变，只改组表 */
  renameGroup: (groupId: string, name: string) => Promise<boolean>
  /** 改组矩形（拉框 resize）；成员关系随之自动重算 */
  updateGroupFrame: (groupId: string, frame: GroupCellRect) => Promise<boolean>
  /** 改边框样式：纯渲染外观，判定恒以外沿矩形为准，不影响成员归属 */
  updateGroupFrameStyle: (groupId: string, frameStyle: string) => Promise<boolean>
  /** 边框样式回到「跟随全局编组样式模板」：删掉落盘字段 */
  clearGroupFrameStyle: (groupId: string) => Promise<boolean>
  /** 全部组回到「跟随模板」：一次事务清掉所有显式边框样式，返回被清掉的组数 */
  resetAllGroupFrameStyles: () => Promise<number>
  /** 组 header 显隐：缺省常驻，显式 false 才隐藏（与节点「隐藏标题栏」同语义） */
  setGroupHeaderVisible: (groupId: string, visible: boolean) => Promise<boolean>
  /** 拖整组：冻结基线并暂停历史；逐帧 applyGroupMove，松手 endGroupMove 才落盘 */
  beginGroupMove: (groupId: string) => boolean
  applyGroupMove: (dCol: number, dRow: number) => boolean
  endGroupMove: () => Promise<boolean>
  cancelGroupMove: () => boolean

  // 按格子矩形整体定量平移（命令式，不做碰撞检测）
  /** 只读预览：命中节点数 / 最多可移格数 / 会压到几个区域外节点；绝不写库 */
  previewCellRegionShift: (region: CellRegion, direction: CellRegionShiftDirection, steps: number) => CellRegionShiftPlan
  /** 预览辅助：把完全落在区域内的节点设为选中（替换式），返回命中数量；纯视图态 */
  selectNodesInsideCellRegion: (region: CellRegion) => number
  /** 执行平移：一步 undo + 落盘；被拒绝（越界 / 无命中 / 只读）时原样返回计划 */
  shiftNodesInCellRegion: (region: CellRegion, direction: CellRegionShiftDirection, steps: number) => Promise<CellRegionShiftPlan>

  // Edge operations
  /** weight 省略时沿用该边原权重；切换关系会套用关系自带的默认样式 */
  /** 返回 false 表示被从属关系强校验拒绝（唯一父 / 无环 / 深度 ≤100） */
  updateEdgeRelation: (edgeId: string, relation: EdgeRelation, weight?: EdgeWeight) => Promise<boolean>
  /** 双击连线编辑本条边的自定义关系名；传 null / 空白 = 恢复全局关系名 */
  updateEdgeRelationLabel: (edgeId: string, label: string | null) => Promise<boolean>
  updateEdgeStyle: (edgeId: string, style: EdgeStylePatch & { selected?: boolean }) => void
  updateEdgeAnchor: (edgeId: string, patch: EdgeAnchorPatch) => void
  deleteEdge: (edgeId: string) => Promise<boolean>

  // Persistence
  flushCurrentRoomSave: () => Promise<void>
  /** 相机（缩放比例 / 平移）变化后排一次 debounced 落盘，写的是当前房间自己的 _graph.json */
  scheduleCurrentRoomSave: () => Promise<void>
}

// A graph context without its provider is a programming error. Keep the
// default value null so missing providers fail at the consumption boundary.
const GraphContext: Context<GraphContextValue | null> = createContext<GraphContextValue | null>(null)

type GraphContextSource = Pick<ReturnType<typeof useGraph>, keyof GraphContextValue>

function createGraphContextValue(graph: GraphContextSource): GraphContextValue {
  return {
    loadRoom: graph.loadRoom,
    refreshCurrentRoom: graph.refreshCurrentRoom,
    navigateBack: graph.navigateBack,
    navigateToRoom: graph.navigateToRoom,
    navigateToRoot: graph.navigateToRoot,
    onNodesChange: graph.onNodesChange,
    onEdgesChange: graph.onEdgesChange,
    onConnect: graph.onConnect,
    onNodeClick: graph.onNodeClick as GraphContextValue['onNodeClick'],
    onEdgeClick: graph.onEdgeClick as GraphContextValue['onEdgeClick'],
    selectEdge: graph.selectEdge,
    onPaneClick: graph.onPaneClick,
    onConnectStart: graph.onConnectStart,
    onConnectEnd: graph.onConnectEnd,
    navigateToChildRoom: graph.navigateToChildRoom,
    onNodeContextMenu: graph.onNodeContextMenu as GraphContextValue['onNodeContextMenu'],
    createChildNode: graph.createChildNode,
    deleteChildNode: graph.deleteChildNode,
    deleteChildNodes: graph.deleteChildNodes,
    renameNode: graph.renameNode,
    applyNodeTemplate: graph.applyNodeTemplate,
    updateRoomGridSize: graph.updateRoomGridSize,
    updateNodeEmojis: graph.updateNodeEmojis,
    setNodeBodyDocumentId: graph.setNodeBodyDocumentId,
    clearNodeBodyDocumentId: graph.clearNodeBodyDocumentId,
    selectNode: graph.selectNode,
    deselectNode: graph.deselectNode,
    createEdge: graph.createEdge,
    flipSelectionHorizontally: graph.flipSelectionHorizontally,
    selectSubtree: graph.selectSubtree,
    selectNodeIds: graph.selectNodeIds,
    createGroup: graph.createGroup,
    dissolveGroup: graph.dissolveGroup,
    renameGroup: graph.renameGroup,
    updateGroupFrame: graph.updateGroupFrame,
    updateGroupFrameStyle: graph.updateGroupFrameStyle,
    clearGroupFrameStyle: graph.clearGroupFrameStyle,
    resetAllGroupFrameStyles: graph.resetAllGroupFrameStyles,
    setGroupHeaderVisible: graph.setGroupHeaderVisible,
    beginGroupMove: graph.beginGroupMove,
    applyGroupMove: graph.applyGroupMove,
    endGroupMove: graph.endGroupMove,
    cancelGroupMove: graph.cancelGroupMove,
    previewCellRegionShift: graph.previewCellRegionShift,
    selectNodesInsideCellRegion: graph.selectNodesInsideCellRegion,
    shiftNodesInCellRegion: graph.shiftNodesInCellRegion,
    updateEdgeRelation: graph.updateEdgeRelation,
    updateEdgeRelationLabel: graph.updateEdgeRelationLabel,
    updateEdgeStyle: graph.updateEdgeStyle,
    updateEdgeAnchor: graph.updateEdgeAnchor,
    deleteEdge: graph.deleteEdge,
    flushCurrentRoomSave: graph.flushCurrentRoomSave,
    scheduleCurrentRoomSave: graph.scheduleCurrentRoomSave,
  }
}

export function GraphContextProvider({ graph, children }: { graph: GraphContextSource; children: React.ReactNode }) {
  const value = useMemo<GraphContextValue>(() => createGraphContextValue(graph), [graph])

  return (
    <GraphContext.Provider value={value}>
      {children}
    </GraphContext.Provider>
  )
}

/** Hook to consume shared graph state — use instead of useGraph() */
export function useGraphContext(): GraphContextValue {
  const graph = useContext(GraphContext)
  if (!graph) {
    throw new Error('useGraphContext must be used within GraphContextProvider')
  }
  return graph
}

/**
 * 给「不在画布页面里、但仍要复用样式面板」的宿主视图用（如全局设置页）。
 * 返回 null 时调用方只能使用全局默认样式能力，节点 / 连线级写入自动降级为空操作。
 * 绝不改动 useGraphContext 的抛错语义：画布侧任何漏传 Provider 都是真 bug。
 */
export function useOptionalGraphContext(): GraphContextValue | null {
  return useContext(GraphContext)
}
