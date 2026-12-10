/**
 * 画布设置 ·「区域平移」：按格子矩形把区域内的节点整体同向定量平移 N 格。
 *
 * 命令式（选坐标 → 执行 → 一步 undo），**不做碰撞检测**：同向同量 ⇒ 选区内部相对位置
 * 不变、不会产生新重叠；唯一可能的碰撞是压到区域外的节点，这里只给一条提示。
 *
 * 命中口径恒为「完全包含」，越界一律拒绝并告知最多可移格数（绝不静默截断，
 * 更不能逐节点各自钳到 0——那会破坏同向同量，在选区内部造出重叠）。
 *
 * 【2026-12-10 交互修订】
 *  - 坐标不再手输数字：画布标尺是「列字母 / 行数字」，让用户做 A→0、5→4 的换算既
 *    难用又容易填错。四个坐标一律改成下拉，**选项标签直接复用 canvasRuler 的
 *    formatColumnLabel / formatRowLabel**（标尺真源），用户看到的就是标尺上的字。
 *  - 初始状态四个坐标与格数都为空 ⇒ 区域非法 ⇒ 「执行平移」置灰；只有规划器判定
 *    可执行（plan.ok）且画布非只读时才亮起，被拒绝的原因写在预览行里。
 *  - 「执行平移」先弹确认弹窗，用人话复述这次动作（区域 / 命中数 / 方向 / 格数 /
 *    会不会压到区域外节点 / 一步撤销），确认后才真正写库。
 *  - 「取消平移」把所有输入恢复初始空态，执行按钮随之重新置灰。
 */
import { memo, useCallback, useEffect, useMemo, useState } from 'react'
import { useGraphContext } from '@/contexts/GraphContext'
import { useGraphStore, useGraphStoreApi } from '@/stores/graphStore'
import { useActiveCanvasReadOnly } from '@/stores/canvasReadOnlyStore'
import { useActiveRoomGrid } from '@/hooks/useActiveRoomGrid'
import { useConfirmStore } from '@/shared/ui/ConfirmModal/confirmStore'
import { formatColumnLabel, formatRowLabel } from '@/domain/graph/canvasRuler'
import {
  CELL_REGION_SHIFT_DIRECTIONS,
  MAX_CELL_REGION_SHIFT_STEPS,
  nodeCellRect,
  normalizeCellRegion,
  normalizeCellRegionShiftSteps,
  type CellRegion,
  type CellRegionShiftDirection,
  type CellRegionShiftPlan,
  type CellRegionShiftRejection,
} from '@/domain/graph/cellRegionShift'
import { publishCellRegionShiftDraft } from '@/stores/cellRegionShiftPreviewStore'

const ROW = 'flex items-center gap-2'
const ROW_LABEL = 'tm-label w-[56px] shrink-0'
const SELECT_CLASS = 'min-w-0 flex-1 tm-select'

/** 下拉至少给这么多格，空白画布也能选到远处；再按内容最大边界 + 余量动态扩展。 */
const MIN_AXIS_OPTIONS = 30
const AXIS_OPTION_MARGIN = 20
/** 防御性上限：极端房间不会生成上万个 option。 */
const MAX_AXIS_OPTIONS = 2000

const DIRECTION_LABEL: Record<CellRegionShiftDirection, string> = {
  up: '上',
  down: '下',
  left: '左',
  right: '右',
}

const REJECTION_TEXT: Record<CellRegionShiftRejection, string> = {
  'invalid-region': '请选择起点格与终点格',
  'invalid-direction': '方向无效',
  'invalid-steps': `请选择平移格数（1–${MAX_CELL_REGION_SHIFT_STEPS}）`,
  'empty-selection': '区域内没有完全包含的节点',
  'out-of-bounds': '超出上 / 左边界',
  'read-only': '画布只读中 · 回到 100% 后可执行',
}

/** 空输入必须变成 NaN：Number('') = 0 会被当成合法的第 0 格。 */
function parseCellIndex(raw: string): number {
  const trimmed = raw.trim()
  if (!trimmed) return Number.NaN
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? parsed : Number.NaN
}

/** 下拉值 → 用于「选项必须包含当前值」的索引；空 / 脏值返回 -1。 */
function optionIndex(raw: string): number {
  const parsed = parseCellIndex(raw)
  return Number.isFinite(parsed) ? Math.max(0, Math.round(parsed)) : -1
}

