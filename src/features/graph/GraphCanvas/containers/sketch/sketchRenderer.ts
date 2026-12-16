/**
 * Sketch 场景绘制器：画布态预览与全屏编辑态**共用同一套代码**。
 *
 * 共用是刻意的：两套渲染器迟早会在边角上分叉，表现为「编辑时好看、回到画布不一样」。
 * 这里只负责「把 JSON 画出来」，不持有任何交互状态，也不碰 DOM。
 *
 * 坐标约定：调用方先把 ctx 的 transform 设成「逻辑坐标 → 设备像素」，
 * 本模块内部一律用块的逻辑坐标作画（block.props.width × height）。
 * 逻辑坐标与渲染分辨率无关，这正是「缩放不需要重绘」的前提。
 */
import type {
  SketchBlock,
  SketchElement,
  SketchElementType,
} from '../../../../documents/SketchDocument/sketchDocumentTypes'

/** 箭头头部长度（逻辑像素）与张角。 */
const ARROW_HEAD_LENGTH = 12
const ARROW_HEAD_SPREAD = Math.PI / 7

export interface SketchViewTransform {
  /** 逻辑坐标 → CSS 像素的缩放。 */
  scale: number
  /** 逻辑原点相对内容区左上角的 CSS 像素偏移（等比居中后剩余的留白）。 */
  offsetX: number
  offsetY: number
}

/**
 * 把块的逻辑画布等比居中塞进内容区。
 *
 * 刻意用「块声明的 width/height」而不是「元素外接矩形」定画面：
 * 后者会随元素移动不断变化，预览会跟着抖；前者稳定，只有用户改画布尺寸才变。
 */
export function resolveSketchViewTransform(
  block: SketchBlock,
  cssWidth: number,
  cssHeight: number,
): SketchViewTransform {
  const logicalWidth = Math.max(1, block.props.width)
  const logicalHeight = Math.max(1, block.props.height)
  if (cssWidth <= 0 || cssHeight <= 0) return { scale: 1, offsetX: 0, offsetY: 0 }
  const scale = Math.min(cssWidth / logicalWidth, cssHeight / logicalHeight)
  return {
    scale,
    offsetX: (cssWidth - logicalWidth * scale) / 2,
    offsetY: (cssHeight - logicalHeight * scale) / 2,
  }
}

function applyStyle(ctx: CanvasRenderingContext2D, element: SketchElement): void {
  ctx.globalAlpha = element.opacity
  ctx.lineWidth = element.strokeWidth
  ctx.strokeStyle = element.stroke
  ctx.fillStyle = element.fill
}

/** 只有闭合图元能填色；折线 / 箭头 / 自由曲线填色会把开放路径当成多边形涂满。 */
const FILLABLE_TYPES: ReadonlySet<SketchElementType> = new Set<SketchElementType>(['rect', 'ellipse'])

/**
 * 路径目标：既可以是 `CanvasRenderingContext2D`（立即模式，边构造边画），
 * 也可以是 `Path2D`（保留模式，先构造好缓存起来）。
 *
 * 两者实现同一个 `CanvasPath` 接口，方法名与语义完全一致，因此几何代码**只写一份** ——
 * 两套实现迟早会在边角上分叉，表现为「预览和编辑态画得不一样」或「缓存命中后画得不一样」。
 */
type PathTarget = CanvasPath

function tracePolyline(target: PathTarget, element: SketchElement): boolean {
  const points = element.points
  if (!points || points.length < 2) return false
  target.moveTo(element.x + points[0][0], element.y + points[0][1])
  for (let i = 1; i < points.length; i += 1) {
    target.lineTo(element.x + points[i][0], element.y + points[i][1])
  }
  return true
}

/** 自由绘制：过相邻点中点做二次曲线，手绘线条才不显得生硬。 */
function traceSmoothPath(target: PathTarget, element: SketchElement): boolean {
  const points = element.points
  if (!points || points.length < 2) return false
  const px = (i: number) => element.x + points[i][0]
  const py = (i: number) => element.y + points[i][1]
  target.moveTo(px(0), py(0))
  if (points.length === 2) {
    target.lineTo(px(1), py(1))
    return true
  }
  for (let i = 1; i < points.length - 1; i += 1) {
    const midX = (px(i) + px(i + 1)) / 2
    const midY = (py(i) + py(i + 1)) / 2
    target.quadraticCurveTo(px(i), py(i), midX, midY)
  }
  target.lineTo(px(points.length - 1), py(points.length - 1))
  return true
}

function traceArrowHead(target: PathTarget, element: SketchElement): void {
  const points = element.points
  if (!points || points.length < 2) return
  const from = points[points.length - 2]
  const to = points[points.length - 1]
  const angle = Math.atan2(to[1] - from[1], to[0] - from[0])
  const tipX = element.x + to[0]
  const tipY = element.y + to[1]
  target.moveTo(tipX, tipY)
  target.lineTo(
    tipX - ARROW_HEAD_LENGTH * Math.cos(angle - ARROW_HEAD_SPREAD),
    tipY - ARROW_HEAD_LENGTH * Math.sin(angle - ARROW_HEAD_SPREAD),
  )
  target.moveTo(tipX, tipY)
  target.lineTo(
    tipX - ARROW_HEAD_LENGTH * Math.cos(angle + ARROW_HEAD_SPREAD),
    tipY - ARROW_HEAD_LENGTH * Math.sin(angle + ARROW_HEAD_SPREAD),
  )
}

