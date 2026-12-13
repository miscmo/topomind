/**
 * 画布视口（缩放比例 + 平移）写回落盘状态的唯一规则源（纯函数，零 import）。
 *
 * 【2026-12-09 比例按房间持久化】在 onMoveEnd / 画布卸载时走这里，拿到结果后
 * 写回 graphStore 并 schedule 一次 debounced 保存；每个房间的 _graph.json
 * 各存各的 zoom/pan。
 *
 * 【2026-12-12 自由画布下线】画布恒为「固定左上角」：viewport.x/y 由原生
 * scrollLeft/Top 投影而来，绝不能写回落盘视口（会把镜头钉死在某个滚动位置）。
 * 因此这里**只同步 zoom 分量**，x/y 恒原样保留；纯滚动（zoom 不变）一律返回
 * null，避免滚动条每动一下就全量序列化一次 _graph.json。
 */
export interface CanvasViewportSnapshot {
  x: number
  y: number
  zoom: number
}

export interface ViewportPersistThresholds {
  /** 缩放变化阈值（raw zoom）；按钮 / 滚轮缓动的浮点尾数不算变化。 */
  zoom: number
}

export const DEFAULT_VIEWPORT_PERSIST_THRESHOLDS: ViewportPersistThresholds = {
  zoom: 0.001,
}

function isFiniteViewport(viewport: CanvasViewportSnapshot): boolean {
  return Number.isFinite(viewport.x) && Number.isFinite(viewport.y) && Number.isFinite(viewport.zoom)
}

/**
 * 返回「应该写回 graphStore.viewport 并落盘」的视口；null = 没有需要保存的变化。
 * 调用方拿到非 null 结果后必须同时：setViewport(result) + scheduleCurrentRoomSave()。
 */
export function planPersistedViewport(
  stored: CanvasViewportSnapshot,
  current: CanvasViewportSnapshot,
  thresholds: ViewportPersistThresholds = DEFAULT_VIEWPORT_PERSIST_THRESHOLDS,
): CanvasViewportSnapshot | null {
  if (!isFiniteViewport(stored) || !isFiniteViewport(current)) return null
  const zoomChanged = Math.abs(current.zoom - stored.zoom) > thresholds.zoom
  // 固定左上角：滚动只改 x/y，绝不落盘；缩放只同步 zoom，x/y 原样保留。
  return zoomChanged ? { ...stored, zoom: current.zoom } : null
}
