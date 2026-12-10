/**
 * 画布平移模式 /「固定左上角」滚动几何的唯一规则源（纯函数，无 DOM / store / IPC）。
 *
 * 【2026-12-08 新增】画布原先只有一种形态：React Flow 的无限平面，左键拖拽平移、
 * 滚轮缩放、视口 x/y/zoom 按房间落盘。现在增加第二种「固定左上角」形态：
 *  - 禁止手动拖拽平移；右侧 / 下方出现**原生**滚动条（可拖、可键盘）；
 *  - 滚轮 = 上下滚动，Shift+滚轮 = 左右滚动，Ctrl/⌘+滚轮与触控板捏合 = 缩放；
 *  - 缩放由左下角常驻控件控制，倍率仍走 zoomModes 的 30%~200% 边界；
 *  - 缩放锚点是「视口左上角那一个世界点」，不是 xyflow 默认的朝光标缩放。
 *
 * 坐标约定（**唯一真源，别在组件里另算一遍**）：
 *   屏幕坐标 = 世界坐标 * zoom + viewport.x / viewport.y
 *   【2026-12-09 变更】滚动 0 位恒为**世界原点 (0,0)**，与节点分布无关：
 *     scrollLeft = 0  ⇒  viewport.x = 0  ⇒  世界 x=0 落在屏幕 x=0
 *   节点坐标全局不得为负（左上边界硬约束），内容只向右 / 下按节点最大边界
 *   + 右下留白扩展。老房间的负坐标在首次加载时整体平移归位并备份后写盘。
 *   于是两个方向互为逆运算：
 *     viewportForScrollOffset(bounds, zoom, offset)  →  scrollOffsetForViewport(bounds, viewport)
 *
 * 内容尺寸 = 世界原点 → 节点最大边界 + 右下留白，再按 zoom 投影（与视口取 max），
 * 所以「往右 / 下拖远一个节点」会自然把滚动条变长，往左 / 上则被钳在 0；
 * 内容比视口小时没有可滚距离，内容固定在左上角。
 *
 * 本文件不 import 任何 React / xyflow / store，可被回归脚本用 esbuild 打包真跑。
 */
import type { ViewportLike } from './zoomScale.ts'

export const CANVAS_PAN_MODE_IDS = ['free', 'fixed'] as const
export type CanvasPanMode = typeof CANVAS_PAN_MODE_IDS[number]

/** 旧档 / 缺省一律自由画布：老用户打开后行为完全不变。 */
export const DEFAULT_CANVAS_PAN_MODE: CanvasPanMode = 'free'

export const CANVAS_PAN_MODE_LABELS: Record<CanvasPanMode, string> = {
  free: '自由画布',
  fixed: '固定左上角',
}

export const CANVAS_PAN_MODE_HINTS: Record<CanvasPanMode, string> = {
  free: '按住画布任意拖拽，滚轮缩放（现状行为）',
  fixed: '画布左上角固定在世界原点；右侧 / 下方滚动条平移，滚轮上下滚动，左下角控件缩放',
}

/** 只认 'fixed'，其余（含旧档脏值 / undefined / null）全部收敛为自由画布。 */
export function normalizeCanvasPanMode(raw: unknown): CanvasPanMode {
  return raw === 'fixed' ? 'fixed' : DEFAULT_CANVAS_PAN_MODE
}

/** `_config.json` 的 roomCanvasPanModes 归一化：丢空房间键、脏值收敛、幂等。 */
export function normalizeRoomCanvasPanModes(raw: unknown): Record<string, CanvasPanMode> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const result: Record<string, CanvasPanMode> = {}
  for (const [room, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!room) continue
    result[room] = normalizeCanvasPanMode(value)
  }
  return result
}

export function resolveCanvasPanMode(raw: unknown, roomKey: string): CanvasPanMode {
  if (!roomKey) return DEFAULT_CANVAS_PAN_MODE
  const map = normalizeRoomCanvasPanModes(raw)
  return map[roomKey] ?? DEFAULT_CANVAS_PAN_MODE
}

/** 世界坐标下的内容包围盒（已含四周留白）。 */
export interface ScrollContentBounds {
  minX: number
  minY: number
  maxX: number
  maxY: number
}

export interface ScrollViewportSize {
  width: number
  height: number
}

export interface ScrollOffset {
  left: number
  top: number
}

