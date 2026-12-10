/**
 * 「按格子矩形整体平移」规则源（纯领域层，零 React / DOM / store / IO）。
 *
 * 【心智模型】画布是唯一视图，格子是它的离散坐标尺。这里处理的是**命令式**的
 * 定量平移：用户给一个格子矩形（起点格 = 左上角、终点格 = 右下角）、一个方向、
 * 一个步数，落在矩形内的节点整体同向平移 N 格。**不做碰撞检测**——只按指令平移，
 * 是否压到别的节点由用户自己看着办（面板只给一条「压到了几个」的提示）。
 *
 * 【为什么这个方案可以不做碰撞检测】所有节点位移完全相同 ⇒ 选区内部的相对位置
 * 不变 ⇒ 选区内部永远不会产生新重叠。唯一可能的碰撞是「压到选区之外的节点」，
 * 那是用户可见、可收拾、也能一步撤销的。
 *
 * 硬契约：
 *  - 命中口径恒为**完全包含**：节点格矩形必须整个落在区域里。只蹭到一角的宽节点
 *    不参与平移（否则一个 12×10 的容器蹭到一个角就被整块拖走，完全不可预期）。
 *  - 方向只有上 / 下 / 左 / 右四档，步数恒为整数格，单次上限 MAX_CELL_REGION_SHIFT_STEPS。
 *  - **越界一律拒绝，不静默截断**：向左 / 向上会撞世界原点硬边界（坐标全局 ≥ 0）。
 *    可移格数不足时整条命令被拒（rejection='out-of-bounds'），并把 maxSteps 回给 UI
 *    提示「最多只能平移 N 格」。绝不逐节点各自钳到 0——那会破坏「同向同量」这个
 *    唯一保证，在选区内部造出重叠。向右 / 向下画布无边界，恒不越界。
 *  - 平移是**纯平移**：新坐标 = 原坐标 ± 步数 × 该房间自己的格子尺寸，不做任何吸附。
 *    节点的格矩形只用于「是否落在区域内」的判定与提示用的重叠计数。
 *  - 纯函数：不碰 store / DOM / 落盘，输出只含「受影响 id + 新位置」，由调用层
 *    用展开语法透传其它字段；可 esbuild 打包真跑。
 */
import { pixelsToGridSteps, type CanvasGridSize } from './canvasGrid.ts'

/** 单次平移的步数上限：防止手滑把一大片节点甩到很远（一歩 undo 之外的第二道闸）。 */
export const MAX_CELL_REGION_SHIFT_STEPS = 20

export type CellRegionShiftDirection = 'up' | 'down' | 'left' | 'right'

export const CELL_REGION_SHIFT_DIRECTIONS: readonly CellRegionShiftDirection[] = ['up', 'down', 'left', 'right']

/** 格子矩形区域：起点格（左上角）与终止格（右下角）都是**闭区间**。 */
export interface CellRegion {
  startCol: number
  startRow: number
  endCol: number
  endRow: number
}

/** 节点占的格矩形（半开区间：col..col+columns、row..row+rows）。 */
export interface CellRect {
  col: number
  row: number
  columns: number
  rows: number
}

export interface CellRegionShiftNodeLike {
  id: string
  position: { x: number; y: number }
  width?: number | null
  height?: number | null
  measured?: { width?: number; height?: number } | null
  initialWidth?: number | null
  initialHeight?: number | null
}

/**
 * 拒绝原因。`'read-only'` 不是规划器产出的，而是画布只读写闸门在调用层拦下时
 * 填进来的；放在同一个联合里是为了让面板只需要判 ok，不需要额外判只读。
 */
export type CellRegionShiftRejection =
  | 'invalid-region'
  | 'invalid-direction'
  | 'invalid-steps'
  | 'empty-selection'
  | 'out-of-bounds'
  | 'read-only'

export interface CellRegionShiftPlan {
  /** 指令是否可执行；false 时 positions 为空、steps 恒为 0 */
  ok: boolean
  rejection?: CellRegionShiftRejection
  /** 归一化后的请求步数（非法时为 0） */
  requestedSteps: number
  /** 边界允许的最大步数：只有上 / 左会被原点硬边界限制，下 / 右恒等于 requestedSteps */
  maxSteps: number
  /** 实际将平移的格数（ok=false 时恒为 0） */
  steps: number
  /** 命中「完全包含在区域内」的节点 id，按输入顺序稳定 */
  affectedIds: string[]
  /** id → 平移后的像素位置；只有 ok=true 时非空，且只含受影响节点 */
  positions: Map<string, { x: number; y: number }>
  /** 平移后会被压到的**区域外**节点数量：只用于提示，绝不阻止执行 */
  outsideOverlapCount: number
}

