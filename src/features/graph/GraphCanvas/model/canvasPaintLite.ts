/**
 * 画布手势期绘制降级（Paint Lite，2026-12-22）。
 *
 * 【为什么需要】12-19 的实测结论：边层批量化后，平移剩余成本的主因是**节点层的
 * 绘制与合成**（描边层 box-shadow、handle 阴影 / 加号、标题装饰、边箭头 marker），
 * 不是 JS。Retina（DPR=2）光栅面积 ×4、ProMotion 120Hz 帧预算减半，同样的绘制量
 * 在 macOS 触控板连续惯性滚动下会被放大成持续掉帧。
 *
 * 这里只做一件事：手势进行中给滚动宿主挂 `data-tm-canvas-paint-lite="true"`，
 * 由 base.css 用属性选择器临时隐藏高成本装饰层（只留壳 + 标题）；手势停止
 * ~150ms 后摘掉属性恢复。**不改任何内联样式、不改 DOM 结构、不进 React state**：
 * 静止态与改造前逐项一致，只降低绘制 / 合成成本。
 *
 * 两条触发源：
 *  - 拖拽平移（空白 / 中键 / 阅读模式）：手势开始时持有（hold），松手释放后延时恢复；
 *  - 原生滚动 / 滚轮 / 滚动条拖动：每次 scroll 同步刷新属性与恢复计时（touch）。
 *
 * 边箭头 marker 不能只靠 CSS 隐藏（`<marker>` 在 defs 里，被 `url(#id)` 引用），
 * 所以另给 EdgeArrowMarkerDefs 一个极低频的布尔订阅（每次手势只翻转一次）。
 */
import { useSyncExternalStore } from 'react'

export const CANVAS_PAINT_LITE_ATTR = 'data-tm-canvas-paint-lite'
export const CANVAS_PAINT_LITE_RESTORE_MS = 150

let lite = false
const listeners = new Set<() => void>()

function setLite(next: boolean): void {
  if (lite === next) return
  lite = next
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function getSnapshot(): boolean {
  return lite
}

const holds = new WeakMap<HTMLElement, number>()
const timers = new WeakMap<HTMLElement, number>()

function clearTimer(host: HTMLElement): void {
  const timer = timers.get(host)
  if (timer === undefined) return
  window.clearTimeout(timer)
  timers.delete(host)
}

function applyAttr(host: HTMLElement): void {
  if (host.getAttribute(CANVAS_PAINT_LITE_ATTR) === 'true') return
  host.setAttribute(CANVAS_PAINT_LITE_ATTR, 'true')
  setLite(true)
}

function scheduleRelease(host: HTMLElement, delayMs: number): void {
  clearTimer(host)
  const timer = window.setTimeout(() => {
    timers.delete(host)
    if ((holds.get(host) ?? 0) > 0) return
    if (host.getAttribute(CANVAS_PAINT_LITE_ATTR) !== null) {
      host.removeAttribute(CANVAS_PAINT_LITE_ATTR)
    }
    setLite(false)
  }, delayMs)
  timers.set(host, timer)
}

/** 拖拽手势开始 / 进行中持有：计时器不推进，手势结束前恒保持降级。 */
export function beginCanvasPaintLiteHold(host: HTMLElement): void {
  clearTimer(host)
  holds.set(host, (holds.get(host) ?? 0) + 1)
  applyAttr(host)
}

/** 拖拽手势结束：引用计数归零后延时恢复（默认 150ms，松手抖动不会反复摘挂）。 */
export function endCanvasPaintLiteHold(host: HTMLElement, delayMs = CANVAS_PAINT_LITE_RESTORE_MS): void {
  const next = Math.max(0, (holds.get(host) ?? 0) - 1)
  if (next > 0) {
    holds.set(host, next)
    return
  }
  holds.delete(host)
  scheduleRelease(host, delayMs)
}

/**
 * 滚动驱动（滚轮 / 触控板 / 滚动条拖动）：置位并刷新恢复计时。
 * 若当前有拖拽 hold，不缩短其保持期，只刷新属性。
 */
export function touchCanvasPaintLite(host: HTMLElement, delayMs = CANVAS_PAINT_LITE_RESTORE_MS): void {
  applyAttr(host)
  if ((holds.get(host) ?? 0) === 0) scheduleRelease(host, delayMs)
}

/** 外壳卸载：立即摘属性与计时器，避免污染下一个房间。 */
export function resetCanvasPaintLite(host: HTMLElement): void {
  clearTimer(host)
  holds.delete(host)
  if (host.getAttribute(CANVAS_PAINT_LITE_ATTR) !== null) {
    host.removeAttribute(CANVAS_PAINT_LITE_ATTR)
  }
  setLite(false)
}

/** 边箭头 marker defs 的低频订阅：手势期暂时不渲染 marker（引用失效 ⇒ 不画箭头）。 */
export function useCanvasPaintLite(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}
