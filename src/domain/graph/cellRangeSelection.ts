/**
 * 「表格式格区域多选」规则源（纯领域层，零 React / DOM / IO）。
 *
 * 【心智模型 2026-12-11】画布的格子就是离散坐标尺，多选的**唯一真源**是
 * 一组整格矩形 `CellRange[]`（anchor + focus），节点选中集合只是它的派生物。
 * 手势层不再有「空白起手 / 节点起手 / 点击 / 拖拽 / panMode」等分支：
 * 所有 Shift / Ctrl / 方向键输入先归一成一个格坐标，再进同一个状态机。
 *
 * 硬契约：
 *  - 一次按下 = 一个新范围的起点（anchor），拖动只改 focus，anchor 恒不动，
 *    因此选区可以往回缩；边界恒吸附格线（格索引是闭区间）。
 *  - Shift = 替换式范围（清掉旧范围），Ctrl/⌘ = 追加一个独立范围（多 region）。
 *  - 命中口径恒为**完全包含**，与 cellRegionShift / nodeGroups 同口径：
 *    节点格矩形必须整个落在某个 region 里，蹭到一角不算。
 *  - 世界原点是硬边界：格索引恒 ≥ 0，负坐标 / 脏值一律钳到 0。
 *  - 纯函数：只输出状态与派生数据，由调用层负责写 store / 渲染。
 */
import {
  collectNodesInsideRegion,
  normalizeCellRegion,
  type CellRegion,
  type CellRegionShiftNodeLike,
} from './cellRegionShift.ts'
import type { CanvasGridSize } from './canvasGrid.ts'

export interface CellPoint {
  col: number
  row: number
}

/** 一次范围选择：anchor 是按下那一格，focus 是当前鼠标/键盘所在那一格。 */
export interface CellRange {
  anchor: CellPoint
  focus: CellPoint
}

export interface CellRangeSelectionState {
  tabId: string
  ranges: CellRange[]
  /** 正在被拖动（或键盘扩展）的 range 下标；-1 = 无 */
  activeIndex: number
  dragging: boolean
}

export type CellRangeSelectionAction =
  | { kind: 'begin'; cell: CellPoint; additive: boolean }
  | { kind: 'extend'; cell: CellPoint }
  | { kind: 'nudge'; dCol: number; dRow: number }
  | { kind: 'end' }
  | { kind: 'dismiss' }

export interface CellPixelRect {
  x: number
  y: number
  width: number
  height: number
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function samePoint(a: CellPoint, b: CellPoint): boolean {
  return a.col === b.col && a.row === b.row
}

/** 格坐标归一化：脏值整条丢弃（返回 null），负数钳到原点，就近取整。 */
export function normalizeCellPoint(raw: unknown): CellPoint | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const value = raw as Record<string, unknown>
  const col = finiteOr(value.col, Number.NaN)
  const row = finiteOr(value.row, Number.NaN)
  if (!Number.isFinite(col) || !Number.isFinite(row)) return null
  return {
    col: Math.max(0, Math.round(col)),
    row: Math.max(0, Math.round(row)),
  }
}

/**
 * 世界像素 → 格坐标。用 floor 而不是 round：格子是半开区间
 * [col*width, (col+1)*width)，只有「鼠标已进入这一格」才把它纳入选区，
 * 这样选区边界永远贴合格线（表格语义）。
 */
export function flowPointToCell(point: { x: number; y: number }, grid: CanvasGridSize): CellPoint {
  const width = grid.width > 0 ? grid.width : 1
  const height = grid.height > 0 ? grid.height : 1
  return {
    col: Math.max(0, Math.floor(finiteOr(point?.x, 0) / width)),
    row: Math.max(0, Math.floor(finiteOr(point?.y, 0) / height)),
  }
}

export function emptyCellRangeSelection(tabId: string): CellRangeSelectionState {
  return { tabId, ranges: [], activeIndex: -1, dragging: false }
}

/**
 * 唯一状态机。所有输入（pointerdown / pointermove / 方向键 / Esc / pointerup）
 * 都走这里，输出同一个 state，手势层不存在第二套多选逻辑。
 */
