/**
 * 画布右键菜单与点击仲裁（从 useGraphCanvasModel.ts 拆出的伴生模块）。
 *
 * 统一处理节点 / 连线 / 空白画布 / 选区包围盒的右键与点击：只读期一律不弹菜单、
 * 点击空白放弃选中、格式刷激活时点空白只退出格式刷。所有写操作仍由 useGraph 闸门兜底。
 */
import { useCallback } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import type { Edge, Node } from '@xyflow/react'
import type { useReactFlow } from '../../native/nativeFlow'
import type { GraphContextValue } from '@/contexts/GraphContext'
import type { KnowledgeNode } from '@/types'
import type { GraphStoreApi } from '@/stores/graphStore'
import { getRoomGrid, useGraphUiStore } from '@/stores/graphUiStore'
import { useRightPanelStore } from '@/stores/rightPanelStore'
import { useNodeTreePanelStore } from '@/stores/nodeTreePanelStore'
import { isCanvasReadOnly } from '@/stores/canvasReadOnlyStore'
import { useEdgeRelationEditorStore, useEdgeRelationPickerStore } from '@/stores/edgeRelationPickerStore'
import { getCellRangeSelectionForTab } from '@/stores/cellRangeSelectionStore'
import {
  cellRangeSelectionRegions,
  flowPointToCell,
  isCellPointInsideRegions,
} from '@/domain/graph/cellRangeSelection'

export interface UseCanvasContextMenusOptions {
  graph: GraphContextValue
  tabId: string
  roomPath: string
  reactFlow: ReturnType<typeof useReactFlow>
  graphStoreApi: GraphStoreApi
  setIsSearchOpen: Dispatch<SetStateAction<boolean>>
  onNodeContextMenu?: (nodeId: string, event: React.MouseEvent) => void
  onEdgeContextMenu?: (edgeId: string, event: React.MouseEvent) => void
  onPaneContextMenu?: (x: number, y: number) => void
  onSelectionContextMenu?: (x: number, y: number, nodeIds: string[]) => void
  onCloseContextMenu?: () => void
}

