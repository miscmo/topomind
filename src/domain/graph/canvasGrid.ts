/**
 * 画布格子定位。
 *
 * 心智模型：画布是唯一视图，格子只是它的离散坐标尺。单元格从左上角起按
 * (col, row) 编号；一个格子的像素尺寸由「房间自己的 grid 配置」决定，缺省 30 × 24。
 * 节点左上角吸附到格点、宽高吸附到格子的整数倍，于是节点边界永远落在格线上。
 *
 * 硬契约：
 *  - 纯领域层：零 React / DOM / IO，不依赖 xyflow 类型，可被 Node 直跑验证。
 *  - 格子尺寸是房间级配置，写在该房间 _graph.json 顶层；旧档没有该字段时
 *    一律按 DEFAULT_CANVAS_GRID_SIZE 解释，并在房间打开时惰性对齐一次。
 *  - 格数不变：改格子尺寸 = 换坐标单位，节点所在的 (col,row) 与占的
 *    (cols,rows) 保持不变，只是像素坐标与尺寸按新格尺寸重新换算。
 *  - 手动交互才即时吸附；加载旧档 / 撤销重放 / 程序化定位走房间级的
 *    alignNodesToGrid / rescaleNodesToGrid，不混在 change 链路里。
 */
export interface CanvasGridSize {
  width: number
  height: number
}

/** 格子宽高的可调区间（画布像素）。太小会让 1 格卡片不可用，太大会失去坐标尺的意义。 */
export const CANVAS_GRID_CELL_MIN = 8
export const CANVAS_GRID_CELL_MAX = 200

export const DEFAULT_CANVAS_GRID_SIZE: CanvasGridSize = { width: 30, height: 24 }

/** 兼容旧引用：缺省房间的格子尺寸。运行时一律从房间配置读，不要直接拿它当全局真源。 */
export const CANVAS_GRID_CELL_WIDTH = DEFAULT_CANVAS_GRID_SIZE.width
export const CANVAS_GRID_CELL_HEIGHT = DEFAULT_CANVAS_GRID_SIZE.height

/**
 * 格线描边宽度（画布像素）。格子只是定位用的坐标尺，线条要退到节点后面：
 * 比 1px 更细，颜色由 --color-canvas-grid 单独调淡，两者配合避免格子抢视觉。
 */
export const CANVAS_GRID_LINE_WIDTH = 0.6

function clampCell(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(CANVAS_GRID_CELL_MIN, Math.min(CANVAS_GRID_CELL_MAX, Math.round(value)))
}

/** 读写边界统一归一化：接受 {width,height} 或旧 {cellWidth,cellHeight}，脏值回落缺省。 */
export function normalizeCanvasGridSize(raw: unknown): CanvasGridSize {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {}
  return {
    width: clampCell(value.width ?? value.cellWidth, DEFAULT_CANVAS_GRID_SIZE.width),
    height: clampCell(value.height ?? value.cellHeight, DEFAULT_CANVAS_GRID_SIZE.height),
  }
}

function snapSteps(value: number, cellSize: number, minSteps: number): number {
  if (!Number.isFinite(value)) return value
  const snapped = Math.max(minSteps, Math.round(value / cellSize)) * cellSize
  // Math.round(-0.4) 得到 -0，乘格宽会留下负零；坐标落盘前统一归一成 0。
  return snapped === 0 ? 0 : snapped
}

/** 左上角坐标吸附到格点；允许 0 与负方向，格子本来就向四周无限延伸。 */
export function snapCanvasGridPosition(
  position: { x: number; y: number },
  grid: CanvasGridSize = DEFAULT_CANVAS_GRID_SIZE,
) {
  return {
    x: snapSteps(position.x, grid.width, Number.NEGATIVE_INFINITY),
    y: snapSteps(position.y, grid.height, Number.NEGATIVE_INFINITY),
  }
}

/** 宽高吸附到整数格，最小 1 格。 */
export function snapCanvasGridDimensions(
  dimensions: { width: number; height: number },
  grid: CanvasGridSize = DEFAULT_CANVAS_GRID_SIZE,
) {
  return {
    width: snapSteps(dimensions.width, grid.width, 1),
    height: snapSteps(dimensions.height, grid.height, 1),
  }
}

type MutableChange = {
  type?: string
  position?: { x: number; y: number } | null
  dimensions?: { width: number; height: number } | null
  resizing?: boolean
}