/** 计算包围盒时接受的最小节点矩形（React Flow 的 node 是宽松结构）。 */
export interface ScrollNodeRect {
  position?: { x?: number | null; y?: number | null } | null
  width?: number | null
  height?: number | null
  measured?: { width?: number | null; height?: number | null } | null
}

/** 世界原点，恒为画布左上角 / 滚动 0 位；节点坐标不得小于它。 */
export const CANVAS_ORIGIN: Readonly<{ x: number; y: number }> = Object.freeze({ x: 0, y: 0 })

/** 右 / 下留白（世界像素）：让最外侧节点不贴死滚动边缘，也保证空房间有内容可滚。 */
export const CANVAS_PAN_CONTENT_PADDING = 240
/** 空房间 / 全部节点矩形非法时的兜底内容尺寸（世界像素）。 */
export const CANVAS_PAN_EMPTY_WIDTH = 1600
export const CANVAS_PAN_EMPTY_HEIGHT = 1200

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/**
 * 单向内容边界：左上角恒为世界原点 (0,0)，右 / 下由节点最大边界 + 留白动态扩展。
 * 尺寸优先取 measured（xyflow 实测），其次 width/height，最后用调用方给的格数兜底。
 * 非法 / NaN 的坐标一律跳过；负坐标按 0 处理（正常链路上游已钳制，这里只做防御）。
 */
export function computeScrollContentBounds(
  rects: readonly ScrollNodeRect[] | null | undefined,
  options: {
    padding?: number
    fallbackWidth?: number
    fallbackHeight?: number
    emptyWidth?: number
    emptyHeight?: number
  } = {},
): ScrollContentBounds {
  const padding = Math.max(0, finiteOr(options.padding, CANVAS_PAN_CONTENT_PADDING))
  const fallbackWidth = Math.max(1, finiteOr(options.fallbackWidth, 120))
  const fallbackHeight = Math.max(1, finiteOr(options.fallbackHeight, 90))
  let maxX = 0
  let maxY = 0
  let found = false

  for (const rect of rects ?? []) {
    const x = finiteOr(rect?.position?.x, NaN)
    const y = finiteOr(rect?.position?.y, NaN)
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue
    found = true
    const width = Math.max(1, finiteOr(rect?.measured?.width, finiteOr(rect?.width, fallbackWidth)))
    const height = Math.max(1, finiteOr(rect?.measured?.height, finiteOr(rect?.height, fallbackHeight)))
    // 左上边界硬约束：越界节点按贴边处理，绝不把滚动 0 位拖到负坐标去。
    maxX = Math.max(maxX, Math.max(0, x) + width)
    maxY = Math.max(maxY, Math.max(0, y) + height)
  }

  if (!found) {
    const emptyWidth = Math.max(1, finiteOr(options.emptyWidth, CANVAS_PAN_EMPTY_WIDTH))
    const emptyHeight = Math.max(1, finiteOr(options.emptyHeight, CANVAS_PAN_EMPTY_HEIGHT))
    return { minX: CANVAS_ORIGIN.x, minY: CANVAS_ORIGIN.y, maxX: emptyWidth, maxY: emptyHeight }
  }

  return {
    minX: CANVAS_ORIGIN.x,
    minY: CANVAS_ORIGIN.y,
    maxX: maxX + padding,
    maxY: maxY + padding,
  }
}

export function boundsAreEqual(a: ScrollContentBounds, b: ScrollContentBounds): boolean {
  return a.minX === b.minX && a.minY === b.minY && a.maxX === b.maxX && a.maxY === b.maxY
}

/** 宽松坐标输入：AI / 磁盘 / xyflow 的 position 结构都收敛成 x/y 两个有限数。 */
export interface CanvasPointLike {
  x?: number | null
  y?: number | null
}

/** 全局左上边界硬约束：世界坐标不得为负；NaN / 脏值保守归到原点。 */
export function clampCanvasOriginPosition(position: CanvasPointLike | null | undefined): { x: number; y: number } {
  return {
    x: Math.max(CANVAS_ORIGIN.x, finiteOr(position?.x, CANVAS_ORIGIN.x)),
    y: Math.max(CANVAS_ORIGIN.y, finiteOr(position?.y, CANVAS_ORIGIN.y)),
  }
}

export interface CanvasPositionChangeLike {
  type?: string
  position?: CanvasPointLike | null
}

