/**
 * 覆盖式滚动条的高频数据通道（2026-12-10）。
 *
 * 滑块几何由 scrollLeft/Top + 滚动上界 + 轨道 / 内容区长度决定：滚动和缩放都是
 * 每帧变化的量，若直接放进 CanvasScrollFrame 的 React state，会让整个滚动外壳
 * （含 children 里的 ReactFlow）每帧参与 reconciliation。这里沿用项目既有约定
 * （见 canvasRulerRuntime / canvasZoomRuntime）：外部 store + useSyncExternalStore，
 * 只有滚动条这个叶子组件重渲染，画布主体零重渲染。
 *
 * publish 用 rAF 合并：一帧内多次 scroll / transform / resize 通知只产生一次渲染。
 * 阈值判据在领域层（canvasScrollbarValueChanged），这里不自带任何阈值数字。
 */
import { useSyncExternalStore } from 'react'
import {
  CANVAS_SCROLLBAR_SNAPSHOT_KEYS,
  canvasScrollbarValueChanged,
  type CanvasScrollbarSnapshotKey,
} from '../../../../domain/graph/canvasScrollbar'

export interface CanvasScrollbarSnapshot {
  scrollLeft: number
  scrollTop: number
  /** 本帧的滚动上界（= spacer 尺寸 − 宿主尺寸），决定滑块长度与是否显示。 */
  maxScrollLeft: number
  maxScrollTop: number
  /** 轨道可用长度（已扣标头让位量与两端间距）。 */
  trackWidth: number
  trackHeight: number
  /** 内容区可见长度（= 宿主尺寸 − 标头让位量），决定滑块长度比例。 */
  viewportWidth: number
  viewportHeight: number
}

const EMPTY: CanvasScrollbarSnapshot = Object.freeze({
  scrollLeft: 0,
  scrollTop: 0,
  maxScrollLeft: 0,
  maxScrollTop: 0,
  trackWidth: 0,
  trackHeight: 0,
  viewportWidth: 0,
  viewportHeight: 0,
})

const KEYS: ReadonlyArray<CanvasScrollbarSnapshotKey> = CANVAS_SCROLLBAR_SNAPSHOT_KEYS

let snapshot: CanvasScrollbarSnapshot = EMPTY
const listeners = new Set<() => void>()
let pending: Partial<CanvasScrollbarSnapshot> | null = null
let raf = 0

function flush(): void {
  raf = 0
  const patch = pending
  pending = null
  if (!patch) return
  const next: CanvasScrollbarSnapshot = { ...snapshot }
  let changed = false
  for (const key of KEYS) {
    const value = patch[key]
    if (typeof value !== 'number' || !Number.isFinite(value)) continue
    if (!canvasScrollbarValueChanged(key, next[key], value)) continue
    next[key] = value
    changed = true
  }
  if (!changed) return
  snapshot = next
  for (const listener of listeners) listener()
}

/** 由 CanvasScrollFrame 的双向同步 / resize 调用；可以每帧调，内部自行合并。 */
export function publishCanvasScrollbar(patch: Partial<CanvasScrollbarSnapshot>): void {
  pending = { ...(pending ?? {}), ...patch }
  if (raf) return
  raf = requestAnimationFrame(flush)
}

/** 切模式 / 切房间卸载时清空，避免新滚动条短暂显示上一个房间的行程。 */
export function resetCanvasScrollbar(): void {
  if (raf) cancelAnimationFrame(raf)
  raf = 0
  pending = null
  if (snapshot === EMPTY) return
  snapshot = EMPTY
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function getSnapshot(): CanvasScrollbarSnapshot {
  return snapshot
}

export function useCanvasScrollbar(): CanvasScrollbarSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/**
 * 【2026-12-19 滑块几何直写 DOM】滚动条组件不再订阅快照做 React 重渲染：
 * 它通过这两个入口在 rAF 合并后的通知里直接改滑块样式与 data-* 属性。
 */
export function subscribeCanvasScrollbar(listener: () => void): () => void {
  return subscribe(listener)
}

export function getCanvasScrollbarSnapshot(): CanvasScrollbarSnapshot {
  return snapshot
}
