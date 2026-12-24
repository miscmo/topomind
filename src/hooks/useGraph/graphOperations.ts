/**
 * graphOperations — Node/edge CRUD and mutation operations for the graph
 *
 * Extracted from useGraph.ts to keep the hook focused on coordination.
 * All functions here deal with pure state transformations and storage I/O.
 */
import type { GraphMeta } from '../../core/storage'
import { PERFORMANCE_METRICS, startPerformanceSpan } from '../../core/performance-log'
import { CANVAS_OPERATIONS } from '@/shared/observability/performanceContract'
import { readCanvasScale } from './canvasPerformanceContext'
import { createGraphSaveProjection } from './graphSaveProjection'
import { buildGridOperations } from './gridOperations'
import { buildNodeCrudOperations } from './nodeCrudOperations'
import { buildEdgeOperations } from './edgeOperations'
import { buildNodeChangeOperations } from './nodeChangeOperations'
import { buildSelectionOperations } from './selectionOperations'
import { buildSelectionMirrorOperations } from './selectionMirrorOperations'
import { buildSelectionSubtreeOperations } from './selectionSubtreeOperations'
import { buildCellRegionShiftOperations } from './cellRegionShiftOperations'
import { buildGroupOperations } from './groupOperations'
import type { GraphState, GraphStoreApi } from '../../stores/graphStore'
import type { StorageApi } from './types'

import type { GraphSession } from '../../stores/tabs/tabStore'
import { getRoomGrid, useGraphUiStore } from '../../stores/graphUiStore'

// StorageApi 真源迁到 ./types（打断与 nodeCrudOperations 的类型循环），此处重导出兼容既有引用。
export type { StorageApi } from './types'

export interface GraphOpsDeps {
  tabId: string
  storage: StorageApi
  getActiveGraphSession: () => GraphSession
  loadRoom: (path: string, isCreating?: boolean) => Promise<void>
  isCreatingRef: { current: boolean }
  currentLoadedRoomPathRef: { current: string }
  storeApi: GraphStoreApi
}

export interface GraphSaveSnapshot {
  dirPath: string
  meta: GraphMeta
}