export function useCanvasContextMenus({
  graph,
  tabId,
  roomPath,
  reactFlow,
  graphStoreApi,
  setIsSearchOpen,
  onNodeContextMenu,
  onEdgeContextMenu,
  onPaneContextMenu,
  onSelectionContextMenu,
  onCloseContextMenu,
}: UseCanvasContextMenusOptions) {
  // 只有 React Flow 真正派发的画布点击（带事件对象）才触发右栏自动折叠；
  // 关系浮层关闭等程序化 onPaneClick 不带事件，不能把用户正在看的面板一起收掉。
  const handlePaneClick = useCallback((event?: React.MouseEvent) => {
    onCloseContextMenu?.()

    // 节点模板格式刷：点空白画布即退出。不走 graph.onPaneClick（会清选中 / 切右栏），
    // 也不触发右栏自动折叠 —— 用户只是在退出格式刷，不是在「点空白放弃选中」。
    const uiStore = useGraphUiStore.getState()
    if (uiStore.nodeTemplatePainterId !== null) {
      uiStore.setNodeTemplatePainterId(null)
      return
    }

    // 连线格式刷是「点击即写」模式，点空白画布即退出
    if (uiStore.edgeFormatPainterStyle !== null) {
      uiStore.setEdgeFormatPainterStyle(null)
    }
    
    // Close search box if it's open
    setIsSearchOpen(false)
    
    graph.onPaneClick()
    if (event) {
      useRightPanelStore.getState().applyRightPanelAutoVisibility(false)
      // 左栏默认也是浮窗：点画布空白即自动折叠；锁定态在 store 内短路，不破坏并列布局。
      useNodeTreePanelStore.getState().collapseLeftDock()
    }
  }, [graph, onCloseContextMenu, setIsSearchOpen])

  const handleNodeContextMenu = useCallback((event: React.MouseEvent, node: Node) => {
    // 右键菜单里全是新建 / 删除 / 样式 / 移动 / 关联等编辑项：只读时干脆不弹出，
    // 顺手关掉可能残留的旧菜单，避免「菜单可见但点了没反应」。
    if (isCanvasReadOnly(tabId)) {
      event.preventDefault()
      event.stopPropagation()
      onCloseContextMenu?.()
      return
    }
    graph.onNodeContextMenu(event, node as KnowledgeNode)
    onNodeContextMenu?.(node.id, event)
  }, [graph, onNodeContextMenu, onCloseContextMenu, tabId])

  const handleEdgeClick = useCallback((event: React.MouseEvent, edge: Edge) => {
    // 节点模板格式刷激活时，连线属于「非节点内容」：直接退出，不选中连线、
    // 也不应用连线格式刷（两者共用同一份光标，叠加会让「点连线」语义错乱）。
    const ui = useGraphUiStore.getState()
    if (ui.nodeTemplatePainterId !== null) {
      ui.setNodeTemplatePainterId(null)
      return
    }
    graph.onEdgeClick(event, edge)
  }, [graph])

  /**
   * 双击连线 → 在双击处打开轻量关系编辑器（自定义关系名 / 切换关联·从属）。
   * 只读时与右键菜单一样干脆不弹；格式刷是「点击即写」模式，双击不抢它的语义。
   * 写入仍由 useGraph 的唯一写闸门兜底，这里只负责开浮层。
   */
  const handleEdgeDoubleClick = useCallback((event: React.MouseEvent, edge: Edge) => {
    if (isCanvasReadOnly(tabId)) return
    const ui = useGraphUiStore.getState()
    if (ui.edgeFormatPainterStyle) return
    event.stopPropagation()
    onCloseContextMenu?.()
    // 与「新建连线必选关系」浮层互斥，避免两个菜单叠在一起。
    useEdgeRelationPickerStore.getState().close()
    useEdgeRelationEditorStore.getState().open({
      edgeId: edge.id,
      anchor: { x: event.clientX, y: event.clientY },
    })
  }, [tabId, onCloseContextMenu])

  const handleEdgeContextMenu = useCallback((event: React.MouseEvent, edge: Edge) => {
    if (isCanvasReadOnly(tabId)) {
      event.preventDefault()
      event.stopPropagation()
      onCloseContextMenu?.()
      return
    }
    graph.onEdgeClick(event, edge)
    onEdgeContextMenu?.(edge.id, event)
  }, [graph, onEdgeContextMenu, onCloseContextMenu, tabId])

  const handlePaneContextMenu = useCallback((event: MouseEvent | React.MouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
    if (isCanvasReadOnly(tabId)) {
      onCloseContextMenu?.()
      return
    }
    // 【2026-12-11 全模式统一】选区矩形是 pointer-events:none 的标注层，右键会落到
    // pane 上。命中任一格区域就走多选菜单，取代已下线的 .react-flow__nodesselection-rect。
    const regions = cellRangeSelectionRegions(getCellRangeSelectionForTab(tabId))
    if (regions.length > 0) {
      // 同一条口径：右键落点判定也必须拿未吸附的连续世界坐标，
      // 否则格中心右/下半边的右键会被算进相邻格（screenToFlowPosition 默认跟 snapToGrid）。
      const world = reactFlow.screenToFlowPosition(
        { x: event.clientX, y: event.clientY },
        { snapToGrid: false },
      )
      const cell = flowPointToCell(world, getRoomGrid(roomPath))
      if (isCellPointInsideRegions(cell, regions)) {
        onSelectionContextMenu?.(
          event.clientX,
          event.clientY,
          graphStoreApi.getState().selectedNodeIds,
        )
        return
      }
    }
    // 【指针落点仲裁】右键空白与左键空白是同一语义：放弃一切选中（节点 / 连线 / 格选区）。
    // 旧实现只 preventDefault + 开菜单，从不碰选中态 —— 于是「选中 A → 右键空白 → 从菜单
    // 新建节点」会同时选中 A 与新节点。必须放在格选区判定之后：落在框选矩形内是
    // 「多选菜单」，那份选中必须原样保留。
    graph.onPaneClick()
    onPaneContextMenu?.(event.clientX, event.clientY)
  }, [onPaneContextMenu, onSelectionContextMenu, onCloseContextMenu, tabId, reactFlow, roomPath, graphStoreApi, graph])

  /**
   * 多选（框选 / 选中子树 / Shift 点选）后，xyflow 会在选中节点包围盒上盖一层
   * .react-flow__nodesselection-rect (pointer-events: all, z-index 3)。右键落在它上面时
   * 既不是 node、也不是 pane，旧实现两个回调都收不到 → 「右键呼不出任何菜单」。
   * 这里统一转成和 pane 右键相同的入口，由页面层用冻结的选中快照渲染多选菜单。
   */
  const handleSelectionContextMenu = useCallback((event: React.MouseEvent, selectedNodes: Node[]) => {
    event.preventDefault()
    event.stopPropagation()
    if (isCanvasReadOnly(tabId)) {
      onCloseContextMenu?.()
      return
    }
    onSelectionContextMenu?.(event.clientX, event.clientY, selectedNodes.map((node) => node.id))
  }, [onSelectionContextMenu, onCloseContextMenu, tabId])

  /**
   * 容器级兜底：上面三个 xyflow 回调都会 stopPropagation，被它们接住的事件不会冒泡到这里。
   * 只有「某个 react-flow 内部覆盖层把右键吞了、三个回调都没接到」时才会走到这里 ——
   * 这正是「框选后右键呼不出任何菜单」这类问题的通用形态。此时仍给画布一个可用菜单，
   * 而不是让右键毫无反应。工具栏 / 搜索框 / 缩略图等控件不在白名单内，不抢它们的菜单。
   */
  const handleCanvasContextMenuFallback = useCallback((event: React.MouseEvent) => {
    if (event.defaultPrevented) return
    const target = event.target
    if (!(target instanceof Element)) return
    const insideGraphLayer = target.closest(
      '.react-flow__pane, .react-flow__node, .react-flow__edge, .react-flow__nodesselection, .react-flow__selection, .react-flow__viewport'
    )
    if (!insideGraphLayer) return
    event.preventDefault()
    if (isCanvasReadOnly(tabId)) {
      onCloseContextMenu?.()
      return
    }
    // 与 pane 右键同一条落点仲裁：落在**空白**（pane / viewport）= 放弃选中
    // （见 handlePaneContextMenu）。落在节点 / 连线 / 选区层上不清选中 ——
    // 那些层的菜单由各自回调负责，兜底只是保证「右键有反应」，不该改写选中态。
    const onBlankLayer = !target.closest('.react-flow__node, .react-flow__edge, .react-flow__nodesselection, .react-flow__selection')
    if (onBlankLayer) graph.onPaneClick()
    onPaneContextMenu?.(event.clientX, event.clientY)
  }, [tabId, onPaneContextMenu, onCloseContextMenu, graph])

  return {
    handlePaneClick,
    handleNodeContextMenu,
    handleEdgeClick,
    handleEdgeDoubleClick,
    handleEdgeContextMenu,
    handlePaneContextMenu,
    handleSelectionContextMenu,
    handleCanvasContextMenuFallback,
  }
}
