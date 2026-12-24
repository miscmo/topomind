/**
 * 画布「阅读模式」（按住 Space 临时进入）的共享运行时。
 *
 * 【为什么是模块级单例】
 *  - 按键层（useCanvasReadingMode）写状态、写宿主语义属性；
 *  - 指针手势（useFixedCanvasPanGesture）、滚轮缩放（CanvasScrollFrame）、
 *    组 header hover（useGroupHeaderState）都在高频事件里读它，不能依赖 React 重渲染
 *    把 prop 逐层传下去，也不该每个事件都 querySelector 一遍 DOM。
 * 同一时刻只有活跃标签页的画布能进入阅读模式（键盘层按 activeTabId 闸门），
 * 所以一个布尔量足够，不存在多画布同时为真的合法状态。
 *
 * 【语义属性】`data-tm-canvas-reading="true"` 写在滚动宿主上，供 CSS 统一控制
 * 光标与内容层 pointer-events（节点 / 连线 / 组覆盖层在阅读模式下一律不命中），
 * 同时作为 GUI 回归的稳定读数源。
 */
export const READING_MODE_KEY_CODE = 'Space'
export const READING_MODE_ATTR = 'data-tm-canvas-reading'

let active = false
const listeners = new Set<(active: boolean) => void>()

/** 订阅阅读模式开关：供组 header 等在模式切换时立即清理 hover 状态。 */
export function addCanvasReadingModeListener(listener: (active: boolean) => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** 当前是否有画布正处于阅读模式（模块级只读快照）。 */
export function isCanvasReadingModeActive(): boolean {
  return active
}

/** 由按键层在状态翻转时调用。幂等：同值重复写不产生任何副作用。 */
export function setCanvasReadingModeActive(next: boolean): void {
  if (active === next) return
  active = next
  for (const listener of listeners) listener(next)
}

/** 仅供门禁 / 单测复位。 */
export function resetCanvasReadingModeForTest(): void {
  active = false
  listeners.clear()
}
