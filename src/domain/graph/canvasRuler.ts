/**
 * 「固定左上角」模式的行列标头（Excel 风格列标 / 行号）唯一规则源。
 *
 * 【2026-12-09】画布左上角定死世界原点 (0,0) 后，格子天然有了稳定的 (col,row)
 * 编号，于是可以在视口上缘 / 左缘各挂一条**冻结标尺**：
 *  - 标头条不随内容滚走（挂在 CanvasScrollFrame 的 sticky 层里），只有刻度带
 *    按 scrollLeft / scrollTop 平移；
 *  - 一个显示带 = 一格（step=1）或连续 step 格（抽稀时），标签是该带起始格
 *    的列标 / 行号；带边界正好落在世界格线上，缩放后依然与画布格线对齐；
 *  - 标头是**独立标尺，不占内容坐标**：ReactFlow 内容区整体右下让位，
 *    世界 (0,0) 仍恒为内容左上角，节点可以贴在原点，绝不改节点坐标。
 *
 * 【为什么要抽稀】房间格子缺省只有 30×24 世界像素，30% 缩放时一格仅 9×7.2
 * 屏幕像素，"A" / "123" 根本放不下。步长从 1/2/5/10/20/50… 里挑最小满足
 * 「一格 × step ≥ 最小标签间距」的那个，倍率变化时只换步长、不换锚点。
 *
 * 硬契约：纯领域层，零 React / DOM / IO / store，无任何 import，
 * 可被回归脚本用 esbuild 打包真跑；组件里禁止另算一遍刻度。
 */

/** 行号条宽 / 列标条高（屏幕像素，不随 zoom 变化）。同时是内容区的让位量。 */
export const CANVAS_RULER_ROW_WIDTH = 44
export const CANVAS_RULER_COLUMN_HEIGHT = 26

/** 标头让位厚度：width = 行号条宽，height = 列标条高。 */
export interface CanvasRulerThickness {
  width: number
  height: number
}
export const CANVAS_RULER_THICKNESS: Readonly<CanvasRulerThickness> = Object.freeze({
  width: CANVAS_RULER_ROW_WIDTH,
  height: CANVAS_RULER_COLUMN_HEIGHT,
})
/** 开关关闭 / 自由画布：让位量为 0，滚动换算退化为加标头之前的完全一致行为。 */
export const NO_CANVAS_RULER: Readonly<CanvasRulerThickness> = Object.freeze({ width: 0, height: 0 })

/** 相邻两个标签中心的最小屏幕间距；列标比行号略宽，因为字母标签更宽。 */
export const MIN_COLUMN_LABEL_SPACING = 28
export const MIN_ROW_LABEL_SPACING = 22

/** 抽稀步长候选：只标整齐的格号（A/F/K… 或 1/6/11…），不出现 3/7 这类怪步长。 */
export const CANVAS_RULER_STEPS = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000] as const

/** 房间级开关（_config.json 的 roomCanvasRulers），缺省 / 旧档一律开启。 */
export function normalizeRoomCanvasRulers(raw: unknown): Record<string, boolean> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const result: Record<string, boolean> = {}
  for (const [room, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!room || typeof value !== 'boolean') continue
    result[room] = value
  }
  return result
}

export function resolveCanvasRulerVisible(raw: unknown, roomKey: string): boolean {
  if (!roomKey) return true
  return normalizeRoomCanvasRulers(raw)[roomKey] !== false
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000
}

/**
 * 0 → A、25 → Z、26 → AA、51 → AZ、52 → BA、701 → ZZ、702 → AAA。
 * 与 Excel 列名完全同构，且没有「第 27 列显示成 [ 」这类越界字符。
 */
export function formatColumnLabel(index: number): string {
  let value = Math.max(0, Math.floor(finiteOr(index, 0)))
  let result = ''
  do {
    result = String.fromCharCode(65 + (value % 26)) + result
    value = Math.floor(value / 26) - 1
  } while (value >= 0)
  return result
}

/** 0 → 1、9 → 10；行号从 1 起，与 Excel / R1C1 视觉一致。 */
export function formatRowLabel(index: number): string {
  return String(Math.max(0, Math.floor(finiteOr(index, 0))) + 1)
}