function toCellIndex(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  // 世界原点是硬边界：格子编号全局不得为负。
  return Math.max(0, Math.round(value))
}

/**
 * 区域归一化：脏值整条丢弃（返回 null），起止颠倒自动交换，负数钳到 0，就近取整。
 * 交换而不是拒绝，是因为「起点 / 终点」只是描述矩形的两个角，顺序不该有语义。
 */
export function normalizeCellRegion(raw: unknown): CellRegion | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const value = raw as Record<string, unknown>
  const startCol = toCellIndex(value.startCol)
  const startRow = toCellIndex(value.startRow)
  const endCol = toCellIndex(value.endCol)
  const endRow = toCellIndex(value.endRow)
  if (startCol === null || startRow === null || endCol === null || endRow === null) return null
  return {
    startCol: Math.min(startCol, endCol),
    startRow: Math.min(startRow, endRow),
    endCol: Math.max(startCol, endCol),
    endRow: Math.max(startRow, endRow),
  }
}

/** 步数归一化：非数字 / 取整后 < 1 一律丢弃（返回 null）；超过上限夹到上限。 */
export function normalizeCellRegionShiftSteps(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null
  const rounded = Math.round(raw)
  if (rounded < 1) return null
  return Math.min(MAX_CELL_REGION_SHIFT_STEPS, rounded)
}

export function isCellRegionShiftDirection(raw: unknown): raw is CellRegionShiftDirection {
  return raw === 'up' || raw === 'down' || raw === 'left' || raw === 'right'
}

/** 节点尺寸口径与 mirrorSelection / 落盘侧一致：width → measured → initialWidth → 兜底。 */function nodePixelWidth(node: CellRegionShiftNodeLike): number {
  const candidates = [node.width, node.measured?.width, node.initialWidth]
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) return candidate
  }
  return 120
}

function nodePixelHeight(node: CellRegionShiftNodeLike): number {
  const candidates = [node.height, node.measured?.height, node.initialHeight]
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) return candidate
  }
  return 52
}

/** 像素 → 格矩形。宽高至少 1 格，与 canvasGrid 的「格数不变」换算同口径。 */
export function nodeCellRect(node: CellRegionShiftNodeLike, grid: CanvasGridSize): CellRect {
  return {
    col: pixelsToGridSteps(node.position.x, grid.width),
    row: pixelsToGridSteps(node.position.y, grid.height),
    columns: pixelsToGridSteps(nodePixelWidth(node), grid.width, 1),
    rows: pixelsToGridSteps(nodePixelHeight(node), grid.height, 1),
  }
}

/** 命中口径：节点格矩形必须**完全**落在区域内（闭区间比较）。 */
export function isCellRectInsideRegion(rect: CellRect, region: CellRegion): boolean {
  return rect.col >= region.startCol
    && rect.row >= region.startRow
    && rect.col + rect.columns - 1 <= region.endCol
    && rect.row + rect.rows - 1 <= region.endRow
}

function rejected(
  rejection: CellRegionShiftRejection,
  requestedSteps: number,
  maxSteps: number,
  affectedIds: string[] = [],
): CellRegionShiftPlan {
  return {
    ok: false,
    rejection,
    requestedSteps,
    maxSteps,
    steps: 0,
    affectedIds,
    positions: new Map(),
    outsideOverlapCount: 0,
  }
}

/** 轴向位移（像素）。右 / 下为正，左 / 上为负；纯平移，不吸附。 */
function shiftOffset(
  direction: CellRegionShiftDirection,
  steps: number,
  grid: CanvasGridSize,
): { dx: number; dy: number } {
  switch (direction) {
    case 'up': return { dx: 0, dy: -steps * grid.height }
    case 'down': return { dx: 0, dy: steps * grid.height }
    case 'left': return { dx: -steps * grid.width, dy: 0 }
    default: return { dx: steps * grid.width, dy: 0 }
  }
}

/**
 * 可移步数的硬边界。向左 / 向上用**像素**算下界（floor），保证平移后坐标恒 ≥ 0；
 * 向右 / 向下画布无边界，恒等于请求步数。
 */
function resolveMaxSteps(
  affected: readonly CellRegionShiftNodeLike[],
  direction: CellRegionShiftDirection,
  requestedSteps: number,
  grid: CanvasGridSize,
): number {
  if (direction === 'down' || direction === 'right') return requestedSteps
  let limit = Number.POSITIVE_INFINITY
  for (const node of affected) {
    const headroom = direction === 'up' ? node.position.y : node.position.x
    const cell = direction === 'up' ? grid.height : grid.width
    if (cell <= 0) return 0
    limit = Math.min(limit, Math.floor(headroom / cell))
  }
  return Number.isFinite(limit) ? Math.max(0, limit) : requestedSteps
}

