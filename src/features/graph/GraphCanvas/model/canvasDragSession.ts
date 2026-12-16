/**
 * 「节点 / 组拖拽会话」的唯一真源（模块级快照 + useSyncExternalStore）。
 *
 * 【为什么需要】两件事都必须在「正在拖」期间整体生效，缺一个都会让手感变形：
 *  1. 贴边自动滚（useCanvasDragAutoPan）：拖到窗口边缘时镜头要跟着走，
 *     往回拖时左上还有可滚距离也要往回滚；
 *  2. 内容包围盒单调（GraphCanvas 的 unionScrollContentBounds）：
 *     拖动过程中画布**不得缩小**，松手之后才按「右下还有没有节点」自动收紧。
 *
 * 【为什么是模块级而不是 React state】
 *  - 发起方分散：xyflow 的 onNodeDragStart/Stop、组手势的 move / resize 会话、
 *    以及若干「没回调就断电」的安全网（blur / Escape / 窗口外松手）都要读写它；
 *  - 消费方只有一个布尔量，用 useSyncExternalStore 订阅即可，零重渲染放大。
 *
 * 【为什么用计数器】节点拖拽与组 resize 在极端时序下可能短暂重叠，
 * 用布尔量会被后结束的一方误关；计数器 + reset 兜底（见 resetCanvasDragSession）
 * 才是安全的：任何「收不到结束回调」的路径都靠 reset 归零，不会泄漏成常驻拖拽。
 */
import { useSyncExternalStore } from 'react'

export interface CanvasDragSessionSnapshot {
  /** 是否处于拖拽会话中（depth > 0）。 */
  active: boolean
  /** 已 begin 但尚未 end 的会话数。 */
  depth: number
}

let depth = 0
let snapshot: CanvasDragSessionSnapshot = { active: false, depth: 0 }
const listeners = new Set<() => void>()

function emit(): void {
  const next: CanvasDragSessionSnapshot = { active: depth > 0, depth }
  if (next.active === snapshot.active && next.depth === snapshot.depth) return
  snapshot = next
  listeners.forEach((listener) => listener())
}

/** 拖拽会话开始（xyflow 节点拖拽 / 组 move 越过阈值 / 组 resize 起手）。 */
export function beginCanvasDragSession(): void {
  depth += 1
  emit()
}

/** 拖拽会话正常结束。depth 已是 0 时静默忽略（多余的 end 不该把别人的会话关掉）。 */
export function endCanvasDragSession(): void {
  if (depth === 0) return
  depth -= 1
  emit()
}

/**
 * 安全网：任何「结束回调可能永远不来」的路径都直接归零。
 *  - xyflow 的 abort 路径（拖拽中删节点 / 多指 touch）不会回调 onNodeDragStop；
 *  - 组手势没有 setPointerCapture，指针拖出浏览器窗口再松手收不到 pointerup。
 * 调用点见 useCanvasDragAutoPan：blur / Escape / pointerup / pointercancel /
 * 「pointermove 但 buttons === 0」。
 */
export function resetCanvasDragSession(): void {
  if (depth === 0) return
  depth = 0
  emit()
}

export function getCanvasDragSessionSnapshot(): CanvasDragSessionSnapshot {
  return snapshot
}

export function subscribeCanvasDragSession(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 组件侧订阅：只在 active 翻转时重渲染（depth 变化也会触发，但极罕见）。 */
export function useCanvasDragSessionActive(): boolean {
  return useSyncExternalStore(
    subscribeCanvasDragSession,
    getCanvasDragSessionSnapshot,
    getCanvasDragSessionSnapshot,
  ).active
}