/**
 * 一批 position change 的**整组**钳制（拖拽每帧都走这里）。
 * 若组内有节点越过左上边界，求出组内的最小 x/y，用一个公共偏移把整组推回
 * 第一象限——逐个节点各自 clamp 会把多选拖拽的队形压扁。就地改写，返回同一数组。
 */
export function clampCanvasPositionChanges<T extends CanvasPositionChangeLike>(changes: T[]): T[] {
  const movable = changes.filter(
    (change) => change.type === 'position' && !!change.position,
  ) as Array<T & { position: CanvasPointLike }>
  if (movable.length === 0) return changes
  let minX = Infinity
  let minY = Infinity
  for (const change of movable) {
    minX = Math.min(minX, finiteOr(change.position.x, CANVAS_ORIGIN.x))
    minY = Math.min(minY, finiteOr(change.position.y, CANVAS_ORIGIN.y))
  }
  const dx = Math.max(0, CANVAS_ORIGIN.x - minX)
  const dy = Math.max(0, CANVAS_ORIGIN.y - minY)
  if (dx === 0 && dy === 0) return changes
  for (const change of movable) {
    change.position = {
      x: finiteOr(change.position.x, CANVAS_ORIGIN.x) + dx,
      y: finiteOr(change.position.y, CANVAS_ORIGIN.y) + dy,
    }
  }
  return changes
}

/** 老房间一次性迁移量：把最靠左 / 上的节点整体平移到原点，返回值恒 ≥ 0。 */
export function computeCanvasMigrationOffset(
  points: readonly (CanvasPointLike | null | undefined)[] | null | undefined,
): { dx: number; dy: number } {
  let minX = CANVAS_ORIGIN.x
  let minY = CANVAS_ORIGIN.y
  for (const point of points ?? []) {
    const x = finiteOr(point?.x, CANVAS_ORIGIN.x)
    const y = finiteOr(point?.y, CANVAS_ORIGIN.y)
    if (x < minX) minX = x
    if (y < minY) minY = y
  }
  return { dx: CANVAS_ORIGIN.x - minX, dy: CANVAS_ORIGIN.y - minY }
}

/** 应用迁移偏移并再次落到合法域：迁移 + 钳制共用一条口径。 */
export function applyCanvasMigrationOffset(
  position: CanvasPointLike | null | undefined,
  offset: { dx: number; dy: number },
): { x: number; y: number } {
  return clampCanvasOriginPosition({
    x: finiteOr(position?.x, CANVAS_ORIGIN.x) + finiteOr(offset?.dx, 0),
    y: finiteOr(position?.y, CANVAS_ORIGIN.y) + finiteOr(offset?.dy, 0),
  })
}

/**
 * spacer 尺寸：内容世界尺寸按 zoom 投影，再与视口尺寸取 max。
 * 与视口取 max 是「内容比窗口小就没有可滚距离」的关键，也是滚动条长度真源。
 *
 * 【2026-12-09 行列标头】标头条占住了视口顶部 / 左侧，内容区比 scrollHost
 * 小一圈（ruler.height / ruler.width）。可滚距离应该是
 *   contentWorldSize × zoom − (hostSize − ruler)，
 * 换算成 spacer 就是在内容投影上**加回让位厚度**，否则最右 / 最下的
 * 240px 留白会被裁掉一截。ruler 缺省 / 传 0 时与加标头之前完全一致。
 */
export interface ScrollRulerThickness {
  width?: number
  height?: number
}

export function scrollContentSizeForBounds(
  bounds: ScrollContentBounds,
  zoom: number,
  viewport: ScrollViewportSize,
  ruler?: ScrollRulerThickness,
): ScrollViewportSize {
  const scale = Number.isFinite(zoom) && zoom > 0 ? zoom : 1
  const width = Math.max(0, finiteOr(viewport.width, 0))
  const height = Math.max(0, finiteOr(viewport.height, 0))
  const rulerWidth = Math.max(0, finiteOr(ruler?.width, 0))
  const rulerHeight = Math.max(0, finiteOr(ruler?.height, 0))
  const worldWidth = Math.max(0, bounds.maxX - bounds.minX) * scale
  const worldHeight = Math.max(0, bounds.maxY - bounds.minY) * scale
  return {
    width: Math.max(1, Math.ceil(width), Math.ceil(worldWidth) + Math.ceil(rulerWidth)),
    height: Math.max(1, Math.ceil(height), Math.ceil(worldHeight) + Math.ceil(rulerHeight)),
  }
}

