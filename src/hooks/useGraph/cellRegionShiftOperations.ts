/**
 * 「按格子矩形整体平移」写回层：把 domain 纯函数的计划一次性写回 store 并保存。
 *
 * 关键点：
 *  - **一步 undo**：pause → 一次 setNodes → resume → 手动 commit，与拖拽 / 镜像翻转
 *    同一套 begin/finish 机制。整批节点的一次平移必须只占一条历史，否则撤销一次
 *    只回退一部分节点，画面会停在半路上。
 *  - 只改 position，其余字段由展开语法透传；不新增任何落盘字段，也不碰节点字段白名单。
 *  - 未被平移的节点保持原引用（computeIncrementalNodes），几百个节点一起动也不触发全图重渲染。
 *  - 保存走 saveLater：captureSaveSnapshot 读的是 set 之后的最新 store。
 *  - 预览 / 选中命中节点都是**只读或视图态**，不过写闸门、不落盘。
 */
import type { StoreApi } from 'zustand'
import {
  captureGraphHistorySnapshot,
  commitGraphHistorySnapshot,
  graphNodeIndexCache,
  type GraphState,
  type GraphStoreApi,
} from '../../stores/graphStore'
import { computeIncrementalNodes } from '../../domain/graph/incrementalNodes'
import {
  collectNodesInsideRegion,
  planCellRegionShift,
  type CellRegion,
  type CellRegionShiftDirection,
  type CellRegionShiftPlan,
} from '../../domain/graph/cellRegionShift'
import { getRoomGrid } from '../../stores/graphUiStore'
import { CANVAS_OPERATIONS } from '@/shared/observability/performanceContract'
import { startCanvasSpan } from './canvasPerformanceContext'

export interface CellRegionShiftOperationsDeps {
  getActiveGraphSession: () => { kbPath: string; roomPath: string; roomName: string }
  saveLater: (dirPath: string) => Promise<void>
  storeApi: StoreApi<GraphState>
  /** 注入而不是自己实现选中：选中态唯一写入口在 selectionOperations。 */
  selectNodeIds: (nodeIds: readonly string[]) => void
}

export function buildCellRegionShiftOperations({
  getActiveGraphSession,
  saveLater,
  storeApi,
  selectNodeIds,
}: CellRegionShiftOperationsDeps) {
  const resolveRoom = () => {
    const session = getActiveGraphSession()
    const roomPath = session.roomPath || session.kbPath || ''
    return { roomPath, grid: getRoomGrid(roomPath) }
  }

  /** 只读预览：命中多少节点、最多能移几格、会不会压到区域外节点。绝不写库。 */
  const previewCellRegionShift = (
    region: CellRegion,
    direction: CellRegionShiftDirection,
    steps: number,
  ): CellRegionShiftPlan => {
    const { grid } = resolveRoom()
    return planCellRegionShift(storeApi.getState().nodes, grid, region, direction, steps)
  }

  /**
   * 预览辅助：把完全落在区域内的节点设为选中（替换式），返回命中数量。
   * 纯视图态：不落盘、不进 undo，只读画布下也允许。
   */
  const selectNodesInsideCellRegion = (region: CellRegion): number => {
    const { grid } = resolveRoom()
    const ids = collectNodesInsideRegion(storeApi.getState().nodes, grid, region)
    if (ids.length === 0) return 0
    selectNodeIds(ids)
    return ids.length
  }

  /** 执行平移。被拒绝（越界 / 没有命中 / 脏参数）时原样返回计划，不写库不落盘。 */
  const shiftNodesInCellRegion = async (
    region: CellRegion,
    direction: CellRegionShiftDirection,
    steps: number,
  ): Promise<CellRegionShiftPlan> => {
    const store = storeApi.getState()
    const { roomPath, grid } = resolveRoom()
    const plan = planCellRegionShift(store.nodes, grid, region, direction, steps)
    if (!plan.ok) return plan

    const perfSpan = startCanvasSpan(storeApi, {
      operation: CANVAS_OPERATIONS.regionShift,
      roomPath,
      affectedCount: plan.affectedIds.length,
    })

    const graphStoreApi = storeApi as GraphStoreApi
    const baseline = captureGraphHistorySnapshot(store)
    const temporalState = graphStoreApi.temporal.getState()
    temporalState.pause()
    try {
      const result = computeIncrementalNodes(store.nodes, plan.positions, (node, position) => {
        if (node.position.x === position.x && node.position.y === position.y) {
          return { changed: false, node }
        }
        return { changed: true, node: { ...node, position } }
      }, graphNodeIndexCache)
      // 保留 selected：执行完用户还能对着同一批节点再下一次指令。
      if (result) store.setNodesPreservingSelection(result.nextNodes, result.changedIds)
    } finally {
      temporalState.resume()
    }
    commitGraphHistorySnapshot(graphStoreApi, baseline)
    perfSpan.end({
      affected: plan.affectedIds.length,
      steps: plan.steps,
      outsideOverlap: plan.outsideOverlapCount,
    })

    if (roomPath) await saveLater(roomPath)
    return plan
  }

  return {
    previewCellRegionShift,
    selectNodesInsideCellRegion,
    shiftNodesInCellRegion,
  }
}
