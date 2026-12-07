import { useCallback, useState } from 'react'
import { useReactFlow } from '@xyflow/react'
import { useNodeActions } from './useNodeActions'
import { useNodeMoveToRoom } from './useNodeMoveToRoom'
import { logAction } from '../../../../core/log-backend'
import { recordStep } from '../../../../core/traceBuffer'
import type { ContextMenuState } from '../../../../types/uiStoreTypes'
import type { GraphContextValue } from '../../../../contexts/GraphContext'
import { normalizeRef, resolveRoomChildRef } from '../../../../domain/graph/path-utils'
import { tabStore } from '../../../../stores/tabs/tabStore'
import { useGraphStoreApi } from '../../../../stores/graphStore'
import { useRightPanelStore } from '../../../../stores/rightPanelStore'
import { useDetailPanelStore } from '../../../right-panel/model/detailPanelStore'
import { useDetailLockStore } from '../../../right-panel/model/detailLockStore'
import { toast } from '../../../../shared/ui/Toaster/toastStore'
import { useLinkedDocumentStore } from '../../linkedDocumentStore'
import { useStorage } from '../../../../core/storage'
import { topoDocumentPath } from '../../../documents/types/documentTypes'
import { ensureNodeBodyForNode } from '../../GraphCanvas/nodes/KnowledgeCard/model/nodeBodyDocument'
import { useActiveRoomGrid } from '../../../../hooks/useActiveRoomGrid'
import { gridCellsToDimensions, snapCanvasGridPosition } from '../../../../domain/graph/canvasGrid'
import { planToGridPlacements, type PasteImportPlan } from './pasteImportParser'

interface UseGraphPageActionsOptions {
  graph: GraphContextValue
  tabId: string
}

/**
 * 打开菜单时冻结一次选中快照：菜单可见期间不需要订阅 store，避免框选热路径重渲染。
 * selectedIds 同时是「批量移动」的唯一集合来源 —— 节点 / 画布空白 / 多选选区包围盒
 * 三种右键共用它，点击菜单项时不再回读 store，右键期间选中态的任何变化都不会
 * 让整批移动退化成单节点移动。
 */
interface PageContextMenuState extends ContextMenuState {
  selectedIds: string[]
  selectedCount: number
  targetInSelection: boolean
  /** 右键落在 xyflow 的多选选区包围盒上：渲染多选专用菜单 */
  selectionMenu: boolean
}

const CLOSED_MENU: PageContextMenuState = {
  visible: false,
  x: 0,
  y: 0,
  type: null,
  targetId: null,
  selectedIds: [],
  selectedCount: 0,
  targetInSelection: false,
  selectionMenu: false,
}

