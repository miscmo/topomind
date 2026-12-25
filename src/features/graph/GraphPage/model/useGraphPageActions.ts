import { useCallback, useEffect, useMemo, useState } from 'react'
import { useReactFlow } from '../../GraphCanvas/native/nativeFlow'
import { useNodeActions } from './useNodeActions'
import { useNodeMoveToRoom } from './useNodeMoveToRoom'
import { useCanvasDeleteShortcut } from './useCanvasDeleteShortcut'
import { logAction } from '../../../../core/log-backend'
import { recordStep } from '../../../../core/traceBuffer'
import type { ContextMenuStoreApi, ContextMenuActions } from './contextMenuStore'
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
import { topoDocumentPath } from '@/features/documents/public'
import { HTMLCARD_CONTAINER_TYPE } from '@/features/documents/public'
import { useHtmlCardSourcePanelStore } from '@/features/documents/public'
import { ensureNodeBodyForNode } from '../../GraphCanvas/nodes/KnowledgeCard/model/nodeBodyDocument'
import { useActiveRoomGrid } from '../../../../hooks/useActiveRoomGrid'
import { gridCellsToDimensions, snapCanvasGridPosition } from '../../../../domain/graph/canvasGrid'
import { planToGridPlacements, type PasteImportPlan } from './pasteImportParser'

interface UseGraphPageActionsOptions {
  graph: GraphContextValue
  tabId: string
  /** per-tab 覆盖层状态源；由 GraphPage 用 useRef 持有，引用恒定 */
  contextMenuStore: ContextMenuStoreApi
}

/**
 * 打开菜单时冻结一次选中快照：菜单可见期间不需要订阅 graphStore，避免框选热路径重渲染。
 * 快照与动作都写进 per-tab 的覆盖层状态源（contextMenuStore），GraphPage 不订阅它，
 * 所以「开关菜单」不会让画布 / 三边栏 / AI 窗口参与 reconciliation。
 * selectedIds 同时是「批量移动」的唯一集合来源 —— 节点 / 画布空白 / 多选选区包围盒
 * 三种右键共用它，点击菜单项时不再回读 store，右键期间选中态的任何变化都不会
 * 让整批移动退化成单节点移动。
 */
