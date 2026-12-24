/**
 * useGraph — graph orchestration hook
 *
 * Owns the public graph API for GraphContext and wires together:
 * - graph state and stable refs
 * - app store graph actions
 * - room loading
 * - graph persistence adapter
 * - node/edge operations
 * - React Flow event handlers
 * - room navigation
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useGraphUiStore } from '../stores/graphUiStore'
import { tabStore } from '../stores/tabs/tabStore'
import { useStorage, type Store } from '../core/storage'
import { buildGraphOperations } from './useGraph/graphOperations'
import { buildGraphNavigation } from './useGraph/navigation'
import { useGraphEventHandlers } from './useGraph/graphEventHandlers'
import { useGraphRoomLoader } from './useGraph/useGraphRoomLoader'
import { useGraphStorageApi } from './useGraph/useGraphStorageApi'
import { useGraphPersistence } from './useGraph/useGraphPersistence'
import { useGraphStoreApi } from '../stores/graphStore'
import { subscribeInput } from '../shared/input/inputBus'

import { generateId } from './useGraph/graphBuilder'
import { DEFAULT_EDGE_RELATION_ID } from '../domain/graph/edgeRelations'
import { filterReadOnlyEdgeChanges, filterReadOnlyNodeChanges } from '../domain/graph/canvasReadOnly'
import { isCanvasReadOnly } from '../stores/canvasReadOnlyStore'
import type { CellRegionShiftPlan } from '../domain/graph/cellRegionShift'

/**
 * 【画布只读闸门 2026-11-11】所有编辑方法在返回给页面之前统一过这一层。
 * 放在 useGraph 而不是 GraphContext，是因为右键菜单 / 页面级 actions 在 Provider
 * **外面**也持有同一个 graph 对象；只包 Provider 会漏掉「新建节点 / 删除 / 跨房间移动」。
 * 只读时返回与原方法同类型的空结果，调用方无需判空、也不会误以为操作成功。
 */
function guardCanvasEdit<A extends unknown[], R>(
  scope: string,
  fn: (...args: A) => R,
  blocked: () => R,
): (...args: A) => R {
  return (...args: A): R => (isCanvasReadOnly(scope) ? blocked() : fn(...args))
}

