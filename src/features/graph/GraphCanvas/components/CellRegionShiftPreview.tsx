/**
 * 画布上的「区域平移」预览层：区域框 + 命中节点的目标位置虚影。
 *
 * 画在世界坐标里（ViewportPortal 挂在 .react-flow__viewport 上，随镜头一起变换），
 * 因此与固定 / 自由两种平移模式都无关，也不需要读任何画布层几何变量。
 * 纯展示：`pointer-events-none`，不拦截拖拽 / 框选 / 连线。
 *
 * 计划由纯函数现算（与面板显示的命中数同源），节点位置变了预览自动跟着更新。
 */
import { memo, useMemo } from 'react'
import { CanvasViewportPortal } from './CanvasLayerPortals'
import { useGraphStore } from '../../../../stores/graphStore'
import type { CanvasGridSize } from '../../../../domain/graph/canvasGrid'
import {
  nodeCellRect,
  planCellRegionShift,
} from '../../../../domain/graph/cellRegionShift'
import type { CellRegionShiftDraft } from '../../../../stores/cellRegionShiftPreviewStore'

interface CellRegionShiftPreviewProps {
  grid: CanvasGridSize
  draft: CellRegionShiftDraft
}

export default memo(function CellRegionShiftPreview({ grid, draft }: CellRegionShiftPreviewProps) {
  const nodes = useGraphStore((state) => state.nodes)

  const plan = useMemo(
    () => planCellRegionShift(nodes, grid, draft.region, draft.direction, draft.steps),
    [nodes, grid, draft.region, draft.direction, draft.steps],
  )

  const nodeById = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes])

  const regionBox = useMemo(() => ({
    left: draft.region.startCol * grid.width,
    top: draft.region.startRow * grid.height,
    width: (draft.region.endCol - draft.region.startCol + 1) * grid.width,
    height: (draft.region.endRow - draft.region.startRow + 1) * grid.height,
  }), [draft.region, grid.width, grid.height])

  const ghosts = useMemo(() => {
    if (!plan.ok) return []
    return plan.affectedIds.map((id) => {
      const node = nodeById.get(id)
      const position = plan.positions.get(id)
      if (!node || !position) return null
      const rect = nodeCellRect(node, grid)
      return {
        id,
        left: position.x,
        top: position.y,
        width: rect.columns * grid.width,
        height: rect.rows * grid.height,
      }
    }).filter((ghost): ghost is NonNullable<typeof ghost> => ghost !== null)
  }, [plan, nodeById, grid])

  return (
    <CanvasViewportPortal>
      <div data-tm-cell-region-shift-preview="" className="pointer-events-none">
        <div
          data-tm-cell-region-shift-preview-region=""
          style={{
            position: 'absolute',
            left: regionBox.left,
            top: regionBox.top,
            width: regionBox.width,
            height: regionBox.height,
            border: '1px dashed var(--color-accent)',
            borderRadius: 4,
          }}
        />
        {ghosts.map((ghost) => (
          <div
            key={ghost.id}
            data-tm-cell-region-shift-preview-ghost=""
            style={{
              position: 'absolute',
              left: ghost.left,
              top: ghost.top,
              width: ghost.width,
              height: ghost.height,
              border: '1px solid var(--color-accent)',
              borderRadius: 6,
              background: 'var(--color-accent)',
              opacity: 0.18,
            }}
          />
        ))}
      </div>
    </CanvasViewportPortal>
  )
})