interface RectEntry {
  id: string
  rect: CellRect
}

/** 按「完全包含」把节点分成命中 / 区域外两组；区域非法时两组都为空。 */
function partitionByRegion(
  nodes: readonly CellRegionShiftNodeLike[],
  grid: CanvasGridSize,
  region: CellRegion,
): { affected: CellRegionShiftNodeLike[]; outside: RectEntry[] } {
  const affected: CellRegionShiftNodeLike[] = []
  const outside: RectEntry[] = []
  for (const node of nodes) {
    const rect = nodeCellRect(node, grid)
    if (isCellRectInsideRegion(rect, region)) affected.push(node)
    else outside.push({ id: node.id, rect })
  }
  return { affected, outside }
}

/**
 * 只做命中判定（预览辅助用）：返回完全落在区域内的节点 id，顺序与输入一致。
 * 区域非法 / 没有命中时返回空数组，绝不抛。
 */
export function collectNodesInsideRegion(
  nodes: readonly CellRegionShiftNodeLike[],
  grid: CanvasGridSize,
  rawRegion: unknown,
): string[] {
  const region = normalizeCellRegion(rawRegion)
  if (!region) return []
  return partitionByRegion(nodes, grid, region).affected.map((node) => node.id)
}

/**
 * 平移后会被压到的**区域外**节点数量（只提示，不阻止）。
 * 按行分桶避免 O(受影响 × 区域外) 的全量两两比较；同一节点跨多行时用 Set 去重。
 */
function countOutsideOverlaps(moved: readonly RectEntry[], outside: readonly RectEntry[]): number {
  if (moved.length === 0 || outside.length === 0) return 0
  const byRow = new Map<number, RectEntry[]>()
  for (const entry of outside) {
    for (let row = entry.rect.row; row < entry.rect.row + entry.rect.rows; row += 1) {
      const bucket = byRow.get(row)
      if (bucket) bucket.push(entry)
      else byRow.set(row, [entry])
    }
  }
  const hit = new Set<string>()
  for (const entry of moved) {
    for (let row = entry.rect.row; row < entry.rect.row + entry.rect.rows; row += 1) {
      const bucket = byRow.get(row)
      if (!bucket) continue
      for (const other of bucket) {
        if (other.id === entry.id) continue
        const a = entry.rect
        const b = other.rect
        if (a.col < b.col + b.columns && b.col < a.col + a.columns) hit.add(other.id)
      }
    }
  }
  return hit.size
}

/**
 * 规划一次「按格子矩形整体平移」。只读：不碰 store / DOM / 落盘。
 *
 * 拒绝顺序固定：区域 → 方向 → 步数 → 命中为空 → 越界。
 * 越界被拒时 affectedIds 仍然回填，UI 才能提示「命中 N 个，但最多只能平移 K 格」。
 */
export function planCellRegionShift(
  nodes: readonly CellRegionShiftNodeLike[],
  grid: CanvasGridSize,
  rawRegion: unknown,
  rawDirection: unknown,
  rawSteps: unknown,
): CellRegionShiftPlan {
  const region = normalizeCellRegion(rawRegion)
  if (!region) return rejected('invalid-region', 0, 0)
  if (!isCellRegionShiftDirection(rawDirection)) return rejected('invalid-direction', 0, 0)
  const steps = normalizeCellRegionShiftSteps(rawSteps)
  if (steps === null) return rejected('invalid-steps', 0, 0)

  const { affected, outside } = partitionByRegion(nodes, grid, region)

  const affectedIds = affected.map((node) => node.id)
  if (affected.length === 0) return rejected('empty-selection', steps, steps)

  const maxSteps = resolveMaxSteps(affected, rawDirection, steps, grid)
  if (maxSteps < steps) return rejected('out-of-bounds', steps, maxSteps, affectedIds)

  const { dx, dy } = shiftOffset(rawDirection, steps, grid)
  const positions = new Map<string, { x: number; y: number }>()
  const moved: RectEntry[] = []
  for (const node of affected) {
    const position = { x: node.position.x + dx, y: node.position.y + dy }
    positions.set(node.id, position)
    moved.push({
      id: node.id,
      rect: nodeCellRect({ ...node, position }, grid),
    })
  }

  return {
    ok: true,
    requestedSteps: steps,
    maxSteps,
    steps,
    affectedIds,
    positions,
    outsideOverlapCount: countOutsideOverlaps(moved, outside),
  }
}