export function useGraph(tabId: string) {
  const storeApi = useGraphStoreApi()
  const storage = useStorage() as Store

  const defaultEdgeStyle = useGraphUiStore((s) => s.defaultEdgeStyle)
  const setSelectedEdgeId = useGraphUiStore((s) => s.setSelectedEdgeId)

  // 这两个只是跨渲染稳定的可变游标（读写全在事件 / 异步回调里，不参与渲染）：
  // 用稳定 state 盒子承载而不是 useRef，避免渲染期把 ref 传给 buildGraphOperations
  // 触发 react-hooks/refs（规则不区分「持有容器」与「读 .current」）。
  const [isCreatingRef] = useState<{ current: boolean }>(() => ({ current: false }))
  const [currentLoadedRoomPathRef] = useState<{ current: string }>(() => ({ current: '' }))
  /** roomLoader 先于 ops 创建：惰性对齐的落盘回调在 ops 建好后回填这个 ref。 */
  const gridAlignedSaveRef = useRef<((dirPath: string) => void) | null>(null)

  const getActiveGraphSession = useCallback(() => tabStore.getState().getGraphSession(tabId), [tabId])

  const { loadRoom } = useGraphRoomLoader({
    storage,
    getActiveGraphSession,
    storeApi,
    currentLoadedRoomPathRef,
    gridAlignedSaveRef,
  })

  const storageApi = useGraphStorageApi(storage)

  // ===== Graph operations (CRUD) =====

  const ops = useMemo(
    () => buildGraphOperations({
      tabId,
      storage: storageApi,
      getActiveGraphSession,
      loadRoom,
      isCreatingRef,
      currentLoadedRoomPathRef,
      storeApi,
    }),
    [tabId, storageApi, getActiveGraphSession, loadRoom, storeApi, isCreatingRef, currentLoadedRoomPathRef]
  )
  // 回填必须在 effect 里做：渲染期直接写 ref 会被并发渲染丢弃，也违反
  // react-hooks/refs。loadRoom 由后续 effect / 事件触发，读盘是异步的，
  // 等它完成时这里早已填好；即使首次没填上，惰性对齐本身幂等，下次打开会重试。
  useEffect(() => {
    gridAlignedSaveRef.current = (dirPath: string) => { void ops.saveLater(dirPath) }
  }, [ops])

  // 手势采样持有 rAF 循环与撤销历史暂停：卸载 / 窗口失焦 / 切换房间时必须中断收口，
  // 否则被中断的拖拽/缩放会让采样循环泄漏并阻塞后续同类手势。
  useEffect(() => () => ops.cancelActiveGestures(), [ops])
  useEffect(() => {
    const unsubscribeBlur = subscribeInput({
      id: `graph-ops-cancel-gestures:${tabId}`,
      types: ['windowblur'],
      phase: 'observer',
      handle: () => ops.cancelActiveGestures(),
    })
    let lastRoom = (() => {
      const session = getActiveGraphSession()
      return session.roomPath || session.kbPath || ''
    })()
    const unsubscribeTab = tabStore.subscribe(() => {
      const session = getActiveGraphSession()
      const nextRoom = session.roomPath || session.kbPath || ''
      if (nextRoom === lastRoom) return
      lastRoom = nextRoom
      ops.cancelActiveGestures()
    })
    return () => {
      unsubscribeBlur()
      unsubscribeTab()
    }
  }, [getActiveGraphSession, ops, tabId])

  // ===== React Flow event handlers =====

  const graphEvents = useGraphEventHandlers({
    tabId,
    ops,
    getActiveGraphSession,
    defaultEdgeStyle,
    setSelectedEdgeId,
    storeApi,
  })
  const {
    onNodesChange,
    onEdgesChange,
    onConnect,
    onConnectStart,
    onConnectEnd,
    onNodeClick,
    onEdgeClick,
    selectEdge,
    onPaneClick,
    navigateToChildRoom,
    onNodeContextMenu,
  } = graphEvents

  // ===== Room navigation =====

  const navigation = useMemo(
    () => buildGraphNavigation({
      tabId,
      getActiveGraphSession,
      captureSaveSnapshot: ops.captureSaveSnapshot,
      saveSnapshot: ops.saveSnapshot,
      loadRoom,
      storeApi,
    }),
    [tabId, getActiveGraphSession, ops.captureSaveSnapshot, ops.saveSnapshot, loadRoom, storeApi]
  )

  const { flushCurrentRoomSave, scheduleCurrentRoomSave, hasPendingCurrentRoomSave } = useGraphPersistence({
    getActiveGraphSession,
    saveNow: ops.saveNow,
    saveLater: ops.saveLater,
    saveViewport: ops.saveViewportLater,
    hasPendingSave: storageApi.hasPendingGraphSave,
  })

  /**
   * 原地刷新当前房间，绝不改变用户视角所在的房间。
   *
   * loadRoom 只替换图状态，不会动 tab 会话的 roomPath / roomHistory。跨房间移动的
   * 撤销/前进若传 sourceRoomPath 之类的硬编码路径，画布会显示 A 而面包屑仍是 B，
   * 之后 navigateToChildRoom 又按会话里的 B 解析子房间路径，导致再也进不去 B。
   * 因此这里只按「会话当前显示的房间」重载，并保留现有节点布局与相机视口。
   */
  const refreshCurrentRoom = useCallback(async () => {
    const session = getActiveGraphSession()
    const dirPath = session.roomPath || session.kbPath || ''
    if (!dirPath) return
    await loadRoom(dirPath, true, true)
  }, [getActiveGraphSession, loadRoom])

  const createEdge = useCallback(async (source: string, target: string) => {
    if (!source || !target || source === target) return null
    const edgeId = generateId('e-')
    // Tab 快捷键创建的是「右侧兄弟节点」，语义上恒为弱关联、不进层级树。
    // 用户手动画出来的连线才走必选关系浮层（见 graphEventHandlers.onConnect）。
    const created = await ops.addEdge(
      { source, target, sourceHandle: null, targetHandle: null },
      edgeId,
      defaultEdgeStyle,
      DEFAULT_EDGE_RELATION_ID,
    )
    return created ? edgeId : null
  }, [defaultEdgeStyle, ops])

  // ===== Public API =====
  // 只读闸门只包「写」方法；导航、选中、点击、保存、ref 一律放行，
  // 保证远景下仍能查看节点 / 右栏信息、进出房间、正常关闭页面保存。
  return useMemo(() => {
    const edit = <A extends unknown[], R>(fn: (...args: A) => R, blocked: () => R) =>
      guardCanvasEdit(tabId, fn, blocked)
    const noop = (): void => {}
    const noAsync = (): Promise<void> => Promise.resolve()
    const noId = (): Promise<string | null> => Promise.resolve(null)
    const noResult = (): Promise<boolean> => Promise.resolve(false)
    const noCount = (): Promise<number> => Promise.resolve(0)
    const noIds = (): Promise<string[]> => Promise.resolve([])
    const noBool = (): boolean => false
    // 结束整组拖动时若画布已变只读，仍必须收口事务：beginGroupMove 里暂停的
    // 撤销历史与 moveSession 只能由 cancelGroupMove 恢复，否则整个 tab 的 undo 会一直停摆。
    const noEndGroupMove = (): Promise<boolean> => {
      ops.cancelGroupMove()
      return Promise.resolve(false)
    }
    // 只读写闸门拦下区域平移时回一个「不可执行」的计划，面板据此提示而不是误以为成功。
    const noRegionShiftPlan = (): Promise<CellRegionShiftPlan> => Promise.resolve({
      ok: false,
      rejection: 'read-only',
      requestedSteps: 0,
      maxSteps: 0,
      steps: 0,
      affectedIds: [],
      positions: new Map(),
      outsideOverlapCount: 0,
    })
    return {
    loadRoom,
    refreshCurrentRoom,
    navigateBack: navigation.navigateBack,
    navigateToRoom: navigation.navigateToRoom,
    navigateToRoot: navigation.navigateToRoot,
    // 只读时只放行 select / dimensions（查看态 + xyflow 测量 + auto-size），
    // position / remove / add / replace 一律在进 store 之前被过滤掉。
    onNodesChange: (changes: Parameters<typeof onNodesChange>[0]) =>
      onNodesChange(isCanvasReadOnly(tabId) ? filterReadOnlyNodeChanges(changes) : changes),
    onEdgesChange: (changes: Parameters<typeof onEdgesChange>[0]) =>
      onEdgesChange(isCanvasReadOnly(tabId) ? filterReadOnlyEdgeChanges(changes) : changes),
    onConnect: edit(onConnect, noop),
    onConnectStart: edit(onConnectStart, noop),
    onConnectEnd: edit(onConnectEnd, noop),
    onNodeClick,
    onEdgeClick,
    selectEdge,
    onPaneClick,
    navigateToChildRoom,
    onNodeContextMenu,
    createChildNode: edit(ops.createChildNode, noId),
    deleteChildNode: edit(ops.deleteChildNode, noResult),
    deleteChildNodes: edit(ops.deleteChildNodes, noIds),
    renameNode: edit(ops.renameNode, noResult),
    applyNodeTemplate: edit(ops.applyNodeTemplate, noAsync),
    updateRoomGridSize: edit(ops.updateRoomGridSize, noAsync),
    updateNodeEmojis: edit(ops.updateNodeEmojis, noAsync),
    setNodeBodyDocumentId: edit(ops.setNodeBodyDocumentId, noAsync),
    clearNodeBodyDocumentId: edit(ops.clearNodeBodyDocumentId, noAsync),
    selectNode: ops.selectNode,
    deselectNode: ops.deselectNode,
    // 选中子树只改运行时 selected 字段：与 selectNode 一样放行，只读远景下也能查看。
    selectSubtree: ops.selectSubtree,
    // 按格子矩形整体平移：预览 / 标出命中节点是只读或视图态，一律放行；只有执行过写闸门。
    previewCellRegionShift: ops.previewCellRegionShift,
    selectNodesInsideCellRegion: ops.selectNodesInsideCellRegion,
    shiftNodesInCellRegion: edit(ops.shiftNodesInCellRegion, noRegionShiftPlan),
    // 编组：全部是写操作，一律过唯一写闸门；选中整组成员是视图态，放行。
    createGroup: edit(ops.createGroup, noId),
    dissolveGroup: edit(ops.dissolveGroup, noResult),
    renameGroup: edit(ops.renameGroup, noResult),
    updateGroupFrame: edit(ops.updateGroupFrame, noResult),
    updateGroupFrameStyle: edit(ops.updateGroupFrameStyle, noResult),
    clearGroupFrameStyle: edit(ops.clearGroupFrameStyle, noResult),
    resetAllGroupFrameStyles: edit(ops.resetAllGroupFrameStyles, noCount),
    setGroupHeaderVisible: edit(ops.setGroupHeaderVisible, noResult),
    // 拖整组：逐帧位移同样过写闸门（事务中途切到只读时不能继续改内存）。
    // 取消不过闸门，保证任何情况下都能把暂停的历史恢复回来。
    beginGroupMove: edit(ops.beginGroupMove, noBool),
    applyGroupMove: edit(ops.applyGroupMove, noBool),
    endGroupMove: edit(ops.endGroupMove, noEndGroupMove),
    cancelGroupMove: ops.cancelGroupMove,
    selectNodeIds: ops.selectNodeIds,
    createEdge: edit(createEdge, noId),
    // 【多选镜像 2026-11-11】与其余写操作一样过唯一闸门：缩小/有隐藏节点时禁写。
    flipSelectionHorizontally: edit(ops.flipSelectionHorizontally, noResult),
    updateEdgeRelation: edit(ops.updateEdgeRelation, noResult),
    // 双击连线写自定义关系名同样落在唯一写闸门里：缩小 / 有隐藏节点时不可编辑。
    updateEdgeRelationLabel: edit(ops.updateEdgeRelationLabel, noResult),
    updateEdgeStyle: edit(ops.updateEdgeStyle, noAsync),
    updateEdgeAnchor: edit(ops.updateEdgeAnchor, noAsync),
    deleteEdge: edit(ops.deleteEdge, noResult),
    flushCurrentRoomSave,
    scheduleCurrentRoomSave,
    hasPendingCurrentRoomSave,
    isCreatingRef,
    }
  }, [
    tabId,
    loadRoom,
    refreshCurrentRoom,
    navigation,
    ops,
    onNodesChange,
    onEdgesChange,
    onConnect,
    onConnectStart,
    onConnectEnd,
    onNodeClick,
    onEdgeClick,
    selectEdge,
    onPaneClick,
    navigateToChildRoom,
    onNodeContextMenu,
    isCreatingRef,
    createEdge,
    flushCurrentRoomSave,
    scheduleCurrentRoomSave,
    hasPendingCurrentRoomSave,
  ])
}