/** 最大可滚距离 = spacer 尺寸 − 视口尺寸，恒 ≥ 0。 */
export function maxScrollOffset(
  bounds: ScrollContentBounds,
  zoom: number,
  viewport: ScrollViewportSize,
  ruler?: ScrollRulerThickness,
): ScrollOffset {
  const size = scrollContentSizeForBounds(bounds, zoom, viewport, ruler)
  return {
    left: Math.max(0, size.width - Math.max(0, finiteOr(viewport.width, 0))),
    top: Math.max(0, size.height - Math.max(0, finiteOr(viewport.height, 0))),
  }
}

/** scrollLeft/Top → viewport：固定模式的正向同步（滚轮 / 拖滚动条）。 */
export function viewportForScrollOffset(
  bounds: ScrollContentBounds,
  zoom: number,
  offset: ScrollOffset,
): ViewportLike & { zoom: number } {
  const scale = Number.isFinite(zoom) && zoom > 0 ? zoom : 1
  const x = -bounds.minX * scale - Math.max(0, finiteOr(offset.left, 0))
  const y = -bounds.minY * scale - Math.max(0, finiteOr(offset.top, 0))
  // -0 会混进 viewport / 落盘，且 strict deepEqual 与 0 不等；统一归一成正零。
  return {
    x: x === 0 ? 0 : x,
    y: y === 0 ? 0 : y,
    zoom: scale,
  }
}

/** viewport → scrollLeft/Top：程序化定位（搜索 / 容器跳转 / 返回视野）后的反向同步。 */
export function scrollOffsetForViewport(
  bounds: ScrollContentBounds,
  viewport: ViewportLike,
): ScrollOffset {
  const scale = Number.isFinite(viewport.zoom) && viewport.zoom > 0 ? viewport.zoom : 1
  return {
    left: Math.max(0, -bounds.minX * scale - finiteOr(viewport.x, 0)),
    top: Math.max(0, -bounds.minY * scale - finiteOr(viewport.y, 0)),
  }
}

/**
 * 包围盒变化时补偿滚动位置（历史契约，保留给「右下扩展」的调用链）。
 * 左上定死为世界原点后 previous.minX === next.minX === 0，补偿量恒为 0，
 * 因此节点往左 / 上被钳住、往右 / 下扩展时滚动位置都不会跳。
 * 若将来重新引入「锚点随内容变」，这里才需要真正工作。
 */
export function compensateScrollOffsetForBounds(
  previous: ScrollContentBounds,
  next: ScrollContentBounds,
  zoom: number,
  offset: ScrollOffset,
): ScrollOffset {
  const scale = Number.isFinite(zoom) && zoom > 0 ? zoom : 1
  return {
    left: Math.max(0, finiteOr(offset.left, 0) + (previous.minX - next.minX) * scale),
    top: Math.max(0, finiteOr(offset.top, 0) + (previous.minY - next.minY) * scale),
  }
}

/**
 * 「视口左上角那个世界点不动」的缩放：先由**当前 viewport** 反解那个世界点，再用新倍率
 * 重算 viewport 与滚动位置。返回的 viewport 交给 xyflow，滚动条由反向同步自动跟上
 * （scrollOffsetForViewport(next.viewport) 恒等于 next.offset）。
 *
 * 【2026-12-10 收紧】锚点必须取 viewport（精确浮点），**绝不能取 DOM 的 scrollLeft/Top**：
 * 浏览器会把滚动位置量化到设备像素（dpr=1 时就是取整，实测 137.4 → 137、124.5454 → 125），
 * 而 transform 是精确浮点。用被量化的 scroll 反解世界点，110% → 100% 往返一次，
 * 左上角锚定的世界点就会漂最多半个像素（实测 0.27~0.36px），且误差随每次往返累积。
 * 固定模式的合法域里 viewport 才是唯一精确真源（clampFixedViewport 的投影结果），
 * 因此这里**只接受 viewport 入参**，从签名上杜绝调用方再把 DOM scroll 当锚点传进来。
 */