export function useGraphPageActions({ graph, tabId }: UseGraphPageActionsOptions) {
  const { screenToFlowPosition } = useReactFlow()
  const graphStoreApi = useGraphStoreApi()
  const storage = useStorage()
  const grid = useActiveRoomGrid()
  const [contextMenu, setContextMenu] = useState<PageContextMenuState>(CLOSED_MENU)
  // 粘贴导入的落点：打开菜单时就冻结成画布整格坐标，弹窗期间视口不会变，
  // 确认时直接用它当整块表格的左上角，不必再回读鼠标位置。
  const [pasteImportOrigin, setPasteImportOrigin] = useState<{ x: number; y: number } | null>(null)
  const {
    handleNewChild,
    handleNewContainerChild,
    handleNewCardSpecContainerChild,
    handleNewImageContainerChild,
    handleEnterNode,
    handleDelete,
    handleDeleteSelection,
    handleEdgeDelete,
    handleEdgeStyle,
  } = useNodeActions({ graph })
  const {
    moveState,
    openMoveToRoom,
    openMoveIdsToRoom,
    closeMoveToRoom,
    handleMoveNodesToRoom,
  } = useNodeMoveToRoom({ graph })

  const readSelectionSnapshot = useCallback(() => {
    return graphStoreApi.getState().selectedNodeIds.map(normalizeRef)
  }, [graphStoreApi])

  const openLinkDocument = useCallback((nodeId: string) => {
    const node = graphStoreApi.getState().nodesMap.get(nodeId)
    if (!node) return
    const session = tabStore.getState().getGraphSession(tabId)
    const cardPath = resolveRoomChildRef(session.roomPath || session.kbPath, nodeId)
    useLinkedDocumentStore.getState().openDialog({
      nodeId,
      cardPath,
      label: String(node.data.label || nodeId),
      links: node.data.linkedDocuments ?? [],
    })
  }, [graphStoreApi, tabId])

  /**
   * 右键「打开节点文档」：等价于卡片上文档图标的 openOwnDocument，但不挑节点。
   * 卡片图标只在 hasDetail 时渲染，无文档节点因此完全没有进右栏的入口；这里
   * 一律展开右栏，由 DocumentEditorHost 的空状态提供「新建文档」按钮。
   */
  const openNodeDocument = useCallback((nodeId: string) => {
    if (!graphStoreApi.getState().nodesMap.has(nodeId)) return
    const kbPath = tabStore.getState().getGraphSession(tabId).kbPath
    const locked = kbPath ? useDetailLockStore.getState().lockedByKb[kbPath] : null
    if (locked?.nodeId && locked.nodeId !== nodeId) {
      toast({ level: 'warn', title: '无法打开节点文档', message: '右栏已锁定到其它节点，请先解锁' })
      return
    }
    // 右键目标可能只是多选集合里的一员：把选中态收敛到它，右栏才按该节点解析 _docs。
    graph.selectNode(nodeId)
    const rightPanel = useRightPanelStore.getState()
    // 显式展开，不走 applyRightPanelAutoVisibility(true)：无文档节点没有「有文档」
    // 这一事实，也不该让任何自动显隐逻辑在展开后把它收回。
    rightPanel.expandRightPanel()
    rightPanel.setRightPanelTab('detail')
    // 上次可能停在「关联文档」视图，那里看不到本节点文档树、也不能新建文档。
    useDetailPanelStore.getState().setDetailViewForNode(nodeId, 'own')
    // 菜单的打开 / 关闭已各写一条 ui.context_menu；这里降级为内存步骤，避免重复事实。
    recordStep({ name: 'node.document.open', outcome: 'requested', params: { nodeId, source: 'context-menu' } })
  }, [graph, graphStoreApi, tabId])

  /**
   * 右键「编辑节点正文」：首次懒创建主文档并写回 _graph.json，之后复用同一篇。
   *
   * 卡片上的正文区只在 primaryDocumentId 已存在时渲染，且默认不显示卡片标题与编辑按钮，
   * 所以首次创建与再次编辑都由这个常驻入口发起；否则懒创建永远没有起点。
   * 统一走 ensureNodeBodyForNode，避免两处 cardPath / 复用策略漂移。
   */
  const editNodeBody = useCallback((nodeId: string) => {
    const node = graphStoreApi.getState().nodesMap.get(nodeId)
    if (!node) return
    void ensureNodeBodyForNode({
      nodeId,
      data: node.data,
      storage,
      // 走正规 graph operation：它内部 saveLater 才会把指针合并进 _graph.json。
      onResolved: (documentId) => graph.setNodeBodyDocumentId(nodeId, documentId),
    }).then((documentId) => {
      if (!documentId) return
      // 先落激活项再切视图，避免右栏闪一下旧文档。
      useDetailPanelStore.getState().setActiveDocumentPathForNode(nodeId, topoDocumentPath(documentId))
      openNodeDocument(nodeId)
    }).catch(() => { /* 创建失败时右栏保持原状 */ })
  }, [graph, graphStoreApi, openNodeDocument, storage])

  /**
   * 右键「移除节点正文」：只清主文档指针并落盘，卡片随即回退成常驻标题的普通节点。
   * 文档本身不删，仍是 _docs 里的普通 smart 文档：右栏照常可编辑、列表不再置顶，
   * 之后再次「添加节点正文并编辑」会复用同一篇，原正文不会丢。
   */
  const removeNodeBody = useCallback((nodeId: string) =>
    graph.clearNodeBodyDocumentId(nodeId), [graph])

  const closeContextMenu = useCallback(() => {
    setContextMenu((current) => {
      if (!current.visible) return current
      logAction('ui.context_menu', 'GraphPage', {})
      return { ...current, visible: false }
    })
  }, [])

  /** 多选水平镜像的唯一入口：右键菜单。写闸门与撤销历史都在 graph operation 里。 */
  const flipSelection = useCallback(async () => {
    await graph.flipSelectionHorizontally()
  }, [graph])

  /** 右键「粘贴文本导入…」：只记下落点并开弹窗，真正建节点等用户确认预览后才做。 */
  const openPasteImport = useCallback((point: { x: number; y: number }) => {
    const flowPosition = screenToFlowPosition(point)
    setPasteImportOrigin(snapCanvasGridPosition(flowPosition, grid))
    logAction('ui.context_menu', 'GraphPage', { type: 'paste-import', x: point.x, y: point.y })
  }, [screenToFlowPosition, grid])

  const closePasteImport = useCallback(() => setPasteImportOrigin(null), [])

  /**
   * 确认导入：一个非空单元格 = 一个节点，位置 = 落点 + (列/行 × 每单元格格数 × 格尺寸)。
   * 走正规 createChildNode operation（内部 saveLater 落盘、只读闸门、格点吸附），
   * 显式的紧凑 size 保证整批 4×2 格节点不重叠；预览与这里共用 planToGridPlacements。
   */
  const handlePasteImport = useCallback(async (plan: PasteImportPlan) => {
    if (!pasteImportOrigin) return
    const size = gridCellsToDimensions(
      { columns: plan.cellColumns, rows: plan.cellRows },
      grid,
    )
    const placements = planToGridPlacements(plan)
    let created = 0
    for (const item of placements) {
      const id = await graph.createChildNode(item.text, undefined, {
        x: pasteImportOrigin.x + item.colSteps * grid.width,
        y: pasteImportOrigin.y + item.rowSteps * grid.height,
      }, { size })
      if (id) created += 1
    }
    setPasteImportOrigin(null)
    if (created === 0) {
      toast({ level: 'warn', title: '导入未生效', message: '画布可能处于只读状态，请检查后重试' })
    } else {
      toast({ level: 'info', title: '导入完成', message: `已创建 ${created} 个节点，可继续拖动调整` })
    }
  }, [pasteImportOrigin, grid, graph])

  const openNodeMenu = useCallback((nodeId: string, event: MouseEvent | React.MouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
    logAction('ui.context_menu', 'GraphPage', { type: 'node', nodeId, x: event.clientX, y: event.clientY })
    const selectedIds = readSelectionSnapshot()
    setContextMenu({
      visible: true,
      x: event.clientX,
      y: event.clientY,
      type: 'node',
      targetId: nodeId,
      selectedIds,
      selectedCount: selectedIds.length,
      targetInSelection: selectedIds.includes(normalizeRef(nodeId)),
      selectionMenu: false,
    })
  }, [readSelectionSnapshot])

  const openEdgeMenu = useCallback((edgeId: string, event: MouseEvent | React.MouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
    logAction('ui.context_menu', 'GraphPage', { type: 'edge', edgeId, x: event.clientX, y: event.clientY })
    const selectedIds = readSelectionSnapshot()
    setContextMenu({
      visible: true,
      x: event.clientX,
      y: event.clientY,
      type: 'edge',
      targetId: edgeId,
      selectedIds,
      selectedCount: selectedIds.length,
      targetInSelection: false,
      selectionMenu: false,
    })
  }, [readSelectionSnapshot])

  const openPaneMenu = useCallback((x: number, y: number) => {
    logAction('ui.context_menu', 'GraphPage', { type: 'pane', x, y })
    const selectedIds = readSelectionSnapshot()
    setContextMenu({
      visible: true,
      x,
      y,
      type: 'pane',
      targetId: '__pane__',
      selectedIds,
      selectedCount: selectedIds.length,
      targetInSelection: false,
      selectionMenu: false,
    })
  }, [readSelectionSnapshot])

  /**
   * 选区包围盒右键：xyflow 的 .react-flow__nodesselection-rect 会吞掉事件，
   * node / pane 回调都收不到，只有 onSelectionContextMenu 会触发。
   * 该层在**单选**时也会覆盖节点，所以按选中数量分流：
   * - 1 个 → 回落到完整节点菜单（不能让「进入节点 / 选中子树」等项消失）；
   * - 多个 → 批量菜单（整批移动 / 取消选择）。
   * 两种菜单都用同一份冻结快照，框选 / 选中子树 / Shift 点选行为一致。
   */
  const openSelectionMenu = useCallback((x: number, y: number, selectedNodes: string[]) => {
    const snapshot = readSelectionSnapshot()
    // 正常情况下两者一致；万一 store 快照与 xyflow 内部选中态有一帧不同步，
    // 用 xyflow 传来的集合兜底，避免出现「有选中但菜单说 0 个」。
    const selectedIds = snapshot.length > 0 ? snapshot : selectedNodes.map(normalizeRef).filter(Boolean)
    const singleId = selectedIds.length === 1 ? selectedIds[0] : ''
    logAction('ui.context_menu', 'GraphPage', { type: 'selection', x, y, count: selectedIds.length })
    setContextMenu({
      visible: true,
      x,
      y,
      type: singleId ? 'node' : 'pane',
      targetId: singleId || null,
      selectedIds,
      selectedCount: selectedIds.length,
      targetInSelection: Boolean(singleId),
      selectionMenu: !singleId,
    })
  }, [readSelectionSnapshot])

  const handleContextMenuNewChild = useCallback((position?: { x: number; y: number }) => {
    const flowPosition = position ? screenToFlowPosition(position) : undefined
    handleNewChild(flowPosition)
  }, [handleNewChild, screenToFlowPosition])

  const handleContextMenuNewContainerChild = useCallback((position?: { x: number; y: number }) => {
    const flowPosition = position ? screenToFlowPosition(position) : undefined
    void handleNewContainerChild(flowPosition)
  }, [handleNewContainerChild, screenToFlowPosition])

  const handleContextMenuNewCardSpecContainerChild = useCallback((position?: { x: number; y: number }) => {
    const flowPosition = position ? screenToFlowPosition(position) : undefined
    void handleNewCardSpecContainerChild(flowPosition)
  }, [handleNewCardSpecContainerChild, screenToFlowPosition])

  const handleContextMenuNewImageContainerChild = useCallback((position?: { x: number; y: number }) => {
    const flowPosition = position ? screenToFlowPosition(position) : undefined
    void handleNewImageContainerChild(flowPosition)
  }, [handleNewImageContainerChild, screenToFlowPosition])

  const handleCanvasEdgeContextMenu = useCallback((edgeId: string, event: React.MouseEvent) => {
    openEdgeMenu(edgeId, event)
  }, [openEdgeMenu])

  return {
    canvasProps: {
      onNodeContextMenu: openNodeMenu,
      onEdgeContextMenu: handleCanvasEdgeContextMenu,
      onPaneContextMenu: openPaneMenu,
      onSelectionContextMenu: openSelectionMenu,
      onCloseContextMenu: closeContextMenu,
    },
    contextMenuProps: {
      visible: contextMenu.visible,
      x: contextMenu.x,
      y: contextMenu.y,
      type: contextMenu.type,
      targetId: contextMenu.targetId,
      selectedCount: contextMenu.selectedCount,
      targetInSelection: contextMenu.targetInSelection,
      selectionMenu: contextMenu.selectionMenu,
      onNewChild: handleContextMenuNewChild,
      onNewContainerChild: handleContextMenuNewContainerChild,
      onNewCardSpecContainerChild: handleContextMenuNewCardSpecContainerChild,
      onNewImageContainerChild: handleContextMenuNewImageContainerChild,
      onEnterNode: handleEnterNode,
      onSelectSubtree: (nodeId: string) => {
        // 右键指定了明确的根：即使画布当前选中了别的节点，也只选中这一棵子树。
        graph.selectSubtree([nodeId])
      },
      onDelete: handleDelete,
      // 批量删除同样用打开菜单时冻结的 selectedIds，不回读 store。
      onDeleteSelection: () => handleDeleteSelection(contextMenu.selectedIds),
      onEdgeDelete: handleEdgeDelete,
      onEdgeStyle: handleEdgeStyle,
      onAddEmoji: (nodeId: string, position: { x: number, y: number }) => {
        // We use setTimeout to ensure the menu close event doesn't immediately dismiss the picker
        setTimeout(() => {
          document.dispatchEvent(new CustomEvent('topomind:add-emoji', { detail: { nodeId, position } }))
        }, 50)
      },
      // 批量入口一律使用打开菜单时冻结的 selectedIds，不回读 store。
      onMoveToRoom: (nodeId: string) => openMoveToRoom(nodeId, contextMenu.selectedIds),
      onMoveSelectionToRoom: () => openMoveIdsToRoom(contextMenu.selectedIds),
      onClearSelection: () => graph.deselectNode(),
      onOpenNodeDocument: openNodeDocument,
      onEditNodeBody: editNodeBody,
      onRemoveNodeBody: removeNodeBody,
      onLinkDocument: openLinkDocument,
      onFlipSelection: flipSelection,
      onPasteImport: openPasteImport,
      onClose: closeContextMenu,
    },
    moveDialogProps: { moveState, closeMoveToRoom, handleMoveNodesToRoom },
    pasteImportProps: {
      origin: pasteImportOrigin,
      onConfirm: handlePasteImport,
      onClose: closePasteImport,
    },
  }
}