/** 世界格距 × zoom = 屏幕格距；脏 zoom 收敛为 1。 */
export function rulerCellSizePx(worldCellSize: number, zoom: number): number {
  const scale = Number.isFinite(zoom) && zoom > 0 ? zoom : 1
  return Math.max(0, finiteOr(worldCellSize, 0)) * scale
}

/** 挑最小的整齐步长，使「带间距 ≥ 最小标签间距」；格距非法时退化为 1。 */
export function pickRulerStep(cellSizePx: number, minSpacingPx: number): number {
  const cell = finiteOr(cellSizePx, 0)
  if (!(cell > 0)) return 1
  const min = Math.max(1, finiteOr(minSpacingPx, 1))
  for (const step of CANVAS_RULER_STEPS) {
    if (cell * step >= min) return step
  }
  return CANVAS_RULER_STEPS[CANVAS_RULER_STEPS.length - 1]
}

/** 一个可见显示带：标签居中在 [positionPx, positionPx + sizePx] 里。 */
export interface CanvasRulerBand {
  /** 该带起始的格索引（0-based，世界原点那一格是 0） */
  index: number
  /** 带边界相对标头条可见区起点的屏幕像素，可能为负（被裁掉一半的带） */
  positionPx: number
  /** 带尺寸（屏幕像素） = 格距 × zoom × step */
  sizePx: number
  /** 已格式化好的标签 */
  label: string
}

export interface CanvasRulerBandsOptions {
  /** scrollLeft / scrollTop（屏幕像素，恒 ≥ 0） */
  offsetPx: number
  /** 屏幕格距 */
  cellSizePx: number
  /** 标头条可见长度（= 内容区宽 / 高） */
  viewportSizePx: number
  step: number
  formatLabel: (index: number) => string
  /** 防御性上限：异常输入下不会生成上万个 DOM 节点 */
  maxBands?: number
}

/**
 * 只生成**可见**的显示带，前后各多算一个（被裁一半的带也要有标签）。
 * 位置是相对内容区左上角的连续量：滚动时标签平滑左移 / 上移，跨带时
 * 自然换下一批标签，不会出现「跳一个格距」的顿挫。
 */
export function computeRulerBands(options: CanvasRulerBandsOptions): CanvasRulerBand[] {
  const offset = Math.max(0, finiteOr(options.offsetPx, 0))
  const size = Math.max(0, finiteOr(options.viewportSizePx, 0))
  const step = Math.max(1, Math.round(finiteOr(options.step, 1)))
  const bandSize = Math.max(0, finiteOr(options.cellSizePx, 0)) * step
  if (!(bandSize > 0) || size <= 0) return []
  const maxBands = Math.max(1, Math.floor(finiteOr(options.maxBands, 256)))
  const first = Math.floor(offset / bandSize) - 1
  const last = Math.ceil((offset + size) / bandSize) + 1
  const result: CanvasRulerBand[] = []
  for (let b = first; b <= last && result.length < maxBands; b += 1) {
    const positionPx = b * bandSize - offset
    if (positionPx + bandSize <= 0 || positionPx >= size) continue
    // 世界原点左 / 上没有格子（节点坐标已全局钳制为非负），负索引一律不画。
    const index = b * step
    if (index < 0) continue
    result.push({
      index,
      positionPx: round3(positionPx),
      sizePx: round3(bandSize),
      label: options.formatLabel(index),
    })
  }
  return result
}

export interface CanvasRulerAxisOptions {
  offsetPx: number
  /** 房间格宽 / 格高（世界像素） */
  worldCellSize: number
  zoom: number
  viewportSizePx: number
  minSpacingPx: number
  formatLabel: (index: number) => string
}

export interface CanvasRulerAxis {
  step: number
  cellSizePx: number
  bandSizePx: number
  bands: CanvasRulerBand[]
}

