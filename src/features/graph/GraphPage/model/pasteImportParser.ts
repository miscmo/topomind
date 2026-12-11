/**
 * 粘贴文本导入：把「从在线表格复制出来的 TSV 纯文本」尽力还原成稀疏单元格表。
 *
 * 背景：腾讯文档 / Excel 的复制结果只有 text/plain，合并单元格造成的空列会被吃掉
 * （例如原表 C/D/E 列的「堆排序 归并排序 希尔排序」复制后顶到 A/B/C），所以列位
 * 只保留了两件可信信息：① 行内连续 Tab 造成的空单元格，② 行的先后顺序。
 * 本模块在这两件信息之上做一次**可关闭、可标注**的结构推断，绝不假装精确还原：
 *  - 「分类行」= 行首是短分类词且后面跟着若干叶子（如「排序 比较 冒泡排序 …」）；
 *  - 紧随其后的「延续行」若没有可信的 Tab 空位，就整体右移 N 列，补回被吃掉的
 *    大类 / 子类列（N 默认 2）。推断过的单元格带 inferred 标记，UI 里高亮提示；
 *  - 行内本来就带空单元格 ⇒ Tab 结构可信，一律不推断。
 *
 * 用户随时可以在弹窗里改源文本（给行首补一个 Tab 就能修正一列），这是本设计里
 * 最主要的校正手段，因此解析器刻意保持简单、可预测、零依赖。
 *
 * 纯领域层：零 React / DOM / IO，可被 Node 直跑验证。
 *
 * 【2026-12-10】单元格占格不再写死：调用方（导入预览面板）可传入全局默认占格，
 * 由 domain/graph/pasteImportNodeSize 归一化；预览与落盘共用同一份 plan。
 */
import { PASTE_IMPORT_DEFAULT_CELLS, resolvePasteImportNodeSize } from '../../../../domain/graph/pasteImportNodeSize'

export interface PastedTableCell {
  text: string
  /** 逻辑行号（从 0 起），空行也占行号，保证与原表行序一致 */
  row: number
  /** 逻辑列号（从 0 起） */
  col: number
  /** 该行的前导分类列是推断补齐的，不是原始 Tab 信息 */
  inferred: boolean
  /** 文本偏长，节点标题可能显示不下，导入后建议挂节点正文 */
  longText: boolean
}

export interface PasteImportPlan {
  cells: PastedTableCell[]
  rows: number
  cols: number
  warnings: string[]
  /** 单个表格单元格占的格数（列 / 行）；导入时按房间 grid 换算成像素 */
  cellColumns: number
  cellRows: number
}

export interface PasteImportParseOptions {
  /** 是否尽力补齐被吃掉的前导分类列，默认 true */
  padCategoryColumns?: boolean
  /** 单个单元格占的列数 / 行数；非法值由 pasteImportNodeSize 回落全局默认（4×2） */
  cellColumns?: number
  cellRows?: number
  /** 补齐的列数，默认 2（大类 + 子类） */
  categoryColumnCount?: number
  /** 超过该字数视为长文本，默认 12 */
  longTextThreshold?: number
}

/** 缺省单元格占格（4 列 × 2 行，30×24 房间下即 120×48）。常量保留给既有验收脚本。 */
export const PASTE_IMPORT_CELL_COLUMNS = PASTE_IMPORT_DEFAULT_CELLS.columns
export const PASTE_IMPORT_CELL_ROWS = PASTE_IMPORT_DEFAULT_CELLS.rows

const DEFAULT_CATEGORY_COLUMN_COUNT = 2
const DEFAULT_LONG_TEXT_THRESHOLD = 12

/** 叶子知识点的典型词尾：用来区分「排序」(分类) 与「冒泡排序」(叶子)。 */
const LEAF_SUFFIX = /(排序|查找|法|问题|数|器|制法|树|式)$/

type RowKind = 'empty' | 'category' | 'continuation'

function cleanCell(raw: string): string {
  // 用转义写全角空格，避免源码里出现字符级全角空格。
  return raw.replace(/\u3000/g, ' ').replace(/[^\S\t]+/g, ' ').trim()
}

function isLeafLike(text: string): boolean {
  return text.length >= 3 && LEAF_SUFFIX.test(text)
}

/**
 * 行分类只看结构，不依赖任何领域词表：
 *  - 空行照占行号；
 *  - 独占一行的短词（动态规划 / 回溯）视为分类；
 *  - 行首短词 + 后面还有内容 ⇒ 分类行；
 *  - 其余（行首就是叶子名）⇒ 延续行。
 */
