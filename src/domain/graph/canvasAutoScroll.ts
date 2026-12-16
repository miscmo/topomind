/**
 * 「选区拖出画布时镜头跟随」的速度规则源（纯函数，无 DOM / store / IPC）。
 *
 * 【为什么需要】格区域多选（Shift / Ctrl + 左键拖拽）时，指针一旦离开画布可视区，
 * 选区就停在边缘那一格 —— 视野外的节点永远选不到。这里只回答一个问题：
 * 「指针在画布外某个方向越界多少 ⇒ 每帧往那个方向滚多少像素」。
 *
 * 【硬契约】
 *  - 只在**越界**时滚动：指针在画布内一律返回 0，不改变既有选区手感。
 *    （`edgeZone` 是唯一例外：把「越界」的口径提前到「进入边缘感应带」，
 *    只有拖节点 / 拖组会传，选区手势恒为 0 —— 见 AutoScrollOptions.edgeZone。）
 *  - 速度随越界距离线性增长，并钳在 [MIN, MAX]：贴边慢、甩出去快，绝不失控。
 *  - 上界由浏览器自身 [0, scrollWidth − clientWidth] 与 CanvasScrollFrame 的
 *    clampScrollOffset 钳死，这里不另算一份，越界量也不累积。
 *  - 脏值（NaN / 非有限数 / 空矩形）一律返回 0，绝不因为脏读数把镜头推走。
 *
 * 本文件不 import 任何 React / xyflow / store，可被回归脚本用 esbuild 打包真跑。
 */

export interface AutoScrollPointer {
  x: number
  y: number
}

export interface AutoScrollRect {
  left: number
  top: number
  right: number
  bottom: number
}

export interface AutoScrollDelta {
  /** 本帧要加到 scrollLeft 上的像素（正 = 往右滚，负 = 往左滚）。 */
  dx: number
  /** 本帧要加到 scrollTop 上的像素（正 = 往下滚，负 = 往上滚）。 */
  dy: number
}

export interface AutoScrollOptions {
  minPx?: number
  maxPx?: number
  /** 越界距离 → 速度的线性系数。 */
  factor?: number
  /** 参与速度计算的越界距离上界：甩得再远也不会超过 maxPx。 */
  maxOverflowPx?: number
  /**
   * 贴边感应带（像素，缺省 0 = 只有真正越界才滚）。
   * 拖节点 / 拖组用 >0 的值：指针进入边缘这条带就开始滚（越靠边越快），
   * 选区手势保持 0 —— 画布内一律不滚，既有框选手感不变。
   */
  edgeZone?: number
}

/** 贴边感应带：拖节点 / 拖组时指针进入边缘 40px 就开始滚（选区手势不用）。 */
export const CANVAS_DRAG_AUTOPAN_EDGE_ZONE_PX = 40

/** 贴边时的起步速度（px / 帧）：太小会像卡住，太大会在边缘来回抖。 */
export const CANVAS_AUTOSCROLL_MIN_PX = 6
/** 每帧速度上界：60fps 下约 1920px/s，再快选区会跟不上。 */
export const CANVAS_AUTOSCROLL_MAX_PX = 32
/** 越界距离 → 速度的线性系数。 */
export const CANVAS_AUTOSCROLL_OVERFLOW_FACTOR = 0.3
/** 参与速度计算的越界距离上界。 */
export const CANVAS_AUTOSCROLL_MAX_OVERFLOW_PX = 400

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function clampSpeed(overflow: number, options: AutoScrollOptions): number {
  const min = Math.max(0, finiteOr(options.minPx, CANVAS_AUTOSCROLL_MIN_PX))
  const max = Math.max(min, finiteOr(options.maxPx, CANVAS_AUTOSCROLL_MAX_PX))
  const factor = Math.max(0, finiteOr(options.factor, CANVAS_AUTOSCROLL_OVERFLOW_FACTOR))
  const maxOverflow = Math.max(1, finiteOr(options.maxOverflowPx, CANVAS_AUTOSCROLL_MAX_OVERFLOW_PX))
  const distance = Math.min(Math.max(0, overflow), maxOverflow)
  return Math.min(max, Math.max(min, distance * factor))
}

/**
 * 单轴规则：指针在 [start, end] 之外才滚，越界多远就滚多快（钳在 [MIN, MAX]）。
 * 指针落在区间内返回 0。
 */
function planAxis(
  pointer: number,
  start: number,
  end: number,
  options: AutoScrollOptions,
): number {
  if (!Number.isFinite(pointer) || !Number.isFinite(start) || !Number.isFinite(end)) return 0
  if (end < start) return 0
  if (pointer < start) return -clampSpeed(start - pointer, options)
  if (pointer > end) return clampSpeed(pointer - end, options)
  return 0
}

/**
 * 指针相对画布可视矩形的位置 → 本帧滚动增量。
 * 矩形退化为 0 宽 / 0 高（画布尚未布局 / 已隐藏）时返回 0，避免把镜头推走。
 *
 * 【edgeZone】缺省 0 = 只有真正越界才滚（选区手势的口径，画布内一律不动）。
 * 传 >0 时把有效矩形**向内收缩** zone：指针一进入边缘这条带就开始滚，
 * 越靠边越快 —— 拖节点 / 拖组要的是「贴边就滚」，不是「拖出窗口才滚」。
 * 收缩量按轴钳制，保证内矩形至少还剩 2px：zone 再大（小窗口 / 误传）也不会
 * 退化成「指针在哪都算越界」的恒滚。
 */
export function planCanvasAutoScroll(
  pointer: AutoScrollPointer | null | undefined,
  rect: AutoScrollRect | null | undefined,
  options: AutoScrollOptions = {},
): AutoScrollDelta {
  if (!pointer || !rect) return { dx: 0, dy: 0 }
  const left = finiteOr(rect.left, Number.NaN)
  const top = finiteOr(rect.top, Number.NaN)
  const right = finiteOr(rect.right, Number.NaN)
  const bottom = finiteOr(rect.bottom, Number.NaN)
  if (!Number.isFinite(left) || !Number.isFinite(top) || !Number.isFinite(right) || !Number.isFinite(bottom)) {
    return { dx: 0, dy: 0 }
  }
  const width = right - left
  const height = bottom - top
  if (width <= 0 || height <= 0) return { dx: 0, dy: 0 }
  const zone = Math.max(0, finiteOr(options.edgeZone, 0))
  const zoneX = Math.max(0, Math.min(zone, (width - 2) / 2))
  const zoneY = Math.max(0, Math.min(zone, (height - 2) / 2))
  return {
    dx: planAxis(finiteOr(pointer.x, Number.NaN), left + zoneX, right - zoneX, options),
    dy: planAxis(finiteOr(pointer.y, Number.NaN), top + zoneY, bottom - zoneY, options),
  }
}

/** 是否需要滚动（调用方用它决定要不要重算选区焦点）。 */
export function isAutoScrolling(delta: AutoScrollDelta | null | undefined): boolean {
  return !!delta && (delta.dx !== 0 || delta.dy !== 0)
}
