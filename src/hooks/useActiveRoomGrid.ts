/**
 * 当前活动房间的格子尺寸（React 侧唯一读取入口）。
 *
 * 真源在各房间 _graph.json 顶层 grid 字段，加载房间时写进 graphUiStore.roomGrids；
 * 没打开过的房间退回 30×24。分两个订阅而不是在 selector 里跨 store 取会话，
 * 是为了让「切房间」和「改格子尺寸」两种变化都能触发重渲染。
 */
import { useTabStore } from '../stores/tabs/tabStore'
import { useGraphUiStore } from '../stores/graphUiStore'
import { DEFAULT_CANVAS_GRID_SIZE, type CanvasGridSize } from '../domain/graph/canvasGrid'

export function useActiveRoomGrid(): CanvasGridSize {
  const roomPath = useTabStore((s) => s.getGraphSession(s.activeTabId ?? '')?.roomPath ?? '')
  const grid = useGraphUiStore((s) => s.roomGrids[roomPath])
  return grid ?? DEFAULT_CANVAS_GRID_SIZE
}
