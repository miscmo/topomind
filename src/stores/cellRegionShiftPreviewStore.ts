/**
 * 「按格子矩形整体平移」预览草稿的外部 store（不进 zustand、不落盘）。
 *
 * 为什么需要它：区域 / 方向 / 步数由左栏面板持有，而目标位置的虚影必须画在**画布世界坐标**里，
 * 两者隔着组件树。与 canvasReadOnlyStore 同构：用模块级快照 + useSyncExternalStore，
 * 面板写、画布预览层读，tabId 隔离多标签页。
 *
 * 【铁律】先写快照再通知：监听器在通知时立刻读 getSnapshot，顺序反了会读到旧值，
 * React 直接丢弃这次重渲染。
 */
import { useSyncExternalStore } from 'react'
import type { CellRegion, CellRegionShiftDirection } from '../domain/graph/cellRegionShift'

export interface CellRegionShiftDraft {
  tabId: string
  region: CellRegion
  direction: CellRegionShiftDirection
  steps: number
}

let snapshot: CellRegionShiftDraft | null = null
const listeners = new Set<() => void>()

function sameDraft(a: CellRegionShiftDraft | null, b: CellRegionShiftDraft | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.tabId === b.tabId
    && a.direction === b.direction
    && a.steps === b.steps
    && a.region.startCol === b.region.startCol
    && a.region.startRow === b.region.startRow
    && a.region.endCol === b.region.endCol
    && a.region.endRow === b.region.endRow
}

/** 面板在草稿变化时发布；传 null 表示收起预览。值没变就不通知，避免无谓重渲染。 */
export function publishCellRegionShiftDraft(next: CellRegionShiftDraft | null): void {
  if (sameDraft(snapshot, next)) return
  snapshot = next
  for (const listener of listeners) listener()
}

export function getCellRegionShiftDraft(): CellRegionShiftDraft | null {
  return snapshot
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** 订阅当前草稿；null = 没有预览。 */
export function useCellRegionShiftDraft(): CellRegionShiftDraft | null {
  return useSyncExternalStore(subscribe, getCellRegionShiftDraft, getCellRegionShiftDraft)
}