export function planCellRangeSelection(
  state: CellRangeSelectionState,
  action: CellRangeSelectionAction,
): CellRangeSelectionState {
  switch (action.kind) {
    case 'begin': {
      const cell = normalizeCellPoint(action.cell)
      if (!cell) return state
      const range: CellRange = { anchor: cell, focus: cell }
      const ranges = action.additive ? [...state.ranges, range] : [range]
      return { ...state, ranges, activeIndex: ranges.length - 1, dragging: true }
    }
    case 'extend': {
      if (!state.dragging || state.activeIndex < 0) return state
      const cell = normalizeCellPoint(action.cell)
      if (!cell) return state
      const current = state.ranges[state.activeIndex]
      if (!current || samePoint(current.focus, cell)) return state
      const ranges = state.ranges.slice()
      ranges[state.activeIndex] = { anchor: current.anchor, focus: cell }
      return { ...state, ranges }
    }
    case 'nudge': {
      const current = state.ranges[state.activeIndex]
      if (!current) return state
      const focus: CellPoint = {
        col: Math.max(0, current.focus.col + Math.round(finiteOr(action.dCol, 0))),
        row: Math.max(0, current.focus.row + Math.round(finiteOr(action.dRow, 0))),
      }
      if (samePoint(current.focus, focus)) return state
      const ranges = state.ranges.slice()
      ranges[state.activeIndex] = { anchor: current.anchor, focus }
      return { ...state, ranges }
    }
    case 'end':
      return state.dragging ? { ...state, dragging: false } : state
    case 'dismiss':
      return emptyCellRangeSelection(state.tabId)
    default:
      return state
  }
}

/** 起止颠倒自动交换，输出闭区间整格矩形。 */
export function cellRangeToRegion(range: CellRange): CellRegion {
  return normalizeCellRegion({
    startCol: range.anchor.col,
    startRow: range.anchor.row,
    endCol: range.focus.col,
    endRow: range.focus.row,
  }) ?? {
    startCol: 0, startRow: 0, endCol: 0, endRow: 0,
  }
}

export function cellRangeSelectionRegions(state: CellRangeSelectionState | null): CellRegion[] {
  if (!state || state.ranges.length === 0) return []
  return state.ranges.map(cellRangeToRegion)
}

/** region 集合的稳定签名：只有它变了才允许重算选中集合 / 重绘选区。 */
export function cellRangeSelectionSignature(state: CellRangeSelectionState | null): string {
  if (!state) return ''
  return cellRangeSelectionRegions(state)
    .map((r) => `${r.startCol},${r.startRow},${r.endCol},${r.endRow}`)
    .join('|')
}

/** 多 region 取并集，输出顺序与 nodes 一致（完全包含口径）。 */
export function collectNodesInsideCellRanges(
  nodes: readonly CellRegionShiftNodeLike[],
  grid: CanvasGridSize,
  regions: readonly CellRegion[],
): string[] {
  if (regions.length === 0) return []
  const hit = new Set<string>()
  for (const region of regions) {
    for (const id of collectNodesInsideRegion(nodes, grid, region)) hit.add(id)
  }
  if (hit.size === 0) return []
  return nodes.filter((node) => hit.has(node.id)).map((node) => node.id)
}

/** 闭区间格矩形 → 世界像素矩形：边界恒落在格线上。 */
export function cellRegionsToPixelRects(
  regions: readonly CellRegion[],
  grid: CanvasGridSize,
): CellPixelRect[] {
  return regions.map((region) => ({
    x: region.startCol * grid.width,
    y: region.startRow * grid.height,
    width: (region.endCol - region.startCol + 1) * grid.width,
    height: (region.endRow - region.startRow + 1) * grid.height,
  }))
}

/** 右键菜单用：落点格是否落在任一选区里（决定走多选菜单还是空白菜单）。 */
export function isCellPointInsideRegions(point: CellPoint, regions: readonly CellRegion[]): boolean {
  return regions.some((region) =>
    point.col >= region.startCol && point.col <= region.endCol
    && point.row >= region.startRow && point.row <= region.endRow)
}