/**
 * 就地吸附一批 NodeChange，返回同一数组。只认两条手动交互链路：
 *  - type=position 且带 position（拖动过程帧与松手结束帧都必须吸附，否则回弹）；
 *  - type=dimensions 且带 dimensions、resizing 明确为 true/false（手动 resize）。
 * React Flow 自动测量派发的 dimensions 不带 resizing，不碰。
 */
export function applyCanvasGridSnap<T extends object>(
  changes: T[],
  grid: CanvasGridSize = DEFAULT_CANVAS_GRID_SIZE,
): T[] {
  for (const raw of changes) {
    const change = raw as unknown as MutableChange
    if (change.type === 'position' && change.position) {
      change.position = snapCanvasGridPosition(change.position, grid)
    } else if (
      change.type === 'dimensions'
      && change.dimensions
      && (change.resizing === true || change.resizing === false)
    ) {
      change.dimensions = snapCanvasGridDimensions(change.dimensions, grid)
    }
  }
  return changes
}

/** 像素 → 格数：就近取整，宽高至少 1 格；位置允许 0 与负数。 */
export function pixelsToGridSteps(pixels: number, cellSize: number, minSteps = Number.NEGATIVE_INFINITY): number {
  if (!Number.isFinite(pixels)) return pixels
  const steps = Math.max(minSteps, Math.round(pixels / cellSize))
  return steps === 0 ? 0 : steps
}

export interface GridLayoutNode {
  position?: { x: number; y: number } | null
  width?: number | null
  height?: number | null
  initialWidth?: number | null
  initialHeight?: number | null
  /**
   * KBNode（_graph.json 的 nodes 项）把双尺寸放在**顶层**，而运行时 KnowledgeNode
   * 放在 data 下。惰性对齐传进来的是前者，顶层这组必须一起换算，否则 width 被
   * 钉到格线、expandedWidth 仍是旧像素：展开态节点读回时按 expandedWidth 渲染，
   * 边框就比格线偏 1~2px，同列叠起来就成了「歪歪扭扭」的竖边。
   */
  expandedWidth?: number | null
  expandedHeight?: number | null
  collapsedWidth?: number | null
  collapsedHeight?: number | null
  /** 运行时业务数据：只换算尺寸类字段，其余原样保留。用 unknown 兼容具体 data 类型。 */
  data?: unknown
}

/** 单条像素尺寸按「格数不变」换算；脏值不写入 patch，保持原样。 */
function rescaleOptionalDimension(value: unknown, fromCell: number, toCell: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return pixelsToGridSteps(value, fromCell, 1) * toCell
}

/**
 * 按「格数不变」把一批节点从 from 格换算到 to 格。
 * from === to 时就是幂等的整格对齐（惰性迁移用这一种）。
 * 换算 position / width / height 及两套双尺寸记账（顶层 KBNode 与运行时
 * node.data 两种形状都覆盖），其它字段原样保留（返回值是新对象）。
 */
