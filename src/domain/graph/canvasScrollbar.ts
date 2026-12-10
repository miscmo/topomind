/**
 * 「固定左上角」模式**覆盖式滚动条**（overlay scrollbar）的唯一规则源。
 *
 * 【2026-12-10 为什么换掉原生滚动条】
 * 原生滚动条挂在 scrollHost 上，轨道覆盖**整块宿主**（含顶部列标条与左侧行号条）：
 *  - 视觉上滚动条从头贯到尾，直接压在行列标号上；
 *  - 更要命的是**轨道与内容区错位一个标头厚度**：用户把滑块顶端对齐「内容区顶端」
 *    （也就是标号条下沿）时，scrollTop 其实还 > 0，内容并没有回到最顶部；反之滑块
 *    真的推到轨道顶端时，滑块已经骑在列标条上了。这就是「滚到最顶部时内容还没到
 *    最顶部」的来源 —— 不是滚动范围算错（滚动上界一直是对的），而是滚动条的
 *    **行程区间没有扣掉标头让位量**。
 *  - 另外 Windows 原生滚动条带上下三角按钮 + 按钮与滑块之间的空隙，一整列都是
 *    滚动条控件；内容不足一屏时也常驻。
 *
 * 现在改成：原生滚动条整体隐藏（滚动能力完全保留：滚轮 / 键盘 / 拖滑块都由宿主
 * 的 scrollLeft/Top 驱动），视觉上只画**一个圆角滑块**，轨道起点 = 内容区起点
 * （已扣标头让位量），内容不溢出时整条不渲染。
 *
 * 硬契约：纯领域层，零 React / DOM / IO / store，无任何 import，
 * 可被回归脚本用 esbuild 打包真跑；组件里禁止另算一遍滑块几何。
 */

/** 命中区厚度（屏幕像素）：比可见滑块宽，方便指针抓取。 */
export const CANVAS_SCROLLBAR_THICKNESS = 12
/** 可见滑块厚度（屏幕像素）：命中区居中，两侧留白。 */
export const CANVAS_SCROLLBAR_THUMB_THICKNESS = 6
/** 轨道两端与标头条 / 宿主边缘的间距（屏幕像素）。 */
export const CANVAS_SCROLLBAR_EDGE_GAP = 3
/** 滑块最小长度：内容再长也要留一个能抓住的滑块。 */
export const CANVAS_SCROLLBAR_MIN_THUMB = 28

export interface CanvasScrollbarAxisInput {
  /** 当前滚动位置（屏幕像素，恒 ≥ 0）。 */
  scroll: number
  /** 本轴的滚动上界（= spacer 尺寸 − 视口尺寸，恒 ≥ 0）。 */
  maxScroll: number
  /** 轨道可用长度（已扣掉标头让位量与两端间距）。 */
  trackLength: number
  /** 内容区在该轴上的可见长度（= 宿主尺寸 − 标头让位量）。 */
  viewportLength: number
}

export interface CanvasScrollbarThumb {
  /** false = 没有可滚距离，整条滚动条不渲染。 */
  visible: boolean
  /** 滑块长度（屏幕像素）。 */
  length: number
  /** 滑块起点相对轨道起点的偏移（屏幕像素）。 */
  offset: number
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min
  return Math.min(Math.max(value, min), max)
}

/**
 * 轨道可用长度：内容区长度扣掉两端间距。
 * 组件与门禁共用这一份，避免「CSS 里的 gap」和「TS 里的轨道长度」各写一个数。
 */
export function canvasScrollbarTrackLength(viewportLength: number): number {
  return Math.max(0, finiteOr(viewportLength, 0) - CANVAS_SCROLLBAR_EDGE_GAP * 2)
}

/**
 * 滑块几何：长度按「视口 / 内容」比例，偏移按「scroll / maxScroll」线性映射。
 *
 * 关键性质：**scroll = 0 ⇒ offset = 0**，而轨道起点已经等于内容区起点，
 * 所以滑块顶端贴住内容区顶端时内容一定在最顶部 —— 这正是原生滚动条做不到的。
 */