/**
 * 把元素的几何追加到目标路径上；**不调用 `beginPath`**（`Path2D` 没有这个方法），
 * 由调用方决定是「开新路径」还是「往已有路径里追加」。
 *
 * 返回 false 表示这个元素没有可画的路径（text，或点数不足的折线）。
 */
function traceElementPath(target: PathTarget, element: SketchElement): boolean {
  switch (element.type) {
    case 'rect':
      target.rect(element.x, element.y, element.w, element.h)
      return true
    case 'ellipse':
      // 半径给下限，避免 0 半径时 ellipse 抛错或画不出任何东西。
      target.ellipse(
        element.x + element.w / 2,
        element.y + element.h / 2,
        Math.max(element.w / 2, 0.01),
        Math.max(element.h / 2, 0.01),
        0, 0, Math.PI * 2,
      )
      return true
    case 'line':
      return tracePolyline(target, element)
    case 'arrow': {
      const traced = tracePolyline(target, element)
      // 箭头头部并进同一条路径、一次 stroke：旧实现是「折线 stroke 一次 + 头部 stroke 一次」，
      // opacity < 1 时两者在尖端重叠处会叠加两次半透明，并成一条路径后不再叠加。
      if (traced) traceArrowHead(target, element)
      return traced
    }
    case 'path':
      return traceSmoothPath(target, element)
    case 'text':
      return false
    default:
      // 未知类型已在 normalize 阶段丢弃，这里只是编译期穷尽性兜底。
      return false
  }
}

function drawText(ctx: CanvasRenderingContext2D, element: SketchElement): void {
  if (!element.text) return
  const fontSize = element.fontSize ?? 16
  ctx.font = `${fontSize}px ${SKETCH_TEXT_FONT_STACK}`
  ctx.textBaseline = 'top'
  // 文本用 stroke 着色：与其它图元共用同一套颜色字段，不额外引入第二个颜色概念。
  ctx.fillStyle = element.stroke
  ctx.fillText(element.text, element.x, element.y)
}

/**
 * 画单个元素。导出给编辑态用：正在拖拽的草稿图元要能画出来，但草稿**不落盘**，
 * 所以不能走 drawSketchBlock（那会把它当成已提交内容）。
 */
export function drawSketchElement(ctx: CanvasRenderingContext2D, element: SketchElement): void {
  applyStyle(ctx, element)
  if (element.type === 'text') {
    drawText(ctx, element)
    ctx.globalAlpha = 1
    return
  }
  const hasFill = FILLABLE_TYPES.has(element.type) && element.fill !== 'transparent'
  const hasStroke = element.strokeWidth > 0
  ctx.beginPath()
  if (!traceElementPath(ctx, element)) {
    ctx.globalAlpha = 1
    return
  }
  if (hasFill) ctx.fill()
  if (hasStroke) ctx.stroke()
  ctx.globalAlpha = 1
}

/**
 * 字体栈：不绑定具体字族，让浏览器按系统回退处理中英文与 emoji。
 * 文字不参与 measureText 排版 —— v1 只画单行，宽度由用户拖出来决定。
 */
export const SKETCH_TEXT_FONT_STACK = 'var(--font-sans, system-ui), "PingFang SC", "Microsoft YaHei", sans-serif'

function drawGridLines(
  ctx: CanvasRenderingContext2D,
  gridSize: number,
  width: number,
  height: number,
): void {
  if (gridSize <= 0) return
  ctx.save()
  ctx.globalAlpha = 1
  ctx.lineWidth = 1
  ctx.strokeStyle = 'rgba(127, 127, 127, 0.28)'
  ctx.beginPath()
  for (let x = gridSize; x < width; x += gridSize) {
    ctx.moveTo(x, 0)
    ctx.lineTo(x, height)
  }
  for (let y = gridSize; y < height; y += gridSize) {
    ctx.moveTo(0, y)
    ctx.lineTo(width, y)
  }
  ctx.stroke()
  ctx.restore()
}

/**
 * 画一整个块。调用前 ctx 的 transform 必须已按 resolveSketchViewTransform 设好。
 * 全量清空 + 全量重画是刻意的：立即模式没有局部更新，脏矩形优化留给以后再说。
 */
export function drawSketchBlock(ctx: CanvasRenderingContext2D, block: SketchBlock): void {
  const { width, height, background, elements } = block.props
  ctx.save()
  ctx.globalAlpha = 1
  ctx.fillStyle = background
  ctx.fillRect(0, 0, width, height)
  drawGridLines(ctx, block.props.gridSize, width, height)
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  for (const element of elements) {
    drawSketchElement(ctx, element)
  }
  ctx.restore()
}

