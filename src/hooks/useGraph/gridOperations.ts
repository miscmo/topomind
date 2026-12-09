/**
 * 房间级格子尺寸调整。
 *
 * 格子是画布的坐标尺：改格子尺寸 = 换坐标单位，不是把节点按像素缩放。
 * 这里按「格数不变」重算当前房间全部节点的 (col,row) 与 (cols,rows)，
 * 再即时落盘；其它房间各有自己的 grid，绝不整体迁移。
 */
import { getRoomGrid, useGraphUiStore } from '../../stores/graphUiStore'
import { normalizeCanvasGridSize, rescaleNodesToGrid, type CanvasGridSize } from '../../domain/graph/canvasGrid'
import { applyCanvasMigrationOffset, computeCanvasMigrationOffset } from '../../domain/graph/canvasPan'
import type { GraphSession } from '../../stores/tabs/tabStore'
import type { GraphStoreApi } from '../../stores/graphStore'

interface GridOperationsDeps {
  getActiveGraphSession: () => GraphSession
  saveNow: (dirPath: string) => Promise<void>
  storeApi: GraphStoreApi
}

export function buildGridOperations({ getActiveGraphSession, saveNow, storeApi }: GridOperationsDeps) {
  const updateRoomGridSize = async (patch: Partial<CanvasGridSize>): Promise<void> => {
    const session = getActiveGraphSession()
    // 运行时镜像的 key 统一是 roomPath（loadRoom 的 dirPath）；退回 kbPath 会
    // 把设置写进一个谁都不会读的桶里，看起来「应用成功」但画布毫无变化。
    const roomPath = session.roomPath || ''
    if (!roomPath) return
    const from = getRoomGrid(roomPath)
    const to = normalizeCanvasGridSize({ ...from, ...patch })
    if (to.width === from.width && to.height === from.height) return

    const store = storeApi.getState()
    // 内存节点一定有 position：用格数换算而不是像素比例缩放，位置与尺寸一起走。
    const rescaled = rescaleNodesToGrid(store.nodes, from, to)
    // 换算中间态可能出现负坐标：按整组一个偏移推回第一象限，队形不变。
    const originOffset = computeCanvasMigrationOffset(rescaled.map((node) => node.position))
    const nextNodes = (originOffset.dx !== 0 || originOffset.dy !== 0)
      ? rescaled.map((node) => ({
          ...node,
          position: applyCanvasMigrationOffset(node.position, originOffset),
        }))
      : rescaled
    store.setNodes(nextNodes)
    useGraphUiStore.getState().setRoomGrid(roomPath, to)
    // 设置必须刷新后仍在：走正规保存快照，meta.grid 与重算后的节点一起落盘。
    await saveNow(roomPath)
  }

  return { updateRoomGridSize }
}
