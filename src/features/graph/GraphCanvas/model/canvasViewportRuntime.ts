/**
 * 画布「视觉视口」运行时通道（按 tabId 隔离，多标签页常驻互不串味）。
 *
 * 平移时真正决定屏幕位置的是当前镜头（固定模式下由滚动偏移派生）；React Flow
 * store.transform 只是它的低频镜像（交互前 / 手势结束 / 跨窗口时同步）。可见性
 * 窗口、网格背景等高频消费者统一订阅这里，不再依赖 store.transform 的提交频率。
 */
export interface VisualViewport {
  x: number
  y: number
  zoom: number
  width: number
  height: number
}

const INITIAL_VISUAL_VIEWPORT: VisualViewport = {
  x: 0,
  y: 0,
  zoom: 1,
  width: 0,
  height: 0,
}

const views = new Map<string, VisualViewport>()
const listeners = new Map<string, Set<() => void>>()

function sameViewport(a: VisualViewport, b: VisualViewport): boolean {
  return Math.abs(a.x - b.x) < 1e-6
    && Math.abs(a.y - b.y) < 1e-6
    && Math.abs(a.zoom - b.zoom) < 1e-7
    && Math.abs(a.width - b.width) < 1e-3
    && Math.abs(a.height - b.height) < 1e-3
}

/** CanvasScrollFrame 每次视觉镜头变化时发布；值未变化自动去重。 */
export function publishVisualViewport(scope: string, next: VisualViewport): void {
  if (!scope) return
  if (!Number.isFinite(next.x) || !Number.isFinite(next.y) || !Number.isFinite(next.zoom) || next.zoom <= 0) return
  const current = views.get(scope) ?? INITIAL_VISUAL_VIEWPORT
  if (sameViewport(current, next)) return
  views.set(scope, {
    x: next.x,
    y: next.y,
    zoom: next.zoom,
    width: Math.max(0, next.width),
    height: Math.max(0, next.height),
  })
  const group = listeners.get(scope)
  if (group) for (const listener of group) listener()
}

export function getVisualViewport(scope: string): VisualViewport {
  return views.get(scope) ?? INITIAL_VISUAL_VIEWPORT
}

/** 标签页 / 画布卸载时清掉该 scope 的快照，避免 views 表随开关标签页长期增长。 */
export function resetVisualViewport(scope: string): void {
  views.delete(scope)
}

export function subscribeVisualViewport(scope: string, listener: () => void): () => void {
  let group = listeners.get(scope)
  if (!group) {
    group = new Set()
    listeners.set(scope, group)
  }
  group.add(listener)
  return () => {
    group?.delete(listener)
    if (group && group.size === 0) listeners.delete(scope)
  }
}