// ---------------------------------------------------------------------------
// 渲染计划：把「JSON → 路径」这一步从每次重绘里摘出来缓存
// ---------------------------------------------------------------------------

export interface SketchDrawCommand {
  element: SketchElement
  /**
   * 预编译路径。运行环境没有 `Path2D`（门禁脚本 / Node）时为 null，
   * 绘制时回退到 `drawSketchElement` 现场构造 —— 两条路走同一份几何代码。
   */
  path: Path2D | null
}

export interface SketchRenderPlan {
  /** 缓存键：`${documentId}:${blockId}:${version}`。 */
  key: string
  version: number
  width: number
  height: number
  background: string
  gridSize: number
  commands: readonly SketchDrawCommand[]
}

/**
 * 由块构造渲染计划。缓存的是**指令**（Path2D）而不是位图：
 * 位图会随节点 CSS 尺寸 / DPR 失效，指令在任意分辨率下都能回放。
 */
export function buildSketchRenderPlan(
  block: SketchBlock,
  key: string,
  version: number,
): SketchRenderPlan {
  // typeof 守卫：Path2D 在 Node 里未定义，直接 new 会抛 ReferenceError，
  // 而门禁脚本必须能真跑这份纯逻辑。
  const canUsePath2D = typeof Path2D === 'function'
  const commands = block.props.elements.map((element) => {
    let path: Path2D | null = null
    if (canUsePath2D && element.type !== 'text') {
      const candidate = new Path2D()
      if (traceElementPath(candidate, element)) path = candidate
    }
    return { element, path }
  })
  return {
    key,
    version,
    width: block.props.width,
    height: block.props.height,
    background: block.props.background,
    gridSize: block.props.gridSize,
    commands,
  }
}

/**
 * 回放渲染计划。调用前 ctx 的 transform 必须已按 resolveSketchViewTransform 设好。
 * 与 `drawSketchBlock` 的差别只在「路径从哪来」，几何与样式完全同源。
 */
export function drawSketchPlan(ctx: CanvasRenderingContext2D, plan: SketchRenderPlan): void {
  ctx.save()
  ctx.globalAlpha = 1
  ctx.fillStyle = plan.background
  ctx.fillRect(0, 0, plan.width, plan.height)
  drawGridLines(ctx, plan.gridSize, plan.width, plan.height)
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  for (const command of plan.commands) {
    const { element, path } = command
    if (!path) {
      drawSketchElement(ctx, element)
      continue
    }
    applyStyle(ctx, element)
    const hasFill = FILLABLE_TYPES.has(element.type) && element.fill !== 'transparent'
    const hasStroke = element.strokeWidth > 0
    if (hasFill) ctx.fill(path)
    if (hasStroke) ctx.stroke(path)
    ctx.globalAlpha = 1
  }
  ctx.restore()
}

/**
 * 元素的粗略外接矩形，供编辑态选中框与命中检测使用。
 * text 没有 measureText 能力，退回用 fontSize × 字数估宽 —— 只影响选中框视觉，
 * 不影响落盘数据。
 */
export function getElementBounds(element: SketchElement): { x: number; y: number; w: number; h: number } {
  if (element.type === 'line' || element.type === 'arrow' || element.type === 'path') {
    const points = element.points ?? []
    if (points.length === 0) return { x: element.x, y: element.y, w: 0, h: 0 }
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const [px, py] of points) {
      minX = Math.min(minX, px)
      minY = Math.min(minY, py)
      maxX = Math.max(maxX, px)
      maxY = Math.max(maxY, py)
    }
    // 至少给一个手柄能抓住的尺寸，否则零宽折线选不中。
    return {
      x: element.x + minX,
      y: element.y + minY,
      w: Math.max(maxX - minX, 1),
      h: Math.max(maxY - minY, 1),
    }
  }
  if (element.type === 'text') {
    const fontSize = element.fontSize ?? 16
    const charCount = Array.from(element.text ?? '').length
    return {
      x: element.x,
      y: element.y,
      w: Math.max(element.w, charCount * fontSize),
      h: Math.max(element.h, fontSize * 1.4),
    }
  }
  return { x: element.x, y: element.y, w: element.w, h: element.h }
}

/**
 * 命中检测：自上而下找第一个包含该点的元素（后画的在上）。
 *
 * 命中用外接矩形 + 少量外扩，而不是精确路径求交 —— 精确求交要引入
 * `isPointInPath` 的逐元素上下文切换，代价与收益不成比例；外扩保证细线也好点中。
 */
export function hitTestSketchElements(
  elements: readonly SketchElement[],
  logicalX: number,
  logicalY: number,
  tolerance = 6,
): SketchElement | null {
  for (let i = elements.length - 1; i >= 0; i -= 1) {
    const bounds = getElementBounds(elements[i])
    if (
      logicalX >= bounds.x - tolerance
      && logicalX <= bounds.x + bounds.w + tolerance
      && logicalY >= bounds.y - tolerance
      && logicalY <= bounds.y + bounds.h + tolerance
    ) {
      return elements[i]
    }
  }
  return null
}