/** 单条标尺（列或行）的完整派生，组件拿到即可直接渲染。 */
export function computeCanvasRulerAxis(options: CanvasRulerAxisOptions): CanvasRulerAxis {
  const cellSizePx = rulerCellSizePx(options.worldCellSize, options.zoom)
  const step = pickRulerStep(cellSizePx, options.minSpacingPx)
  const bands = computeRulerBands({
    offsetPx: options.offsetPx,
    cellSizePx,
    viewportSizePx: options.viewportSizePx,
    step,
    formatLabel: options.formatLabel,
  })
  return { step, cellSizePx, bandSizePx: round3(cellSizePx * step), bands }
}

/* ---------------------------------------------------------------------------
 * 高频通道的「变化才算数」阈值（2026-12-10 修复标尺不跟随缩放）
 *
 * 标头刻度由 scrollLeft/Top + zoom + 内容区尺寸五个量决定，走外部订阅通道
 * （canvasRulerRuntime）按帧合并。为了不因亚像素噪声反复重建标签 DOM，通道会
 * 丢弃「变化太小」的量 —— 但**阈值必须按量的单位分别给**：
 *
 *   - scrollLeft / scrollTop / 内容区宽高是屏幕像素，0.25px 的抖动不可见，丢弃无害；
 *   - zoom 是无量纲比值（0.3 ~ 2.0），0.25 相当于「倍率变化不足 25 个百分点就丢弃」。
 *     左下角滑块 1%/步、按钮 ±10%、Ctrl+滚轮的小步进全部落在这个阈值以下，
 *     于是标尺刻度永远停在旧倍率上：调整过程中与画布格线错位，调整结束后也不同步
 *     （最终倍率若与上一次提交相差不足 25 个百分点，就再也不会被提交）。
 *     同时 scroll offset 是像素量、会被正常提交，于是出现「刻度按新 offset 平移、
 *     却按旧 zoom 算格距」的可见错位。
 *
 * 阈值放在零 import 的领域层，通道与回归脚本共用同一份，不允许在组件里另写一个。
 * ------------------------------------------------------------------------- */

/** 标头刻度依赖的五个高频量（与 canvasRulerRuntime 的快照键严格同源）。 */
export const CANVAS_RULER_SNAPSHOT_KEYS = [
  'scrollLeft', 'scrollTop', 'zoom', 'viewportWidth', 'viewportHeight',
] as const
export type CanvasRulerSnapshotKey = (typeof CANVAS_RULER_SNAPSHOT_KEYS)[number]

/** 像素量（滚动位置 / 内容区尺寸）的抖动阈值：亚像素噪声不值得重建标签 DOM。 */
export const CANVAS_RULER_PIXEL_EPSILON = 0.25
/**
 * 倍率的无量纲阈值：必须远小于 1（1e-4 ≈ 0.01 个百分点）。
 * 任何真实缩放动作（滑块 1%/步、按钮 ±10%、滚轮小步进）都远大于它，
 * 因此标尺与画布格线在同一帧内跟着倍率走；浮点尾数级别的噪声仍被丢弃。
 */
export const CANVAS_RULER_ZOOM_EPSILON = 0.0001

export const CANVAS_RULER_EPSILONS: Readonly<Record<CanvasRulerSnapshotKey, number>> = Object.freeze({
  scrollLeft: CANVAS_RULER_PIXEL_EPSILON,
  scrollTop: CANVAS_RULER_PIXEL_EPSILON,
  zoom: CANVAS_RULER_ZOOM_EPSILON,
  viewportWidth: CANVAS_RULER_PIXEL_EPSILON,
  viewportHeight: CANVAS_RULER_PIXEL_EPSILON,
})

/**
 * 某个快照量是否「真的变了」。脏值（NaN / Infinity）一律不算变化；
 * 阈值语义与旧实现一致：差值 < 阈值视为没变，≥ 阈值视为变了。
 */
export function canvasRulerValueChanged(
  key: CanvasRulerSnapshotKey,
  previous: number,
  next: number,
): boolean {
  if (typeof next !== 'number' || !Number.isFinite(next)) return false
  if (typeof previous !== 'number' || !Number.isFinite(previous)) return true
  return Math.abs(next - previous) >= CANVAS_RULER_EPSILONS[key]
}