export function useGraphPageActions({ graph, tabId, contextMenuStore }: UseGraphPageActionsOptions) {
  const { screenToFlowPosition } = useReactFlow()
  const graphStoreApi = useGraphStoreApi()
  const storage = useStorage()
  const grid = useActiveRoomGrid()
  // 粘贴导入的落点：打开菜单时就冻结成画布整格坐标，弹窗期间视口不会变，
  // 确认时直接用它当整块表格的左上角，不必再回读鼠标位置。
  const [pasteImportOrigin, setPasteImportOrigin] = useState<{ x: number; y: number } | null>(null)
  const {
    handleNewChild,
    handleNewContainerChild,
    handleNewCardSpecContainerChild,
    handleNewImageContainerChild,
    handleNewSketchContainerChild,
    handleNewHtmlCardContainerChild,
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
    openGroupMoveToRoom,
    closeMoveToRoom,
    handleMoveNodesToRoom,
  } = useNodeMoveToRoom({ graph, tabId })

  // 画布删除快捷键（Backspace / Delete）：右键菜单上标注的 Backspace 必须真的可用。
  // 同时承接与菜单一致的语义（连线直删、节点弹确认框、多选一次确认）。
  useCanvasDeleteShortcut(tabId, { handleEdgeDelete, handleDelete, handleDeleteSelection })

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

  /**
   * 节点标题栏显隐（容器节点可隐藏 header）。走 applyNodeTemplate：它与左栏
   * 「选中节点」设置是同一条落盘链路（data.nodeStyle.showNodeTitle），不新增字段。
   */
  const setNodeTitleVisible = useCallback(async (nodeId: string, visible: boolean) => {
    await graph.applyNodeTemplate([nodeId], { showNodeTitle: visible })
  }, [graph])

  const closeContextMenu = useCallback(() => {
    const store = contextMenuStore.getState()
    if (!store.menu.visible) return
    logAction('ui.context_menu', 'GraphPage', {})
    store.close()
  }, [contextMenuStore])

  /** 多选水平镜像的唯一入口：右键菜单。写闸门与撤销历史都在 graph operation 里。 */
  const flipSelection = useCallback(async () => {
    await graph.flipSelectionHorizontally()
  }, [graph])

  /**
   * 编组：默认读取「打开菜单时冻结的 selectedIds」，不回读实时选中态 —— 与批量移动 /
   * 批量删除同一条契约，避免菜单期间选中变化让整批退化成单节点。
   * 节点右键菜单按 resolveContextMenuGroupScope 分流：落在多选集合内走这条整批路径，
   * 单选 / 落在集合外才显式把 targetId 传进来，避免节点未被选中时编组落空。
   */
  const groupSelection = useCallback(async (nodeIds?: readonly string[]) => {
    const ids = nodeIds ?? contextMenuStore.getState().menu.selectedIds
    if (ids.length === 0) return
    const groupId = await graph.createGroup(ids)
    if (!groupId) {
      toast({
        level: 'warn',
        title: '编组未生效',
        message: '选中节点可能已编组（矩形重合），或画布处于只读状态',
      })
    }
  }, [graph, contextMenuStore])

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
   * 显式的 size 与预览共用 plan 的占格（可在预览面板里设全局默认），保证整批节点不重叠。
   */
  const handlePasteImport = useCallback(async (plan: PasteImportPlan) => {
    if (!pasteImportOrigin) return
    const size = gridCellsToDimensions(
      { columns: plan.cellColumns, rows: plan.cellRows },
      grid,
    )
    const placements = planToGridPlacements(plan)
    const createdIds: string[] = []
    for (const item of placements) {
      const id = await graph.createChildNode(item.text, undefined, {
        x: pasteImportOrigin.x + item.colSteps * grid.width,
        y: pasteImportOrigin.y + item.rowSteps * grid.height,
      }, { size })
      if (id) createdIds.push(id)
    }
    const created = createdIds.length
    // 「新建即唯一选中」是逐个创建的替换式写入，整批导入后把选中态收敛回这一批。
    if (created > 0) graph.selectNodeIds(createdIds)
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
    contextMenuStore.getState().open({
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
  }, [readSelectionSnapshot, contextMenuStore])

  const openEdgeMenu = useCallback((edgeId: string, event: MouseEvent | React.MouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
    logAction('ui.context_menu', 'GraphPage', { type: 'edge', edgeId, x: event.clientX, y: event.clientY })
    const selectedIds = readSelectionSnapshot()
    contextMenuStore.getState().open({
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
  }, [readSelectionSnapshot, contextMenuStore])

  const openPaneMenu = useCallback((x: number, y: number) => {
    logAction('ui.context_menu', 'GraphPage', { type: 'pane', x, y })
    const selectedIds = readSelectionSnapshot()
    contextMenuStore.getState().open({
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
  }, [readSelectionSnapshot, contextMenuStore])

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
    contextMenuStore.getState().open({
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
  }, [readSelectionSnapshot, contextMenuStore])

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

  const handleContextMenuNewSketchContainerChild = useCallback((position?: { x: number; y: number }) => {
    const flowPosition = position ? screenToFlowPosition(position) : undefined
    void handleNewSketchContainerChild(flowPosition)
  }, [handleNewSketchContainerChild, screenToFlowPosition])

  const handleContextMenuNewHtmlCardContainerChild = useCallback((position?: { x: number; y: number }) => {
    const flowPosition = position ? screenToFlowPosition(position) : undefined
    void handleNewHtmlCardContainerChild(flowPosition)
  }, [handleNewHtmlCardContainerChild, screenToFlowPosition])

  const handleCanvasEdgeContextMenu = useCallback((edgeId: string, event: React.MouseEvent) => {
    openEdgeMenu(edgeId, event)
  }, [openEdgeMenu])

  /**
   * 打开 HTML 卡片的只读源码面板。
   *
   * cardPath 的推导必须与 ContainerCard 完全一致（`data.parent` + `data.cardRef`），
   * 否则面板读到的不是预览正在渲染的那份载荷 —— 源码面板与画面对不上比没有面板更糟。
   * 非 htmlcard 节点直接忽略：菜单项本身也只在 htmlcard 上出现，这里是兜底闸门。
   */
  const handleViewHtmlCardSource = useCallback((nodeId: string) => {
    const node = graphStoreApi.getState().nodesMap.get(nodeId)
    const data = node?.data
    const container = data?.container
    if (!data || !container || container.type !== HTMLCARD_CONTAINER_TYPE) return
    useHtmlCardSourcePanelStore.getState().open({
      nodeId,
      documentId: container.documentId,
      cardPath: resolveRoomChildRef(
        typeof data.parent === 'string' ? data.parent : '',
        typeof data.cardRef === 'string' ? data.cardRef : nodeId,
      ),
      title: typeof data.label === 'string' ? data.label : '',
    })
  }, [graphStoreApi])

  /**
   * 覆盖层动作：构造一次并注册进 per-tab 状态源，菜单组件自行订阅。
   * 这里刻意不再作为 contextMenuProps 返回 —— 那会让 GraphPage 每次渲染都生成
   * 一串新字面量对象与内联箭头函数，memo(GraphCanvas) 形同虚设，菜单开关也会
   * 牵动整页 reconciliation。批量入口读取打开菜单时冻结的 selectedIds，不回读实时选中态。
   */
  const contextMenuActions = useMemo<ContextMenuActions>(() => ({
    onNewChild: handleContextMenuNewChild,
    onNewContainerChild: handleContextMenuNewContainerChild,
    onNewCardSpecContainerChild: handleContextMenuNewCardSpecContainerChild,
    onNewImageContainerChild: handleContextMenuNewImageContainerChild,
    onNewSketchContainerChild: handleContextMenuNewSketchContainerChild,
    onNewHtmlCardContainerChild: handleContextMenuNewHtmlCardContainerChild,
    onViewHtmlCardSource: handleViewHtmlCardSource,
    onEnterNode: handleEnterNode,
    onSelectSubtree: (nodeId: string) => {
      // 右键指定了明确的根：即使画布当前选中了别的节点，也只选中这一棵子树。
      graph.selectSubtree([nodeId])
    },
    onDelete: handleDelete,
    // 批量删除同样用打开菜单时冻结的 selectedIds，不回读 store。
    onDeleteSelection: () => handleDeleteSelection(contextMenuStore.getState().menu.selectedIds),
    onEdgeDelete: handleEdgeDelete,
    onEdgeStyle: handleEdgeStyle,
    onAddEmoji: (nodeId: string, position: { x: number, y: number }) => {
      // We use setTimeout to ensure the menu close event doesn't immediately dismiss the picker
      setTimeout(() => {
        document.dispatchEvent(new CustomEvent('topomind:add-emoji', { detail: { nodeId, position } }))
      }, 50)
    },
    // 批量入口一律使用打开菜单时冻结的 selectedIds，不回读 store。
    onMoveToRoom: (nodeId: string) => openMoveToRoom(nodeId, contextMenuStore.getState().menu.selectedIds),
    onMoveSelectionToRoom: () => openMoveIdsToRoom(contextMenuStore.getState().menu.selectedIds),
    onClearSelection: () => graph.deselectNode(),
    onOpenNodeDocument: openNodeDocument,
    onEditNodeBody: editNodeBody,
    onRemoveNodeBody: removeNodeBody,
    onLinkDocument: openLinkDocument,
    onSetNodeTitleVisible: setNodeTitleVisible,
    onFlipSelection: flipSelection,
    onGroupSelection: groupSelection,
    onPasteImport: openPasteImport,
    onClose: closeContextMenu,
  }), [
    handleContextMenuNewChild, handleContextMenuNewContainerChild,
    handleContextMenuNewCardSpecContainerChild, handleContextMenuNewImageContainerChild,
    handleContextMenuNewSketchContainerChild, handleContextMenuNewHtmlCardContainerChild,
    handleViewHtmlCardSource,
    handleEnterNode, graph, handleDelete, handleDeleteSelection,
    handleEdgeDelete, handleEdgeStyle, openMoveToRoom, openMoveIdsToRoom,
    openNodeDocument, editNodeBody, removeNodeBody, openLinkDocument,
    setNodeTitleVisible,
    flipSelection, groupSelection,
    openPasteImport, closeContextMenu, contextMenuStore,
  ])

  useEffect(() => {
    contextMenuStore.getState().setActions(contextMenuActions)
  }, [contextMenuStore, contextMenuActions])

  // 引用恒定的画布回调：memo(GraphCanvas) 才真正生效，开关菜单不再让画布重渲染。
  const canvasProps = useMemo(() => ({
    onNodeContextMenu: openNodeMenu,
    onEdgeContextMenu: handleCanvasEdgeContextMenu,
    onPaneContextMenu: openPaneMenu,
    onSelectionContextMenu: openSelectionMenu,
    onCloseContextMenu: closeContextMenu,
    // 组右键「移动到房间…」：搬运对象在打开对话框那一刻由显式归属冻结。
    onGroupMoveToRoom: openGroupMoveToRoom,
  }), [openNodeMenu, handleCanvasEdgeContextMenu, openPaneMenu, openSelectionMenu, closeContextMenu, openGroupMoveToRoom])

  return {
    canvasProps,
    moveDialogProps: {
      moveState,
      closeMoveToRoom,
      handleMoveNodesToRoom,
      // 整组移动时对话框按「组」措辞：成员数 / 子组数在打开那一刻已冻结。
      subjectLabel: moveState?.origin === 'group'
        ? `组「${moveState.groupName ?? '未命名组'}」（${moveState.nodeIds.length} 个成员`
          + `${moveState.groupIds.length > 1 ? `、${moveState.groupIds.length - 1} 个子组` : ''}）`
        : undefined,
    },
    pasteImportProps: {
      origin: pasteImportOrigin,
      onConfirm: handlePasteImport,
      onClose: closePasteImport,
    },
  }
}