export function buildGraphOperations(deps: GraphOpsDeps) {
  const {
    tabId,
    storage,
    getActiveGraphSession,
    loadRoom,
    isCreatingRef,
    currentLoadedRoomPathRef,
    storeApi,
  } = deps

  // ===== Internal helpers =====

  // 每房间一份增量投影状态（按对象引用差量更新，未变化节点/边复用跨层引用）。
  // 房间切换时保留少量最近状态；温/冷缺失或大批量变更由投影内部回退完整链路。
  const saveProjections = new Map<string, ReturnType<typeof createGraphSaveProjection>>()
  const projectionFor = (dirPath: string) => {
    let projection = saveProjections.get(dirPath)
    if (!projection) {
      projection = createGraphSaveProjection()
      saveProjections.set(dirPath, projection)
      while (saveProjections.size > 4) {
        const oldest = saveProjections.keys().next().value
        if (oldest === undefined) break
        saveProjections.delete(oldest)
      }
    } else {
      // LRU：最近保存的房间排到末尾。
      saveProjections.delete(dirPath)
      saveProjections.set(dirPath, projection)
    }
    return projection
  }

  const buildGraphMetaSnapshot = (store: GraphState, dirPath: string): GraphMeta => {
    // 传入 store.nodes / store.edges 原数组（而不是每次 Array.from map）：增量投影按
    // 节点/边对象引用识别未变化条目，只重新计算变更项并复用下游 normalize / DB 载荷。
    const scale = readCanvasScale({ getState: () => store }, {
      operation: CANVAS_OPERATIONS.metaBuild,
      roomPath: dirPath,
    })
    const span = startPerformanceSpan(PERFORMANCE_METRICS.graphMetaBuild, {
      module: 'graphOperations',
      contextKey: dirPath,
      params: { ...scale },
    })
    try {
      const meta = projectionFor(dirPath).update({
        nodes: store.nodes,
        edges: store.edges,
        viewport: { zoom: store.viewport.zoom, pan: { x: store.viewport.x, y: store.viewport.y } },
        grid: getRoomGrid(dirPath),
        // 组表是房间级顶层字段：必须一起序列化，否则组只活在内存里、刷新即丢。
        groups: store.groups,
      })
      span.end({ metaNodeCount: store.nodes.length })
      return meta
    } catch (error) {
      span.fail(error)
      throw error
    }
  }

  const captureSaveSnapshot = (dirPath: string): GraphSaveSnapshot | null => {
    if (!dirPath) return null
    if (currentLoadedRoomPathRef.current !== dirPath) {
      return null
    }
    return {
      dirPath,
      meta: buildGraphMetaSnapshot(storeApi.getState(), dirPath),
    }
  }

  const saveSnapshot = async (snapshot: GraphSaveSnapshot | null) => {
    if (!snapshot?.dirPath) return
    await storage.flushGraphSave(snapshot.dirPath, () => snapshot.meta, undefined)
  }

  const saveNow = async (dirPath: string) => {
    await saveSnapshot(captureSaveSnapshot(dirPath))
  }

  const saveLater = async (dirPath: string) => {
    if (!dirPath) return
    if (currentLoadedRoomPathRef.current !== dirPath) return
    // 只捕获当前状态引用（O(1)），真正的 O(N+E) 序列化延迟到 SaveCoordinator 写盘前执行：
    // 300ms debounce 窗口内的连续操作（连续编辑）只构建一次最新状态；
    // 期间切房间时旧快照引用仍指向旧房间数据，不会把新房间写进旧路径。
    const state = storeApi.getState()
    // 同房间仍激活时读最新 store 快照（尤其视口可能在全量排程之后又变过），
    // 避免较早排程的全量写盘在视口轻量写之后把 zoom 写回旧值。
    const build = () => buildGraphMetaSnapshot(
      currentLoadedRoomPathRef.current === dirPath ? storeApi.getState() : state,
      dirPath,
    )
    await storage.saveGraphDebounced(dirPath, build, undefined)
  }

  /**
   * 仅视口 debounced 落盘：缩放结束等只改 zoom/pan 的保存走轻量载荷，
   * 不构建整图、不重传节点/边、主进程只更新 rooms 视口列。
   */
  const saveViewportLater = async (dirPath: string) => {
    if (!dirPath) return
    if (currentLoadedRoomPathRef.current !== dirPath) return
    const state = storeApi.getState()
    const buildViewport = () => ({
      zoom: state.viewport.zoom,
      pan: { x: state.viewport.x, y: state.viewport.y },
    })
    // 后端不支持轻量写时回退全量保存，保证视口不丢。
    const buildMetaFallback = () => buildGraphMetaSnapshot(
      currentLoadedRoomPathRef.current === dirPath ? storeApi.getState() : state,
      dirPath,
    )
    await storage.saveGraphViewportDebounced(dirPath, buildViewport, buildMetaFallback, undefined)
  }

  // ===== Node CRUD =====

  const nodeCrudOps = buildNodeCrudOperations({
    tabId,
    storage,
    getActiveGraphSession,
    loadRoom,
    saveNow,
      saveLater,
    isCreatingRef,
    currentLoadedRoomPathRef,
    storeApi,
  })

  // ===== Edge CRUD =====

  const edgeOps = buildEdgeOperations({
    getActiveGraphSession,
    saveNow,
      saveLater,
    storeApi,
    // 关系定义来自全局 _config.json 的 hydrate 结果；注入 getter 而不是让
    // 纯操作层直接依赖 store，回归脚本可以直接注入自定义定义真跑。
    getEdgeRelations: () => useGraphUiStore.getState().edgeRelations,
  })

  // ===== Node position changes =====

  const nodeChangeOps = buildNodeChangeOperations({
    tabId,
    getActiveGraphSession,
    saveNow,
      saveLater,
    storeApi,
  })

  // ===== Selection =====

  const selectionOps = buildSelectionOperations({
    tabId,
    storeApi,
  })

  // ===== 多选区域水平镜像（写闸门在 useGraph 统一包住） =====

  const selectionMirrorOps = buildSelectionMirrorOperations({
    getActiveGraphSession,
    saveLater,
    storeApi,
  })

  // ===== 选中子树（纯视图态：不过写闸门、不落盘） =====

  const selectionSubtreeOps = buildSelectionSubtreeOperations({ storeApi })

  // ===== 房间级格子尺寸（改一次只重算当前房间，不做全库迁移） =====

  const gridOps = buildGridOperations({
    getActiveGraphSession,
    saveNow,
    storeApi,
  })

  // ===== 按格子矩形整体定量平移（预览 / 标出命中节点 / 执行） =====

  const cellRegionShiftOps = buildCellRegionShiftOperations({
    getActiveGraphSession,
    saveLater,
    storeApi,
    selectNodeIds: selectionOps.selectNodeIds,
  })

  // ===== 编组（建组 / 解散 / 改名 / 改矩形 / 改样式；成员是派生的，没有成员调整） =====

  const groupOps = buildGroupOperations({
    getActiveGraphSession,
    saveLater,
    storeApi,
  })

  return {
    // Node CRUD
    ...nodeCrudOps,
    // Edge CRUD
    ...edgeOps,
    // Position changes
    ...nodeChangeOps,
    // Selection
    ...selectionOps,
    // Multi-selection horizontal mirror
    ...selectionMirrorOps,
    // Select whole subtree(s) rooted at the selected nodes
    ...selectionSubtreeOps,
    // 房间格子尺寸
    ...gridOps,
    // 按格子矩形整体平移
    ...cellRegionShiftOps,
    // 编组
    ...groupOps,
    // 替换式批量选中（组标题条点击 / 预览辅助共用）
    selectNodeIds: selectionOps.selectNodeIds,
    updateNodeEmojis: nodeCrudOps.updateNodeEmojis,
    // Internal
    captureSaveSnapshot,
    saveSnapshot,
    saveNow,
    saveLater,
    saveViewportLater,
  }
}

export type GraphOperations = ReturnType<typeof buildGraphOperations>
