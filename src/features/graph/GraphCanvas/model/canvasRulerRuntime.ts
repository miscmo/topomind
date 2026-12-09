/**
 * 行列标头的高频数据通道（2026-12-09）。
 *
 * 标头刻度由 scrollLeft/Top + zoom + 视口尺寸决定：滚动和缩放都是每帧变化的量，
 * 若直接把这些放进 CanvasScrollFrame 的 React state，会让整个滚动外壳（含
 * children 里的 ReactFlow）每帧参与 reconciliation。这里沿用项目既有约定
 * （见 canvasZoomRuntime 的 useCanvasZoom）：外部 store + useSyncExternalStore，
 * 只有标头这个叶子组件重渲染，画布主体零重渲染。
 *
 * publish 用 rAF 合并：一帧内多次 transform / scroll 通知只产生一次渲染；
 * 数值变化小于 0.25px 的抖动直接丢弃，避免亚像素噪声反复重建标签 DOM。
 */
import { useSyncExternalStore } from 'react'

export interface CanvasRulerSnapshot {
  scrollLeft: number
  scrollTop: number
  zoom: number
  /** 内容区宽（= scrollHost.clientWidth − 行号条宽） */
  viewportWidth: number
  /** 内容区高（= scrollHost.clientHeight − 列标条高） */
  viewportHeight: number
}

const EMPTY: CanvasRulerSnapshot = Object.freeze({
  scrollLeft: 0,
  scrollTop: 0,
  zoom: 1,
  viewportWidth: 0,
  viewportHeight: 0,
})

const KEYS: ReadonlyArray<keyof CanvasRulerSnapshot> = [
  'scrollLeft', 'scrollTop', 'zoom', 'viewportWidth', 'viewportHeight',
]

let snapshot: CanvasRulerSnapshot = EMPTY
const listeners = new Set<() => void>()
let pending: Partial<CanvasRulerSnapshot> | null = null
let raf = 0

function flush(): void {
  raf = 0
  const patch = pending
  pending = null
  if (!patch) return
  const next: CanvasRulerSnapshot = { ...snapshot }
  let changed = false
  for (const key of KEYS) {
    const value = patch[key]
    if (typeof value !== 'number' || !Number.isFinite(value)) continue
    if (Math.abs(value - next[key]) < 0.25) continue
    next[key] = value
    changed = true
  }
  if (!changed) return
  snapshot = next
  for (const listener of listeners) listener()
}

/** 由 CanvasScrollFrame 的双向同步 / resize 调用；可以每帧调，内部自行合并。 */
export function publishCanvasRuler(patch: Partial<CanvasRulerSnapshot>): void {
  pending = { ...(pending ?? {}), ...patch }
  if (raf) return
  raf = requestAnimationFrame(flush)
}

/** 切模式 / 切房间卸载时清空，避免新标头短暂显示上一个房间的刻度。 */
export function resetCanvasRuler(): void {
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

function getSnapshot(): CanvasRulerSnapshot {
  return snapshot
}

export function useCanvasRuler(): CanvasRulerSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}
