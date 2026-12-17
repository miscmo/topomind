import { logger } from '../../core/logger'
import { logAction } from '../../core/log-backend'
import { CANVAS_OPERATIONS } from '@/shared/observability/performanceContract'
import { PERFORMANCE_METRICS, newPerformanceTraceId, startPerformanceSpan } from '../../core/performance-log'
import { readCanvasScale, startCanvasSpan } from './canvasPerformanceContext'
import {
  applyNodeTemplatePatch,
  buildCreatedKnowledgeNode,
  generateId,
  type NodeTemplatePatch,
} from './graphBuilder'
import { resolveRoomChildRef } from '../../domain/graph/path-utils'
import { applyNodeSelection } from './selectionCore'
import { nodeCellRect, resolveDropTargetGroup, type NodeGroup } from '../../domain/graph/nodeGroups'
import { getRoomGrid, getRoomNewNodeCells, useGraphUiStore } from '../../stores/graphUiStore'
import { gridCellsToDimensions, snapCanvasGridPosition } from '../../domain/graph/canvasGrid'
import { createChildCardNode, renameCardNode } from '../../application/graph'
import type { StorageApi } from './graphOperations'
import type { GraphStoreApi } from '../../stores/graphStore'

/**
 * 新建节点尺寸按「格数」配置，落盘/内存存的是像素：用目标房间自己的格子尺寸换算。
 * 于是格子一变，新节点自动跟着变，且永远是整数格。
 * 【2026-12-10】占格改为**每个画布可独立设置**：先读本房间的 roomNewNodeSizes，
 * 没有记录才回落全局 defaultNodeSize（老档行为逐像素不变）。
 * 粘贴导入等批量入口会显式给已是整格的像素尺寸，避免整批节点套用默认 4×3 格
 * 而互相重叠；buildCreatedKnowledgeNode 内部仍会再吸附一次，保证不出整数格。
 */
export interface CreatedNodeOptions {
  editTitle?: boolean
  size?: { width: number; height: number }
  /** 「在组内新建」的归属：由 createChildNode 按最终落点算好，乐观/冷路径共用同一份。 */
  groupId?: string
}

/**
 * 新建归属的唯一判定点：按**最终吸附后的落点格矩形**完全落在哪个组里取最内层。
 * 这是「创建时刻」的显式动作，不是几何变化后的隐式吸入；与拖入高亮共用
 * resolveDropTargetGroup，口径完全一致。没给坐标（走默认排布）时不编入。
 */
function resolveCreatedNodeOwner(
  roomPath: string,
  position: { x: number; y: number } | undefined,
  size: { width: number; height: number },
  groups: Record<string, NodeGroup>,
): string | undefined {
  const snapped = resolveCreatedNodePosition(roomPath, position)
  if (!snapped) return undefined
  const rect = nodeCellRect({ id: '', position: snapped, width: size.width, height: size.height }, getRoomGrid(roomPath))
  return resolveDropTargetGroup(rect, groups)
}

function resolveCreatedNodeSize(roomPath: string, options?: CreatedNodeOptions): { width: number; height: number } {
  const size = options?.size
  if (size && Number.isFinite(size.width) && Number.isFinite(size.height)
    && size.width > 0 && size.height > 0) return size
  const cells = getRoomNewNodeCells(roomPath) ?? useGraphUiStore.getState().defaultNodeSize
  return gridCellsToDimensions(cells, getRoomGrid(roomPath))
}

/**
 * 画布右键等入口给的是鼠标落点的任意像素坐标；新建节点不走 change 链路，
 * 所以这里显式钉到房间格点，保证新节点一出现就贴着格线。
 * 不给坐标时仍交给 buildCreatedKnowledgeNode 的默认排布（那边同样吸附）。
 */
function resolveCreatedNodePosition(roomPath: string, position?: { x: number; y: number }) {
  if (!position) return undefined
  return snapCanvasGridPosition(position, getRoomGrid(roomPath))
}