export function computeCanvasScrollbarThumb(input: CanvasScrollbarAxisInput): CanvasScrollbarThumb {
  const maxScroll = Math.max(0, finiteOr(input.maxScroll, 0))
  const trackLength = Math.max(0, finiteOr(input.trackLength, 0))
  const viewportLength = Math.max(0, finiteOr(input.viewportLength, 0))
  // 没有可滚距离（或轨道被压成 0）就整条不显示：内容只有一屏时不该有滚动条。
  if (!(maxScroll > 0) || !(trackLength > 0) || !(viewportLength > 0)) {
    return { visible: false, length: 0, offset: 0 }
  }
  const contentLength = maxScroll + viewportLength
  const ratio = clamp(viewportLength / contentLength, 0, 1)
  const minThumb = Math.min(CANVAS_SCROLLBAR_MIN_THUMB, trackLength)
  const length = clamp(trackLength * ratio, minThumb, trackLength)
  const travel = Math.max(0, trackLength - length)
  const progress = clamp(finiteOr(input.scroll, 0) / maxScroll, 0, 1)
  return { visible: true, length, offset: travel * progress }
}

export interface CanvasScrollbarThumbInverseInput {
  /** 滑块起点相对轨道起点的目标偏移（屏幕像素）。 */
  thumbOffset: number
  maxScroll: number
  trackLength: number
  thumbLength: number
}

/** 拖动反解：滑块偏移 → scrollLeft/Top。与 computeCanvasScrollbarThumb 严格互逆。 */
export function scrollForCanvasScrollbarThumb(input: CanvasScrollbarThumbInverseInput): number {
  const maxScroll = Math.max(0, finiteOr(input.maxScroll, 0))
  const travel = Math.max(0, finiteOr(input.trackLength, 0) - Math.max(0, finiteOr(input.thumbLength, 0)))
  if (!(maxScroll > 0) || !(travel > 0)) return 0
  return clamp(finiteOr(input.thumbOffset, 0) / travel, 0, 1) * maxScroll
}

/** 点击轨道空白处：让滑块中心落到指针位置。 */
export function scrollForCanvasScrollbarPointer(input: {
  /** 指针相对轨道起点的偏移（屏幕像素）。 */
  pointerOffset: number
  thumbLength: number
  maxScroll: number
  trackLength: number
}): number {
  return scrollForCanvasScrollbarThumb({
    thumbOffset: finiteOr(input.pointerOffset, 0) - Math.max(0, finiteOr(input.thumbLength, 0)) / 2,
    thumbLength: input.thumbLength,
    maxScroll: input.maxScroll,
    trackLength: input.trackLength,
  })
}

/* ---------------------------------------------------------------------------
 * 高频通道的「变化才算数」阈值。
 * 这里的八个量**全是屏幕像素**（滚动位置 / 滚动上界 / 轨道与内容区长度），
 * 没有倍率这种无量纲量，所以统一 0.25px 即可 —— 与标头通道的像素阈值同源。
 * 判据仍放在领域层，通道与回归脚本共用同一份，通道里不自带任何阈值数字。
 * ------------------------------------------------------------------------- */

export const CANVAS_SCROLLBAR_SNAPSHOT_KEYS = [
  'scrollLeft', 'scrollTop',
  'maxScrollLeft', 'maxScrollTop',
  'trackWidth', 'trackHeight',
  'viewportWidth', 'viewportHeight',
] as const
export type CanvasScrollbarSnapshotKey = (typeof CANVAS_SCROLLBAR_SNAPSHOT_KEYS)[number]

export const CANVAS_SCROLLBAR_EPSILON = 0.25

export const CANVAS_SCROLLBAR_EPSILONS: Readonly<Record<CanvasScrollbarSnapshotKey, number>> = Object.freeze({
  scrollLeft: CANVAS_SCROLLBAR_EPSILON,
  scrollTop: CANVAS_SCROLLBAR_EPSILON,
  maxScrollLeft: CANVAS_SCROLLBAR_EPSILON,
  maxScrollTop: CANVAS_SCROLLBAR_EPSILON,
  trackWidth: CANVAS_SCROLLBAR_EPSILON,
  trackHeight: CANVAS_SCROLLBAR_EPSILON,
  viewportWidth: CANVAS_SCROLLBAR_EPSILON,
  viewportHeight: CANVAS_SCROLLBAR_EPSILON,
})

/** 某个快照量是否「真的变了」。脏值（NaN / Infinity）一律不算变化。 */
export function canvasScrollbarValueChanged(
  key: CanvasScrollbarSnapshotKey,
  previous: number,
  next: number,
): boolean {
  if (typeof next !== 'number' || !Number.isFinite(next)) return false
  if (typeof previous !== 'number' || !Number.isFinite(previous)) return true
  return Math.abs(next - previous) >= CANVAS_SCROLLBAR_EPSILONS[key]
}