export function zoomAtViewportTopLeft(
  bounds: ScrollContentBounds,
  fromZoom: number,
  toZoom: number,
  current: ViewportLike,
): { viewport: ViewportLike & { zoom: number }; offset: ScrollOffset } {
  const from = Number.isFinite(fromZoom) && fromZoom > 0 ? fromZoom : 1
  const to = Number.isFinite(toZoom) && toZoom > 0 ? toZoom : 1
  // 屏幕 0 位对应的世界点 = -viewport.x / zoom（与 offset 反解严格等价，但不受 DOM 量化影响）；
  // 左上边界硬约束：viewport.x > 0 这类非法值一律贴回包围盒左上角。
  const worldLeft = Math.max(bounds.minX, -finiteOr(current?.x, 0) / from)
  const worldTop = Math.max(bounds.minY, -finiteOr(current?.y, 0) / from)
  const vx = -worldLeft * to
  const vy = -worldTop * to
  return {
    viewport: { x: vx === 0 ? 0 : vx, y: vy === 0 ? 0 : vy, zoom: to },
    offset: {
      left: Math.max(0, (worldLeft - bounds.minX) * to),
      top: Math.max(0, (worldTop - bounds.minY) * to),
    },
  }
}

/**
 * 【2026-12-09 第四轮：不变量守卫】固定模式的合法状态只有一种：
 *   scroll ∈ [0, maxScrollOffset(bounds, zoom, viewport, ruler)]，
 *   viewport 恒等于 scroll 的唯一投影 viewportForScrollOffset(...)。
 *
 * 反例（本次修复的 bug）：xyflow 的 transform 是全局可写状态，autoPan /
 * setCenter / fitView / 节点 focus 都可能直接写出 viewport.x > 0。旧的
 * scrollOffsetForViewport 只用 Math.max(0, …) 把正偏移**静默吞成 0**，
 * 滚动位置本来就是 0 ⇒ 不写 DOM ⇒ 不触发 scroll 事件 ⇒ 永远没有反向纠正，
 * 于是无限网格向负世界漂移、滚动条却永远到不了那片区域。
 *
 * 因此不能只在「已知的几个入口」打补丁：任何来源的 transform 都必须先投影到
 * 这个合法域，越界量既不丢弃也不累积，而是**回写成合法 viewport**（见
 * CanvasScrollFrame 的守卫）。这两个函数是合法域的唯一真源，纯函数、可被门禁真跑。
 */

/** 把滚动位置钳进 [0, max]；脏值 / 负值保守归 0，超过上界截到上界。 */
export function clampScrollOffset(offset: ScrollOffset, max: ScrollOffset): ScrollOffset {
  const maxLeft = Math.max(0, finiteOr(max?.left, 0))
  const maxTop = Math.max(0, finiteOr(max?.top, 0))
  const left = finiteOr(offset?.left, 0)
  const top = finiteOr(offset?.top, 0)
  return {
    left: Math.min(Math.max(0, left), maxLeft),
    top: Math.min(Math.max(0, top), maxTop),
  }
}

export interface FixedViewportClamp {
  /** 收敛后的唯一合法 viewport；组件检测到 transform 与它不等时必须回写。 */
  viewport: ViewportLike & { zoom: number }
  /** 与 viewport 严格互逆的合法滚动位置。 */
  offset: ScrollOffset
  /** 本次 zoom / 尺寸 / 标头让位量下的滚动上界。 */
  max: ScrollOffset
}

/**
 * 把任意来源的 viewport（含 zoom 变化引起的上界收缩）钳回固定模式的合法域。
 * 只钳 x/y，zoom 原样保留：倍率边界由 zoomModes / xyflow 的 minZoom·maxZoom 负责。
 * ruler 让位量必须传，否则右下 240px 留白会被裁，spacer 与滚动上界不一致。
 */
export function clampFixedViewport(
  bounds: ScrollContentBounds,
  viewport: ViewportLike,
  size: ScrollViewportSize,
  ruler?: ScrollRulerThickness,
): FixedViewportClamp {
  const zoom = Number.isFinite(viewport?.zoom) && viewport.zoom > 0 ? viewport.zoom : 1
  const max = maxScrollOffset(bounds, zoom, size, ruler)
  const raw = scrollOffsetForViewport(bounds, viewport)
  const offset = clampScrollOffset(raw, max)
  return {
    viewport: viewportForScrollOffset(bounds, zoom, offset),
    offset,
    max,
  }
}
