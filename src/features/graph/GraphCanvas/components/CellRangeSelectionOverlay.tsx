/**
 * 表格式选区矩形：挂在 xyflow 的 ViewportPortal 里，用**世界像素**定位，
 * 因此天然跟随缩放 / 滚动，不需要另算 transform。
 *
 * 覆盖层范围契约：这是画布层的选区标注，不是节点覆盖式编辑器，
 * 走 React Flow 自己的 viewport portal，绝不 portal 到 body / 整窗 fixed。
 * pointer-events: none 是硬约束：选区不能挡住节点点击、右键、拉线。
 */
import { memo } from 'react'
import { CanvasViewportPortal } from './CanvasLayerPortals'
import { cellRegionsToPixelRects } from '../../../../domain/graph/cellRangeSelection'
import type { CellRegion } from '../../../../domain/graph/cellRegionShift'
import type { CanvasGridSize } from '../../../../domain/graph/canvasGrid'

interface CellRangeSelectionOverlayProps {
  regions: readonly CellRegion[]
  grid: CanvasGridSize
}

export default memo(function CellRangeSelectionOverlay({ regions, grid }: CellRangeSelectionOverlayProps) {
  if (regions.length === 0) return null
  const rects = cellRegionsToPixelRects(regions, grid)
  return (
    <CanvasViewportPortal>
      {rects.map((rect, index) => (
        <div
          key={`${rect.x}-${rect.y}-${rect.width}-${rect.height}-${index}`}
          data-tm-cell-range-rect=""
          data-tm-cell-range-x={rect.x}
          data-tm-cell-range-y={rect.y}
          data-tm-cell-range-width={rect.width}
          data-tm-cell-range-height={rect.height}
          aria-hidden="true"
          style={{
            position: 'absolute',
            left: `${rect.x}px`,
            top: `${rect.y}px`,
            width: `${rect.width}px`,
            height: `${rect.height}px`,
            boxSizing: 'border-box',
            border: '1px solid var(--color-accent)',
            background: 'var(--color-accent-soft)',
            pointerEvents: 'none',
          }}
        />
      ))}
    </CanvasViewportPortal>
  )
})
