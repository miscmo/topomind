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

function RulerBands({ bands, axis }: {
  bands: ReturnType<typeof computeCanvasRulerAxis>['bands']
  axis: 'column' | 'row'
}) {
  return bands.map((band) => (
    <div
      key={`${axis}-${band.index}`}
      className={TM_UI.canvasRulerBand}
      data-tm-canvas-ruler-label={band.label}
      data-tm-canvas-ruler-index={band.index}
      data-tm-canvas-ruler-position={band.positionPx}
      style={axis === 'column'
        ? { left: `${band.positionPx}px`, width: `${band.sizePx}px` }
        : { top: `${band.positionPx}px`, height: `${band.sizePx}px` }}
    >
      {band.label}
    </div>
  ))
}

export default memo(function CanvasRulerHeaders({ grid }: { grid: CanvasGridSize }) {
  const snap = useCanvasRuler()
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
        <RulerBands bands={columns.bands} axis="column" />
      </div>
      <div
        className={TM_UI.canvasRulerRow}
        data-tm-canvas-ruler-row=""
        data-tm-canvas-ruler-step={rows.step}
        data-tm-canvas-ruler-offset={Math.round(snap.scrollTop)}
        data-tm-canvas-ruler-cell={rows.cellSizePx}
        aria-hidden="true"
      >
        <RulerBands bands={rows.bands} axis="row" />
      </div>
    </>
  )
})