export function rescaleNodesToGrid<T extends GridLayoutNode>(
  nodes: T[],
  from: CanvasGridSize,
  to: CanvasGridSize,
): T[] {
  return nodes.map((node) => {
    const position = node.position ?? { x: 0, y: 0 }
    const col = pixelsToGridSteps(position.x, from.width)
    const row = pixelsToGridSteps(position.y, from.height)
    const cols = pixelsToGridSteps(node.width ?? from.width, from.width, 1)
    const rows = pixelsToGridSteps(node.height ?? from.height, from.height, 1)
    // 磁盘节点可能没有 position（由 buildNodes 自动排布）：不能凭空塞 (0,0)。
    const nextPosition = node.position
      ? { x: col * to.width, y: row * to.height }
      : node.position

    // 落盘读的是 data 里的「折叠 / 展开」双尺寸（buildMetaFromNodesEdges 用
    // data.collapsedWidth / expandedWidth 写 _graph.json），不是 node.width/height。
    // 只换运行时尺寸会导致「画面变了、刷新又回退」，两套必须一起按格数换算。
    const patch: Record<string, unknown> = {}
    const initialWidth = rescaleOptionalDimension(node.initialWidth, from.width, to.width)
    if (initialWidth !== undefined) patch.initialWidth = initialWidth
    const initialHeight = rescaleOptionalDimension(node.initialHeight, from.height, to.height)
    if (initialHeight !== undefined) patch.initialHeight = initialHeight

    // KBNode 的展开 / 折叠双尺寸在顶层（运行时节点则在 data 下，见下面）。
    // 房间打开时的惰性对齐走的就是 KBNode：漏掉这里会让 width 对齐了、
    // expandedWidth 没对齐，展开态节点读回后边框偏离格线。
    for (const [key, fromCell, toCell] of [
      ['collapsedWidth', from.width, to.width],
      ['expandedWidth', from.width, to.width],
      ['collapsedHeight', from.height, to.height],
      ['expandedHeight', from.height, to.height],
    ] as Array<[string, number, number]>) {
      const next = rescaleOptionalDimension(node[key as keyof GridLayoutNode], fromCell, toCell)
      if (next !== undefined) patch[key] = next
    }

    if (node.data && typeof node.data === 'object') {
      const data = node.data as Record<string, unknown>
      const dataPatch: Record<string, unknown> = {}
      const pairs: Array<[string, number, number]> = [
        ['collapsedWidth', from.width, to.width],
        ['expandedWidth', from.width, to.width],
        ['collapsedHeight', from.height, to.height],
        ['expandedHeight', from.height, to.height],
      ]
      for (const [key, fromCell, toCell] of pairs) {
        const next = rescaleOptionalDimension(data[key], fromCell, toCell)
        if (next !== undefined) dataPatch[key] = next
      }
      if (Object.keys(dataPatch).length > 0) patch.data = { ...data, ...dataPatch }
    }

    return {
      ...node,
      position: nextPosition,
      width: cols * to.width,
      height: rows * to.height,
      ...patch,
    } as T
  })
}

/** 像素尺寸 → 格数（UI 展示 / 输入用，至少 1 格）。 */
export function dimensionsToGridCells(
  dimensions: { width: number; height: number },
  grid: CanvasGridSize = DEFAULT_CANVAS_GRID_SIZE,
) {
  return {
    columns: pixelsToGridSteps(dimensions.width, grid.width, 1),
    rows: pixelsToGridSteps(dimensions.height, grid.height, 1),
  }
}

/**
 * 格数 → 像素尺寸（新建节点 / UI 写回用，至少 1 格）。
 * 同时接受 {columns,rows} 与 DefaultNodeSize 的 {width,height}：后者的语义在
 * 本次改造后也是「列数 / 行数」，只是字段名沿用历史配置没改。
 */
export function gridCellsToDimensions(
  cells: { columns: number; rows: number } | { width: number; height: number },
  grid: CanvasGridSize = DEFAULT_CANVAS_GRID_SIZE,
) {
  const columns = 'columns' in cells ? cells.columns : cells.width
  const rows = 'rows' in cells ? cells.rows : cells.height
  return {
    width: Math.max(1, Math.round(columns)) * grid.width,
    height: Math.max(1, Math.round(rows)) * grid.height,
  }
}

/**
 * 一组当前尺寸属于「展开」还是「折叠」记账。
 *
 * 旧实现拿 `width >= 160 && height >= 96` 这类绝对像素阈值判定展开态。格子是
 * 房间级可调的（8~200px）：同一个 6×4 格节点在 8px 格子下只有 48×32，会被误判
 * 成折叠态；200px 格子下 4×3 就有 800×600，又一律算展开——刷新后占格数就变了。
 * 两份记账本身都按格数换算，所以改为「离哪份更近就归哪份」，与 graphBuilder 的
 * 展开态口径同源。两份都没有时归折叠（当前尺寸即折叠尺寸）。
 */
export function resolveExpandedSizeBucket(
  size: { width: number; height: number },
  data: {
    expandedWidth?: number | null
    expandedHeight?: number | null
    collapsedWidth?: number | null
    collapsedHeight?: number | null
  },
): boolean {
  const distanceTo = (width: number | null | undefined, height: number | null | undefined) => {
    if (typeof width !== 'number' || !Number.isFinite(width)
      || typeof height !== 'number' || !Number.isFinite(height)) return Infinity
    return Math.abs(size.width - width) + Math.abs(size.height - height)
  }
  const expanded = distanceTo(data.expandedWidth, data.expandedHeight)
  const collapsed = distanceTo(data.collapsedWidth, data.collapsedHeight)
  return Number.isFinite(expanded) && expanded <= collapsed
}