export interface NodeCrudOperationsDeps {
  tabId: string
  storage: StorageApi
  getActiveGraphSession: () => { kbPath: string; roomPath: string; roomName: string }
  loadRoom: (path: string, isCreating?: boolean) => Promise<void>
  saveNow: (dirPath: string) => Promise<void>
  saveLater: (dirPath: string) => Promise<void>
  isCreatingRef: { current: boolean }
  /** 快路径必须确认当前房间已加载完成，否则保存快照会被 captureSaveSnapshot 丢弃。 */
  currentLoadedRoomPathRef: { current: string }
  /** 需要 temporal.pause()：删除不进 undo 历史，避免撤销出「目录已进回收站」的空壳节点。 */
  storeApi: GraphStoreApi
}

export function buildNodeCrudOperations(deps: NodeCrudOperationsDeps) {
  const {
    storage,
    getActiveGraphSession,
    loadRoom,
    saveNow,
    saveLater,
    isCreatingRef,
    currentLoadedRoomPathRef,
    storeApi,
  } = deps

  /**
   * 【新建即唯一选中 · 唯一真源】
   * 新建节点是**替换式**选中：只有新节点 selected，其余一律取消。
   *
   * 旧实现把它写成了加法 —— buildCreatedKnowledgeNode 硬编码 `selected: true`，
   * 乐观路径 `setNodes([...nodes, newNode])` 从不清别人的 selected；冷路径的
   * editTitle 分支又用整数组 map 做替换。同一语义两条路径两套口径，于是
   * 「选中 A → 右键空白 → 新建节点」会同时选中 A 和新节点。
   * 现在两条路径都收敛到 selectionCore.applyNodeSelection（增量、只改真正变化的节点）。
   */
  const selectOnlyCreatedNode = (cardId: string) => {
    applyNodeSelection(storeApi, (node) => node.id === cardId)
  }

  /**
   * 冷路径：把节点建进子房间（parentId 非空），或当前房间还没加载完成时。
   * 保留原来的「全量写盘 → 写子房间 layout → 重载房间」链，语义零变更；
   * 画布新建的热路径不会走到这里。
   */
  const createChildNodeViaReload = async (
    name: string,
    targetPath: string,
    reloadPath: string,
    position?: { x: number; y: number },
    options?: CreatedNodeOptions,
  ): Promise<string | null> => {
    const graphSession = getActiveGraphSession()
    const roomPath = graphSession.roomPath || null
    isCreatingRef.current = true
    const perfSpan = startPerformanceSpan(PERFORMANCE_METRICS.nodeCreate, {
      module: 'graphOperations',
      traceId: newPerformanceTraceId('graph'),
      contextKey: reloadPath,
      params: {
        strategy: 'reload',
        ...readCanvasScale(storeApi, { operation: CANVAS_OPERATIONS.create, roomPath: reloadPath }),
        roomPath,
      },
    })
    try {
      if (reloadPath) await saveNow(reloadPath)
      const cardId = generateId('card-')
      const result = await createChildCardNode(storage, {
        name,
        parentRef: targetPath,
        reloadRef: reloadPath,
        cardId,
        position: resolveCreatedNodePosition(graphSession.roomPath || reloadPath, position),
        size: resolveCreatedNodeSize(graphSession.roomPath || reloadPath, options),
        groupId: options?.groupId,
      })
      logAction('node.create', 'graphOperations', {
        nodeName: name,
        nodeId: cardId,
        parentPath: targetPath,
        newPath: result.newRef ?? null,
        roomPath: graphSession.roomPath || null,
        kbPath: graphSession.kbPath || null,
        reloadPath: reloadPath || null,
      })
      await loadRoom(reloadPath, true)
      isCreatingRef.current = false
      // 新建即唯一选中（替换式），两条创建路径共用同一个写入口。
      selectOnlyCreatedNode(cardId)
      if (options?.editTitle) {
        const loadedStore = storeApi.getState()
        loadedStore.updateNode(cardId, (node) => ({
          ...node,
          data: { ...node.data, titleEditRequested: true },
        }))
      }
      perfSpan.end({ nodeId: cardId, strategy: 'reload' })
      return cardId
    } catch (e) {
      perfSpan.fail(e)
      isCreatingRef.current = false
      logger.catch('graphOperations', 'createChildNode', e)
      logAction('node.create_failed', 'graphOperations', {
        reason: 'exception',
        nodeName: name,
        parentPath: targetPath,
        roomPath: graphSession.roomPath || null,
        kbPath: graphSession.kbPath || null,
        error: (e as Error)?.message || String(e),
      })
      return null
    }
  }

  /**
   * 画布新建热路径：**同步**把节点插进内存，React 下一帧就画出来，不等待任何 IO。
   *
   * 旧实现为了 1 个新节点会串行跑「saveNow 全量写盘 → createChildCardNode 读+写整份
   * layout → loadRoom 重扫 N 个节点的目录摘要并重建全部节点 → 再全量 map 一遍设标题
   * 编辑态」，全 O(N) 且全部完成才更新 UI；节点 >400 时体感约半秒。现在落盘交给后台
   * debounced 保存：从内存构建完整 meta，与用户紧接着的改名 / 拖动按房间 key 合并成
   * 一次写盘，既不阻塞这一帧，也不会与 pending save 互相覆盖。
   */
  const createChildNodeOptimistic = async (
    name: string,
    roomPath: string,
    position?: { x: number; y: number },
    options?: CreatedNodeOptions,
  ): Promise<string | null> => {
    const graphSession = getActiveGraphSession()
    const cardId = generateId('card-')
    const store = storeApi.getState()
    if (store.nodesMap.has(cardId)) {
      logAction('node.create_failed', 'graphOperations', { reason: 'duplicate-id', nodeId: cardId })
      return null
    }
    const perfSpan = startPerformanceSpan(PERFORMANCE_METRICS.nodeCreate, {
      module: 'graphOperations',
      traceId: newPerformanceTraceId('graph'),
      contextKey: roomPath,
      params: {
        strategy: 'optimistic',
        ...readCanvasScale(storeApi, { operation: CANVAS_OPERATIONS.create, roomPath }),
        roomPath,
      },
    })
    try {
      const newNode = buildCreatedKnowledgeNode({
        roomPath,
        kbPath: graphSession.kbPath,
        cardId,
        name,
        position: resolveCreatedNodePosition(roomPath, position),
        size: resolveCreatedNodeSize(roomPath, options),
        editTitle: options?.editTitle === true,
        fallbackIndex: store.nodes.length,
        templateId: useGraphUiStore.getState().nodeStyleTemplates.defaultTemplateId,
        grid: getRoomGrid(roomPath),
        groupId: options?.groupId,
      })
      // 唯一一次同步写入：未变更节点保持原引用，reconcileMap 只补一条。
      store.setNodes([...store.nodes, newNode])
      // 新建即唯一选中（替换式）：把其它仍被选中的节点清掉。
      // 与上一行同处一个同步段，React 批处理后只渲染一次。
      selectOnlyCreatedNode(cardId)
      logAction('node.create', 'graphOperations', {
        nodeName: name,
        nodeId: cardId,
        parentPath: roomPath,
        newPath: `${roomPath}/${cardId}`,
        roomPath: graphSession.roomPath || null,
        kbPath: graphSession.kbPath || null,
        reloadPath: roomPath,
        strategy: 'optimistic',
      })
      // 刻意不等待它：这一帧到此结束。错误由保存协调器保留 dirty 状态，
      // close guard / 后续 schedule 会重试；不引入特殊的回滚逻辑。
      void saveLater(roomPath).catch((cause) => {
        logger.catch('graphOperations', 'createChildNode:saveLater', cause)
      })
      perfSpan.end({ nodeId: cardId, strategy: 'optimistic' })
      return cardId
    } catch (e) {
      perfSpan.fail(e)
      logger.catch('graphOperations', 'createChildNode', e)
      logAction('node.create_failed', 'graphOperations', {
        reason: 'exception',
        nodeName: name,
        parentPath: roomPath,
        roomPath: graphSession.roomPath || null,
        kbPath: graphSession.kbPath || null,
        error: (e as Error)?.message || String(e),
      })
      return null
    }
  }

  const createChildNode = async (name: string, parentId?: string, position?: { x: number; y: number }, options?: CreatedNodeOptions): Promise<string | null> => {
    const graphSession = getActiveGraphSession()
    const dirPath = graphSession.roomPath
    const currentRoomPath = dirPath || graphSession.kbPath
    const targetPath = parentId ? resolveRoomChildRef(currentRoomPath, parentId) : currentRoomPath
    if (!targetPath) {
      logAction('node.create_failed', 'graphOperations', {
        reason: dirPath ? 'targetPath-empty' : 'not-inside-room',
        nodeName: name,
        parentId: parentId || null,
        roomPath: graphSession.roomPath || null,
        kbPath: graphSession.kbPath || null,
      })
      return null
    }

    const reloadPath = currentRoomPath || getActiveGraphSession().kbPath || ''
    // 「在组内新建」按最终落点判定一次，两条路径共用，避免乐观/冷路径两套口径。
    const groupId = resolveCreatedNodeOwner(
      currentRoomPath, position, resolveCreatedNodeSize(currentRoomPath, options), storeApi.getState().groups,
    )
    const resolvedOptions: CreatedNodeOptions = groupId ? { ...options, groupId } : { ...options }
    // 房间未加载完成时 captureSaveSnapshot 会丢弃快照，节点就会只停在内存里；
    // 这种情况下连同子房间分支一起退回旧链，保证磁盘一定被写入。
    if (!reloadPath || parentId || currentLoadedRoomPathRef.current !== reloadPath) {
      return createChildNodeViaReload(name, targetPath, reloadPath, position, resolvedOptions)
    }
    return createChildNodeOptimistic(name, reloadPath, position, resolvedOptions)
  }

  /**
   * 删除节点热路径：删 1 个节点不需要重读整房间。
   *
   * 旧链为了同步 UI 串行跑了「deleteCardNodeAndPruneGraph 直接改 store 内部 Map →
   * saveNow 全量写盘 → loadRoom 重扫 N 个节点的目录摘要、重建全部节点、
   * replaceGraphSession 全量 setNodes + 清空 undo 历史 + loading 遮罩 → 再全量 map
   * 清选中」。全 O(N) 且 await 完才更新 UI，节点 >400 时体感约半秒。
   *
   * 现在：唯一 IO 是把被删节点**自己的目录** rename 进回收站（局部、不扫描全库），
   * 成功后同步用 store 原语一次 filter 掉节点与关联边（React 同一批更新，
   * 未变更节点保持引用），落盘交给后台 debounced 保存按房间 key 合并。
   *
   * temporal.pause() 包住这次删除：目录已进回收站，若允许 Ctrl+Z 撤销会造出
   * 「节点回来了但文档/子房间没了」的空壳节点；同时保留此前的 undo 历史
   * （旧链的 replaceGraphSession 会把全部历史清空）。
   */
  const deleteChildNode = async (nodeId: string): Promise<boolean> => {
    const store = storeApi.getState()
    const nodeLabel = store.nodesMap.get(nodeId)?.data.label ?? nodeId
    const dirPath = getActiveGraphSession().roomPath
    const currentRoomPath = dirPath || getActiveGraphSession().kbPath || ''
    const cardPath = resolveRoomChildRef(currentRoomPath, nodeId)
    const perfSpan = startPerformanceSpan(PERFORMANCE_METRICS.nodeDelete, {
      module: 'graphOperations',
      traceId: newPerformanceTraceId('graph'),
      contextKey: currentRoomPath,
      params: {
        nodeId,
        cardPath,
        ...readCanvasScale(storeApi, { operation: CANVAS_OPERATIONS.delete, roomPath: currentRoomPath }),
      },
    })
    try {
      // 失败时内存与 UI 保持原样，语义与旧链一致；这里只等一次局部 rename IO。
      await storage.deleteCard(cardPath, nodeLabel)
      logAction('node.delete', 'graphOperations', {
        nodeId, label: nodeLabel, path: cardPath, strategy: 'optimistic',
      })

      const temporal = storeApi.temporal.getState()
      temporal.pause()
      try {
        const current = storeApi.getState()
        current.removeNodes([nodeId])
        current.removeEdgesByNodeIds([nodeId])
      } finally {
        temporal.resume()
      }

      // 后台合并落盘：快照从删除后的 store 构建，含被裁掉的关联边；
      // 与紧接着的其它编辑按房间 key 合并成一次写盘，不阻塞这一帧。
      if (currentRoomPath) {
        void saveLater(currentRoomPath).catch((cause) => {
          logger.catch('graphOperations', 'deleteChildNode:saveLater', cause)
        })
      }
      perfSpan.end({ nodeId, strategy: 'optimistic' })
      return true
    } catch (e) {
      perfSpan.fail(e)
      logger.catch('graphOperations', 'deleteChildNode', e)
      return false
    }
  }

  /**
   * 多选批量删除：与 deleteChildNode 热路径同源，但把 N 次 store 更新 / temporal.pause /
   * saveLater 收敛成各一次。目录删除仍是「每个节点自己的目录 rename 进回收站」的局部 IO，
   * 并发跑在主进程的同步 handler 里，互不干扰。
   *
   * 部分失败时只从内存移除真正进回收站的节点，返回成功 id 列表供上层提示，
   * 绝不把「目录还在、内存里没了」这种不一致扩散成整批成功。
   */
  const deleteChildNodes = async (nodeIds: readonly string[]): Promise<string[]> => {
    const store = storeApi.getState()
    const ids = [...new Set(nodeIds)].filter((id) => store.nodesMap.has(id))
    if (ids.length === 0) return []
    const currentRoomPath = getActiveGraphSession().roomPath || getActiveGraphSession().kbPath || ''
    const span = startCanvasSpan(storeApi, {
      operation: CANVAS_OPERATIONS.deleteBatch,
      roomPath: currentRoomPath,
      affectedCount: ids.length,
    })
    const results = await Promise.all(ids.map(async (nodeId) => {
      const cardPath = resolveRoomChildRef(currentRoomPath, nodeId)
      try {
        await storage.deleteCard(cardPath, store.nodesMap.get(nodeId)?.data.label ?? nodeId)
        logAction('node.delete', 'graphOperations', {
          nodeId, path: cardPath, strategy: 'optimistic-batch',
        })
        return nodeId
      } catch (e) {
        logger.catch('graphOperations', 'deleteChildNodes', e)
        return null
      }
    }))
    const deletedIds = results.filter((id): id is string => id !== null)
    if (deletedIds.length === 0) {
      span.fail(new Error('批量删除：全部目录删除失败'), { requested: ids.length })
      return []
    }
    // 与单删一致：目录已进回收站，撤销会造出空壳节点，因此这段不进 undo 历史。
    const temporal = storeApi.temporal.getState()
    temporal.pause()
    try {
      const current = storeApi.getState()
      current.removeNodes(deletedIds)
      current.removeEdgesByNodeIds(deletedIds)
    } finally {
      temporal.resume()
    }
    if (currentRoomPath) {
      void saveLater(currentRoomPath).catch((cause) => {
        logger.catch('graphOperations', 'deleteChildNodes:saveLater', cause)
      })
    }
    span.end({ deleted: deletedIds.length, requested: ids.length })
    return deletedIds
  }

  const renameNode = async (nodeId: string, newName: string): Promise<boolean> => {
    const dirPath = getActiveGraphSession().roomPath
    const currentRoomPath = dirPath || getActiveGraphSession().kbPath || ''
    const cardPath = resolveRoomChildRef(currentRoomPath, nodeId)
    try {
      await renameCardNode(storage, cardPath, newName)
      const store = storeApi.getState()
      const oldName = store.nodesMap.get(nodeId)?.data.label ?? nodeId
      logAction('node.rename', 'graphOperations', { nodeId, oldName, newName, path: cardPath })
      
      store.updateNode(nodeId, (node) => ({ ...node, data: { ...node.data, label: newName } }))

      if (currentRoomPath) await saveLater(currentRoomPath)
      return true
    } catch (e) {
      logger.catch('graphOperations', 'renameNode', e)
      return false
    }
  }

  // 【P4】散装外观写入口（updateNodeStyle / updateNodesStyle / clearNodesStyle）
  // 整体下线：节点外观唯一写入方式是在画布设置里编辑模板，节点只切换 templateId。
  // 节点级排版（显示标题 / 横竖向）走下方 applyNodeTemplate，不再经过样式白名单。

  const updateNodeEmojis = async (nodeId: string, emojis: string[] | undefined): Promise<void> => {
    const store = storeApi.getState()
    const node = store.nodesMap.get(nodeId)
    if (!node) return

    store.updateNode(nodeId, (currentNode) => ({
      ...currentNode,
      data: {
        ...currentNode.data,
        emojis,
      },
    }))

    const graphSession = getActiveGraphSession()
    const currentRoomPath = graphSession.roomPath || graphSession.kbPath || ''
    if (currentRoomPath) await saveLater(currentRoomPath)
    logAction('node.style_update', 'graphOperations', { nodeId, emojis })
  }

  /**
   * 写回「节点正文主文档」指针。
   *
   * 与 updateNodeEmojis 完全同构：updateNode 只改内存，必须显式 saveLater 才会
   * 把 primaryDocumentId 合并进 _graph.json。直接在组件里裸调 updateNode 会出现
   * 「画面上正文区有了、刷新后指针丢失」的静默回归。
   * 不新增 logAction 事件名，避免改动 C12 事件覆盖率生成产物。
   */
  const setNodeBodyDocumentId = async (nodeId: string, documentId: string): Promise<void> => {
    const store = storeApi.getState()
    if (!store.nodesMap.has(nodeId) || !documentId) return
    store.updateNode(nodeId, (currentNode) => ({
      ...currentNode,
      data: {
        ...currentNode.data,
        primaryDocumentId: documentId,
        hasDetail: true,
      },
    }))
    const graphSession = getActiveGraphSession()
    const currentRoomPath = graphSession.roomPath || graphSession.kbPath || ''
    if (currentRoomPath) await saveLater(currentRoomPath)
  }

  /**
   * 移除「节点正文」：只清 primaryDocumentId 指针，不删 _docs 里的文档。
   *
   * 指针是画布预览 / 右栏置顶的唯一关联，文档本身是普通 smart 文档，保留它才能让
   * 「打开节点文档」照常访问、再次添加正文时复用同一篇（内容不丢）。
   * hasDetail 由 _docs 是否有文档推导，文档还在，所以不动它。
   * 同样必须显式 saveLater：磁盘是全量重写，undefined 字段随后被 JSON 序列化丢掉，
   * 只改 store 会出现「画面已回退、刷新后正文又回来」。
   */
  const clearNodeBodyDocumentId = async (nodeId: string): Promise<void> => {
    const store = storeApi.getState()
    const currentNode = store.nodesMap.get(nodeId)
    if (!currentNode?.data.primaryDocumentId) return
    store.updateNode(nodeId, (node) => {
      const data = { ...node.data }
      delete data.primaryDocumentId
      return { ...node, data }
    })
    const graphSession = getActiveGraphSession()
    const currentRoomPath = graphSession.roomPath || graphSession.kbPath || ''
    if (currentRoomPath) await saveLater(currentRoomPath)
  }

  /**
   * 模板化改造 P2：切模板 / 改节点级排版（显示标题、横竖向）的唯一写入口。
   * 节点级写入的唯一正规链路：一次 setNodes + saveLater 落盘，绝不裸写 store。
   */
  const applyNodeTemplate = async (nodeIds: string[], patch: NodeTemplatePatch): Promise<void> => {
    const store = storeApi.getState()
    const nextNodes = applyNodeTemplatePatch(store.nodes, nodeIds, patch)
    if (!nextNodes) return
    store.setNodes(nextNodes)
    const graphSession = getActiveGraphSession()
    const currentRoomPath = graphSession.roomPath || graphSession.kbPath || ''
    if (currentRoomPath) await saveLater(currentRoomPath)
    logAction('node.style_update', 'graphOperations', {
      nodeIds,
      templateId: patch.templateId,
      showNodeTitle: patch.showNodeTitle,
      titleLayout: patch.titleLayout,
    })
  }

  return {
    createChildNode,
    deleteChildNode,
    deleteChildNodes,
    renameNode,
    applyNodeTemplate,
    updateNodeEmojis,
    setNodeBodyDocumentId,
    clearNodeBodyDocumentId,
  }
}
