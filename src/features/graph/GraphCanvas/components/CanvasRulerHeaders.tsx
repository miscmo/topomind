/**
 * 「固定左上角」模式的 Excel 风格行列标头（2026-12-09）。
 *
 * 三条独立浮层，全部挂在 CanvasScrollFrame 的 sticky 层里，因此**天然冻结**：
 *  - 顶部列标条（A/B/C…）：只吃 scrollLeft，垂直滚动时纹丝不动；
 *  - 左侧行号条（1/2/3…）：只吃 scrollTop，水平滚动时纹丝不动；
 *  - 左上角角块：纯视觉，占位不显示内容。
 * 内容区（ReactFlow）从 (行号条宽, 列标条高) 开始，节点完全不被遮挡，
 * 世界原点 (0,0) 仍恒定贴在内容区左上角 —— 标头是独立标尺，不占内容坐标。
 *
 * 设计约束：
 *  - 刻度全由 domain/graph/canvasRuler.ts 的纯函数算，组件里绝不另算一遍；
 *  - 高频数据走 useCanvasRuler 外部通道，只有本组件重渲染，画布主体零重渲染；
 *  - pointer-events: none（CSS）：纯标识，不抢滚轮 / 拖拽 / 缩放手势；
 *  - 不写盘、不吸附、不参与节点放置，也不受「显示格线」开关影响。
 */
import { memo, useMemo } from 'react'
import type { CanvasGridSize } from '../../../../domain/graph/canvasGrid'
import {
  MIN_COLUMN_LABEL_SPACING,
  MIN_ROW_LABEL_SPACING,
  computeCanvasRulerAxis,
  formatColumnLabel,
  formatRowLabel,
} from '../../../../domain/graph/canvasRuler'
import { TM_UI } from '../../../../shared/ui/controlStyles'
import { useCanvasRuler } from '../model/canvasRulerRuntime'
import { cellRangeSelectionRegions } from '../../../../domain/graph/cellRangeSelection'
import { useActiveCellRangeSelection } from '../../../../stores/cellRangeSelectionStore'

function RulerBands({ bands, axis, step, isSelected }: {
  bands: ReturnType<typeof computeCanvasRulerAxis>['bands']
  axis: 'column' | 'row'
  step: number
  isSelected: (index: number, step: number) => boolean
}) {
  return bands.map((band) => {
    const selected = isSelected(band.index, step)
    return (
    <div
      key={`${axis}-${band.index}`}
      className={TM_UI.canvasRulerBand}
      data-tm-canvas-ruler-label={band.label}
      data-tm-canvas-ruler-index={band.index}
      data-tm-canvas-ruler-position={band.positionPx}
      data-tm-canvas-ruler-selected={selected ? 'true' : 'false'}
      style={{
        ...(axis === 'column'
          ? { left: `${band.positionPx}px`, width: `${band.sizePx}px` }
          : { top: `${band.positionPx}px`, height: `${band.sizePx}px` }),
        ...(selected ? { background: 'var(--color-accent-soft)', color: 'var(--color-accent)' } : {}),
      }}
    >
      {band.label}
    </div>
    )
  })
}

export default memo(function CanvasRulerHeaders({ grid }: { grid: CanvasGridSize }) {
  const snap = useCanvasRuler()
  const selection = useActiveCellRangeSelection()
  // 选区高亮是同一份 region 的派生：标头不自己算「谁被选中」。
  // 与画布矩形同生命周期：只在拖拽期间高亮，松手即收，避免留下「框没了标头还亮着」的幽灵状态。
  const regions = useMemo(
    () => (selection?.dragging ? cellRangeSelectionRegions(selection) : []),
    [selection],
  )
  const columnSelected = (index: number, step: number) =>
    regions.some((r) => index <= r.endCol && index + step - 1 >= r.startCol)
  const rowSelected = (index: number, step: number) =>
    regions.some((r) => index <= r.endRow && index + step - 1 >= r.startRow)
  const columns = useMemo(() => computeCanvasRulerAxis({
    offsetPx: snap.scrollLeft,
    worldCellSize: grid.width,
    zoom: snap.zoom,
    viewportSizePx: snap.viewportWidth,
    minSpacingPx: MIN_COLUMN_LABEL_SPACING,
    formatLabel: formatColumnLabel,
  }), [snap.scrollLeft, snap.zoom, snap.viewportWidth, grid.width])
  const rows = useMemo(() => computeCanvasRulerAxis({
    offsetPx: snap.scrollTop,
    worldCellSize: grid.height,
    zoom: snap.zoom,
    viewportSizePx: snap.viewportHeight,
    minSpacingPx: MIN_ROW_LABEL_SPACING,
    formatLabel: formatRowLabel,
  }), [snap.scrollTop, snap.zoom, snap.viewportHeight, grid.height])

  return (
    <>
      <div
        className={TM_UI.canvasRulerCorner}
        data-tm-canvas-ruler-corner=""
        aria-hidden="true"
      />
      <div
        className={TM_UI.canvasRulerColumn}
        data-tm-canvas-ruler-column=""
        data-tm-canvas-ruler-step={columns.step}
        data-tm-canvas-ruler-offset={Math.round(snap.scrollLeft)}
        data-tm-canvas-ruler-cell={columns.cellSizePx}
        aria-hidden="true"
      >
        <RulerBands bands={columns.bands} axis="column" step={columns.step} isSelected={columnSelected} />
      </div>
      <div
        className={TM_UI.canvasRulerRow}
        data-tm-canvas-ruler-row=""
        data-tm-canvas-ruler-step={rows.step}
        data-tm-canvas-ruler-offset={Math.round(snap.scrollTop)}
        data-tm-canvas-ruler-cell={rows.cellSizePx}
        aria-hidden="true"
      >
        <RulerBands bands={rows.bands} axis="row" step={rows.step} isSelected={rowSelected} />
      </div>
    </>
  )
})