function classifyRow(cells: string[]): RowKind {
  const nonEmpty = cells.filter(Boolean)
  if (nonEmpty.length === 0) return 'empty'
  const first = cells.find(Boolean) ?? ''
  if (nonEmpty.length === 1 && first.length <= 8) return 'category'
  if (first.length <= 6 && !isLeafLike(first)) return 'category'
  return 'continuation'
}

/** 行内存在「有内容的单元格之间夹着空单元格」⇒ Tab 列位可信，不做推断。 */
function hasReliableTabGaps(cells: string[]): boolean {
  const firstNonEmpty = cells.findIndex(Boolean)
  if (firstNonEmpty < 0) return false
  let lastNonEmpty = firstNonEmpty
  for (let i = firstNonEmpty + 1; i < cells.length; i += 1) {
    if (cells[i]) lastNonEmpty = i
  }
  for (let i = firstNonEmpty; i <= lastNonEmpty; i += 1) {
    if (!cells[i]) return true
  }
  return false
}

export function parsePastedTable(text: string, options: PasteImportParseOptions = {}): PasteImportPlan {
  const pad = options.padCategoryColumns !== false
  const categoryColumns = Math.max(0, Math.round(options.categoryColumnCount ?? DEFAULT_CATEGORY_COLUMN_COUNT))
  const longTextThreshold = Math.max(1, Math.round(options.longTextThreshold ?? DEFAULT_LONG_TEXT_THRESHOLD))
  // 全局默认占格由预览面板注入；非法 / 缺省一律回落 4×2，绝不产生 0 格节点。
  const cellSize = resolvePasteImportNodeSize({
    columns: options.cellColumns ?? PASTE_IMPORT_DEFAULT_CELLS.columns,
    rows: options.cellRows ?? PASTE_IMPORT_DEFAULT_CELLS.rows,
  })

  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n')
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()
  const matrix = lines.map((line) => line.split('\t').map(cleanCell))

  const kinds = matrix.map(classifyRow)
  const inferredRows = new Set<number>()
  if (pad && categoryColumns > 0) {
    let lastCategoryRow = -1
    matrix.forEach((cells, row) => {
      if (kinds[row] === 'category') {
        lastCategoryRow = row
        return
      }
      if (kinds[row] !== 'continuation' || lastCategoryRow < 0) return
      // 前面已有空行或分类行打断，就不再算「紧随其后」。
      if (row - lastCategoryRow > 1) return
      if (hasReliableTabGaps(cells)) return
      const leadingBlanks = cells.findIndex(Boolean)
      if (leadingBlanks > 0) return
      inferredRows.add(row)
    })
  }

  const cells: PastedTableCell[] = []
  matrix.forEach((rowCells, row) => {
    const offset = inferredRows.has(row) ? categoryColumns : 0
    rowCells.forEach((value, col) => {
      if (!value) return
      cells.push({
        text: value,
        row,
        col: col + offset,
        inferred: inferredRows.has(row),
        longText: value.length > longTextThreshold,
      })
    })
  })

  const cols = cells.reduce((max, cell) => Math.max(max, cell.col + 1), 0)
  const warnings: string[] = []
  if (inferredRows.size > 0) {
    warnings.push(`已推断补齐 ${inferredRows.size} 行的前导分类列（预览中标出）；列位不对可直接给该行开头补 Tab`)
  }
  const longCount = cells.filter((cell) => cell.longText).length
  if (longCount > 0) {
    warnings.push(`${longCount} 个单元格文字较长，导入后建议用右键「添加节点正文并编辑」承载全文`)
  }
  if (matrix.length > 0 && matrix.every((row) => row.length === 1)) {
    warnings.push('未检测到 Tab 分隔，将按「每行一个节点」处理')
  }

  return {
    cells,
    rows: matrix.length,
    cols,
    warnings,
    cellColumns: cellSize.columns,
    cellRows: cellSize.rows,
  }
}

export interface PasteImportPlacement {
  text: string
  /** 相对导入原点的格数；乘房间 grid 即像素坐标 */
  colSteps: number
  rowSteps: number
  widthSteps: number
  heightSteps: number
  inferred: boolean
  longText: boolean
}

/** 预览与实际导入共用同一份格位换算，避免「预览一套、落盘另一套」。 */
export function planToGridPlacements(plan: PasteImportPlan): PasteImportPlacement[] {
  return plan.cells.map((cell) => ({
    text: cell.text,
    colSteps: cell.col * plan.cellColumns,
    rowSteps: cell.row * plan.cellRows,
    widthSteps: plan.cellColumns,
    heightSteps: plan.cellRows,
    inferred: cell.inferred,
    longText: cell.longText,
  }))
}
