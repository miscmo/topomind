/**
 * 「表格式格区域多选」会话的外部 store（不进 zustand、不落盘）。
 *
 * 与 cellRegionShiftPreviewStore / canvasReadOnlyStore 同构：模块级快照 +
 * useSyncExternalStore，按 tabId 隔离多标签页。选中集合的真源仍是
 * graphStore.selectedNodeIds，这里只持有「范围」这一份派生源。
 *
 * 【铁律】先写快照再通知；值没变（签名相同）就不通知，拖框每帧只让
 * 真正跨格的那几次触发重渲染。
 */
import { useSyncExternalStore } from 'react'
import {
  cellRangeSelectionSignature,
  emptyCellRangeSelection,
  planCellRangeSelection,
  type CellRangeSelectionAction,
  type CellRangeSelectionState,
} from '../domain/graph/cellRangeSelection'

let snapshot: CellRangeSelectionState | null = null
const listeners = new Set<() => void>()

function sameState(a: CellRangeSelectionState | null, b: CellRangeSelectionState | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.tabId === b.tabId
    && a.dragging === b.dragging
    && a.activeIndex === b.activeIndex
    && cellRangeSelectionSignature(a) === cellRangeSelectionSignature(b)
}

function publish(next: CellRangeSelectionState | null): void {
  if (sameState(snapshot, next)) return
  snapshot = next
  for (const listener of listeners) listener()
}

export function getCellRangeSelection(): CellRangeSelectionState | null {
  return snapshot
}

export function getCellRangeSelectionForTab(tabId: string): CellRangeSelectionState | null {
  return snapshot?.tabId === tabId ? snapshot : null
}

/** 唯一动作入口：所有手势 / 键盘 / 清理都走它，禁止直接改快照。 */
export function applyCellRangeSelectionAction(
  tabId: string,
  action: CellRangeSelectionAction,
): CellRangeSelectionState | null {
  const base = getCellRangeSelectionForTab(tabId) ?? emptyCellRangeSelection(tabId)
  const next = planCellRangeSelection(base, action)
  publish(action.kind === 'dismiss' ? null : next)
  return snapshot
}

/**
 * 程序化选中（点节点 / 点空白 / 选中子树 / 搜索定位 / AI 选中）统一清掉范围：
 * 这些入口自己写 selectedNodeIds，不该留一层旧选区矩形盖在画布上。
 * 两条入口、一条出口：不新增第二种多选语义。
 */
export function dismissCellRangeSelection(tabId: string): void {
  if (getCellRangeSelectionForTab(tabId)) publish(null)
}

/** 统一 guard：范围手势期间，React Flow 自身的 click / 拖拽回调一律让位。 */
export function isCellRangeSelectionActive(tabId?: string): boolean {
  if (!snapshot) return false
  return tabId === undefined || snapshot.tabId === tabId
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** 订阅当前标签页的范围会话；null = 没有范围选区。 */
export function useCellRangeSelection(tabId: string): CellRangeSelectionState | null {
  return useSyncExternalStore(
    subscribe,
    () => getCellRangeSelectionForTab(tabId),
    () => null,
  )
}

/** 标头等全局浮层用：直接读当前活跃会话（同一时刻只有一个画布可见）。 */
export function useActiveCellRangeSelection(): CellRangeSelectionState | null {
  return useSyncExternalStore(subscribe, getCellRangeSelection, () => null)
}
