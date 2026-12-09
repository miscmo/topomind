/**
 * 画布视口（缩放比例 + 平移）写回落盘状态的唯一规则源（纯函数，零 import）。
 *
 * 【2026-12-09 比例按房间持久化】旧链路只有 `panMode === 'free'` 才在 onMoveEnd
 * 把 viewport 写回 graphStore，且**从不触发落盘**：
 *  - 「固定左上角」模式的比例变化完全不写回内存视口，切标签页后 GraphCanvas
 *    重新挂载、defaultViewport 读回磁盘旧 zoom ⇒ 比例复位；
 *  - 自由画布虽然写回内存，但 _graph.json 只由节点 / 边编辑顺带保存，
 *    只调比例时磁盘 zoom 恒为旧值 ⇒ 关闭重开复位。
 * 现在两种模式都在 onMoveEnd / 画布卸载时走这里，拿到结果后写回 graphStore
 * 并 schedule 一次 debounced 保存；每个房间的 _graph.json 各存各的 zoom/pan。
 *
 * 【fixed 的 x/y 契约不可回退】固定模式的 viewport.x/y 由原生 scrollLeft/Top
 * 投影而来，写回会覆盖「自由画布那份落盘视口」，切回自由模式画面就跳到别处。
 * 因此固定模式**只同步 zoom 分量**，x/y 恒原样保留；同理，纯滚动（zoom 不变）
 * 一律返回 null，避免滚动条每动一下就全量序列化一次 _graph.json。
 */
export type CanvasPersistPanMode = 'free' | 'fixed'

export interface CanvasViewportSnapshot {
  x: number
  y: number
  zoom: number
}

export interface ViewportPersistThresholds {
  /** 平移变化阈值（屏幕像素）；与旧 onMoveEnd 判定一致。 */
  position: number
  /** 缩放变化阈值（raw zoom）；按钮 / 滚轮缓动的浮点尾数不算变化。 */
  zoom: number
}

export const DEFAULT_VIEWPORT_PERSIST_THRESHOLDS: ViewportPersistThresholds = {
  position: 0.5,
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
  panMode: CanvasPersistPanMode,
  stored: CanvasViewportSnapshot,
  current: CanvasViewportSnapshot,
  thresholds: ViewportPersistThresholds = DEFAULT_VIEWPORT_PERSIST_THRESHOLDS,
): CanvasViewportSnapshot | null {
  if (!isFiniteViewport(stored) || !isFiniteViewport(current)) return null
  const zoomChanged = Math.abs(current.zoom - stored.zoom) > thresholds.zoom
  // 固定模式：滚动只改 x/y，绝不落盘；缩放只同步 zoom，x/y 保留自由画布的值。
  if (panMode === 'fixed') {
    return zoomChanged ? { ...stored, zoom: current.zoom } : null
  }
  const moved = Math.abs(current.x - stored.x) > thresholds.position
    || Math.abs(current.y - stored.y) > thresholds.position
  if (!moved && !zoomChanged) return null
  return { x: current.x, y: current.y, zoom: current.zoom }
}