/** 区域的人话描述：与标尺标签同源（列字母 + 行数字）。 */
function describeRegion(region: CellRegion): string {
  const start = `${formatColumnLabel(region.startCol)}${formatRowLabel(region.startRow)}`
  const end = `${formatColumnLabel(region.endCol)}${formatRowLabel(region.endRow)}`
  return `列 ${formatColumnLabel(region.startCol)}~${formatColumnLabel(region.endCol)}`
    + ` × 行 ${formatRowLabel(region.startRow)}~${formatRowLabel(region.endRow)}`
    + `（${start} ~ ${end}）`
}

function describePlan(plan: CellRegionShiftPlan, direction: CellRegionShiftDirection): string {
  if (plan.ok) {
    const base = `命中 ${plan.affectedIds.length} 个节点，将向${DIRECTION_LABEL[direction]}平移 ${plan.steps} 格`
    return plan.outsideOverlapCount > 0
      ? `${base} · 会压到 ${plan.outsideOverlapCount} 个区域外节点`
      : base
  }
  if (plan.rejection === 'out-of-bounds') {
    return `命中 ${plan.affectedIds.length} 个节点，但最多只能平移 ${plan.maxSteps} 格（已到上 / 左边界）`
  }
  return REJECTION_TEXT[plan.rejection ?? 'invalid-region']
}

/** 确认弹窗正文：把这次动作完整复述一遍，用户点确定前不需要回头看表单。 */
function buildConfirmMessage(
  plan: CellRegionShiftPlan,
  region: CellRegion,
  direction: CellRegionShiftDirection,
): string {
  const parts = [
    `区域：${describeRegion(region)}`,
    `动作：区域内完全包含的 ${plan.affectedIds.length} 个节点整体向${DIRECTION_LABEL[direction]}平移 ${plan.steps} 格`,
    plan.outsideOverlapCount > 0
      ? `不做碰撞检测：预计会压到 ${plan.outsideOverlapCount} 个区域外节点（只提示，不阻止）`
      : '不做碰撞检测：预计不会压到区域外节点',
    '整批为一步撤销，执行后可随时 Ctrl+Z 回退',
  ]
  return `${parts.join('；')}。`
}

/**
 * 生成一条轴的下拉选项。超出防御性上限时仍会把**当前已选值**补进去 ——
 * 否则 select 找不到自己的 value，选中项会直接显示成空白。
 */
function buildAxisOptions(
  lastIndex: number,
  required: readonly number[],
  format: (index: number) => string,
): Array<{ value: string; label: string }> {
  const count = Math.min(MAX_AXIS_OPTIONS, Math.max(MIN_AXIS_OPTIONS, lastIndex + 1))
  const indices = new Set<number>()
  for (let index = 0; index < count; index += 1) indices.add(index)
  for (const index of required) {
    if (index >= 0) indices.add(index)
  }
  return [...indices].sort((a, b) => a - b).map((index) => ({
    value: String(index),
    label: format(index),
  }))
}

export default memo(function CanvasCellShiftSettings({ tabId }: { tabId: string }) {
  const graph = useGraphContext()
  const graphStoreApi = useGraphStoreApi()
  const grid = useActiveRoomGrid()
  const readOnly = useActiveCanvasReadOnly()
  const nodes = useGraphStore((state) => state.nodes)
  const selectedNodeIds = useGraphStore((state) => state.selectedNodeIds)

  // 初始一律空：没有任何输入 ⇒ 区域非法 ⇒ 执行按钮置灰。
  const [startCol, setStartCol] = useState('')
  const [startRow, setStartRow] = useState('')
  const [endCol, setEndCol] = useState('')
  const [endRow, setEndRow] = useState('')
  const [direction, setDirection] = useState<CellRegionShiftDirection>('right')
  const [stepsDraft, setStepsDraft] = useState('')
  const [status, setStatus] = useState('')

  const rawStartCol = parseCellIndex(startCol)
  const rawStartRow = parseCellIndex(startRow)
  const rawEndCol = parseCellIndex(endCol)
  const rawEndRow = parseCellIndex(endRow)

  const region = useMemo(() => normalizeCellRegion({
    startCol: rawStartCol,
    startRow: rawStartRow,
    endCol: rawEndCol,
    endRow: rawEndRow,
  }), [rawStartCol, rawStartRow, rawEndCol, rawEndRow])

  /** 起止填反了（normalize 会自动交换）：明确告知，不静默纠正。 */
  const swapped = !!region && (region.startCol !== rawStartCol || region.startRow !== rawStartRow
    || region.endCol !== rawEndCol || region.endRow !== rawEndRow)

  const steps = normalizeCellRegionShiftSteps(parseCellIndex(stepsDraft)) ?? 0

  // 下拉选项范围：内容最大格边界 + 余量，且必须包含当前已选值（否则选中项会消失）。
  const contentLastCol = useMemo(() => {
    let last = 0
    for (const node of nodes) {
      const rect = nodeCellRect(node, grid)
      last = Math.max(last, rect.col + rect.columns - 1)
    }
    return last + AXIS_OPTION_MARGIN
  }, [nodes, grid])
  const contentLastRow = useMemo(() => {
    let last = 0
    for (const node of nodes) {
      const rect = nodeCellRect(node, grid)
      last = Math.max(last, rect.row + rect.rows - 1)
    }
    return last + AXIS_OPTION_MARGIN
  }, [nodes, grid])

  const columnOptions = useMemo(
    () => buildAxisOptions(
      contentLastCol,
      [optionIndex(startCol), optionIndex(endCol)],
      formatColumnLabel,
    ),
    [contentLastCol, startCol, endCol],
  )
  const rowOptions = useMemo(
    () => buildAxisOptions(
      contentLastRow,
      [optionIndex(startRow), optionIndex(endRow)],
      formatRowLabel,
    ),
    [contentLastRow, startRow, endRow],
  )
  const stepOptions = useMemo(
    () => Array.from({ length: MAX_CELL_REGION_SHIFT_STEPS }, (_, index) => ({
      value: String(index + 1),
      label: `${index + 1} 格`,
    })),
    [],
  )

  // nodes 只作为「节点位置 / 数量变了要重算预览」的刷新键：拖动节点时命中集合会变，
  // 预览若停在旧位置会直接误导人。
  const plan = useMemo(() => {
    if (!nodes || !region || steps < 1) return null
    return graph.previewCellRegionShift(region, direction, steps)
  }, [graph, nodes, region, direction, steps])

  // 预览草稿发布给画布预览层（区域框 + 目标位置虚影）；卸载时收起。
  useEffect(() => {
    if (!region || steps < 1) {
      publishCellRegionShiftDraft(null)
      return
    }
    publishCellRegionShiftDraft({ tabId, region, direction, steps })
    return () => { publishCellRegionShiftDraft(null) }
  }, [tabId, region, direction, steps])

  /** 只有规划器判定可执行、且画布可写时才允许点执行。 */
  const canApply = !readOnly && !!plan && plan.ok

  const fillFromSelection = useCallback(() => {
    const ids = new Set(selectedNodeIds)
    const picked = graphStoreApi.getState().nodes.filter((node) => ids.has(node.id))
    if (picked.length === 0) {
      setStatus('当前没有选中节点')
      return
    }
    let minCol = Number.POSITIVE_INFINITY
    let minRow = Number.POSITIVE_INFINITY
    let maxCol = Number.NEGATIVE_INFINITY
    let maxRow = Number.NEGATIVE_INFINITY
    for (const node of picked) {
      const rect = nodeCellRect(node, grid)
      minCol = Math.min(minCol, rect.col)
      minRow = Math.min(minRow, rect.row)
      maxCol = Math.max(maxCol, rect.col + rect.columns - 1)
      maxRow = Math.max(maxRow, rect.row + rect.rows - 1)
    }
    setStartCol(String(minCol))
    setStartRow(String(minRow))
    setEndCol(String(maxCol))
    setEndRow(String(maxRow))
    setStatus(`已按选中节点填入：${describeRegion({
      startCol: minCol,
      startRow: minRow,
      endCol: maxCol,
      endRow: maxRow,
    })}`)
  }, [selectedNodeIds, graphStoreApi, grid])

  const markHitNodes = useCallback(() => {
    if (!region) return
    const count = graph.selectNodesInsideCellRegion(region)
    setStatus(count > 0 ? `已在画布上选中 ${count} 个命中节点` : REJECTION_TEXT['empty-selection'])
  }, [graph, region])

  /** 取消平移：所有输入回到初始空态 ⇒ 区域非法 ⇒ 执行按钮重新置灰。 */
  const reset = useCallback(() => {
    setStartCol('')
    setStartRow('')
    setEndCol('')
    setEndRow('')
    setDirection('right')
    setStepsDraft('')
    setStatus('')
  }, [])

  const apply = useCallback(async () => {
    if (!region || steps < 1) return
    // 二次规划：确认弹窗里展示的数字必须来自点击这一刻的真实状态。
    const current = graph.previewCellRegionShift(region, direction, steps)
    if (!current.ok) {
      setStatus(describePlan(current, direction))
      return
    }
    const confirmed = await useConfirmStore.getState().open({
      title: '确认执行区域平移',
      message: buildConfirmMessage(current, region, direction),
      confirmText: '执行平移',
      cancelText: '取消',
      confirmVariant: 'default',
    })
    if (!confirmed) {
      setStatus('已取消，未做任何改动')
      return
    }
    const result = await graph.shiftNodesInCellRegion(region, direction, steps)
    if (!result.ok) {
      setStatus(describePlan(result, direction))
      return
    }
    const base = `已向${DIRECTION_LABEL[direction]}平移 ${result.affectedIds.length} 个节点 ${result.steps} 格`
    setStatus(result.outsideOverlapCount > 0
      ? `${base} · 压到 ${result.outsideOverlapCount} 个区域外节点（可撤销）`
      : base)
  }, [graph, region, direction, steps])

  const previewText = !region
    ? REJECTION_TEXT['invalid-region']
    : steps < 1
      ? REJECTION_TEXT['invalid-steps']
      : plan
        ? describePlan(plan, direction)
        : ''

  return (
    <div data-tm-canvas-cell-shift-settings="" className="flex flex-col gap-2">
      <div className={ROW}>
        <span className={ROW_LABEL}>起点格</span>
        <select
          aria-label="起点列"
          data-tm-canvas-cell-shift-start-col=""
          value={startCol}
          onChange={(event) => setStartCol(event.target.value)}
          className={SELECT_CLASS}
        >
          <option value="">列…</option>
          {columnOptions.map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
        <select
          aria-label="起点行"
          data-tm-canvas-cell-shift-start-row=""
          value={startRow}
          onChange={(event) => setStartRow(event.target.value)}
          className={SELECT_CLASS}
        >
          <option value="">行…</option>
          {rowOptions.map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
      </div>

      <div className={ROW}>
        <span className={ROW_LABEL}>终点格</span>
        <select
          aria-label="终点列"
          data-tm-canvas-cell-shift-end-col=""
          value={endCol}
          onChange={(event) => setEndCol(event.target.value)}
          className={SELECT_CLASS}
        >
          <option value="">列…</option>
          {columnOptions.map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
        <select
          aria-label="终点行"
          data-tm-canvas-cell-shift-end-row=""
          value={endRow}
          onChange={(event) => setEndRow(event.target.value)}
          className={SELECT_CLASS}
        >
          <option value="">行…</option>
          {rowOptions.map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
      </div>

      <button
        type="button"
        data-tm-canvas-cell-shift-fill-from-selection=""
        onClick={fillFromSelection}
        className="tm-btn"
      >
        从选中节点填入
      </button>

      <div className={ROW}>
        <span className={ROW_LABEL}>方向</span>
        <div className="flex min-w-0 flex-1 gap-1">
          {CELL_REGION_SHIFT_DIRECTIONS.map((item) => (
            <button
              key={item}
              type="button"
              data-tm-canvas-cell-shift-direction={item}
              aria-pressed={direction === item}
              onClick={() => setDirection(item)}
              className={direction === item ? 'tm-btn tm-btn--active flex-1' : 'tm-btn flex-1'}
            >
              {DIRECTION_LABEL[item]}
            </button>
          ))}
        </div>
      </div>

      <div className={ROW}>
        <span className={ROW_LABEL}>格数</span>
        <select
          aria-label="平移格数"
          data-tm-canvas-cell-shift-steps=""
          value={stepsDraft}
          onChange={(event) => setStepsDraft(event.target.value)}
          className={SELECT_CLASS}
        >
          <option value="">请选择…</option>
          {stepOptions.map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
      </div>

      <button
        type="button"
        data-tm-canvas-cell-shift-mark=""
        disabled={!region}
        onClick={markHitNodes}
        className="tm-btn"
      >
        标出命中节点
      </button>

      <div className="flex gap-1">
        <button
          type="button"
          data-tm-canvas-cell-shift-cancel=""
          onClick={reset}
          className="tm-btn flex-1"
        >
          取消平移
        </button>
        <button
          type="button"
          data-tm-canvas-cell-shift-apply=""
          disabled={!canApply}
          onClick={() => void apply()}
          className="tm-btn tm-btn--primary flex-1"
        >
          执行平移
        </button>
      </div>

      <div data-tm-canvas-cell-shift-preview-text="" className="tm-hint">
        {previewText}
      </div>
      {swapped && (
        <div data-tm-canvas-cell-shift-swapped="" className="tm-hint">
          起点与终点填反了，已按左上角 / 右下角自动对调。
        </div>
      )}
      <div data-tm-canvas-cell-shift-status="" className="tm-hint">
        {status}
      </div>
      <div className="tm-hint">
        命中口径：节点必须完全落在区域内；不做碰撞检测，压到区域外节点只提示不阻止；整批为一步撤销。
      </div>
    </div>
  )
})
