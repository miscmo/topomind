/**
 * 画布设置 ·「格子」：调整当前房间的格子宽 / 高。
 *
 * 格子是这间画布的坐标尺，配置写在该房间 _graph.json 顶层 grid，不共享给别的房间。
 * 应用时走 graph.updateRoomGridSize：按「格数不变」把本房间全部节点的位置与尺寸
 * 一起换算到新格子并即时落盘，所以节点仍贴着格线、彼此的相对格位不变。
 * 输入是纯数字（画布像素），不标单位；节点尺寸在样式面板里按「列数 / 行数」填。
 */
import { memo, useCallback, useEffect, useState } from 'react'
import { useGraphContext } from '@/contexts/GraphContext'
import { useActiveRoomGrid } from '@/hooks/useActiveRoomGrid'
import { useActiveCanvasReadOnly } from '@/stores/canvasReadOnlyStore'
import {
  CANVAS_GRID_CELL_MIN,
  CANVAS_GRID_CELL_MAX,
  normalizeCanvasGridSize,
} from '@/domain/graph/canvasGrid'

const ROW = 'flex items-center gap-2'
const ROW_LABEL = 'tm-label w-[64px] shrink-0'

/** 空输入 / 非数字按「未修改」处理，不能让 Number('') = 0 被夹成最小格子。 */
function parseGridDraft(value: string, fallback: number): number {
  const trimmed = value.trim()
  if (!trimmed) return fallback
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? parsed : fallback
}

export default memo(function CanvasGridSettings() {
  const graph = useGraphContext()
  const grid = useActiveRoomGrid()
  const readOnly = useActiveCanvasReadOnly()

  const [widthDraft, setWidthDraft] = useState(() => String(grid.width))
  const [heightDraft, setHeightDraft] = useState(() => String(grid.height))
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')

  // 房间切换 / 别处改了格子尺寸时，输入框跟着磁盘真源回正。
  useEffect(() => {
    setWidthDraft(String(grid.width))
    setHeightDraft(String(grid.height))
  }, [grid.width, grid.height])

  const apply = useCallback(async () => {
    const next = normalizeCanvasGridSize({
      width: parseGridDraft(widthDraft, grid.width),
      height: parseGridDraft(heightDraft, grid.height),
    })
    if (next.width === grid.width && next.height === grid.height) {
      setStatus('格子尺寸未变化')
      return
    }
    try {
      await graph.updateRoomGridSize(next)
      setError('')
      setStatus(`已应用 ${next.width} × ${next.height}，当前画布所有节点按格数重新适配`)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    }
  }, [widthDraft, heightDraft, grid.width, grid.height, graph])

  return (
    <div
      data-tm-canvas-grid-settings=""
      data-tm-canvas-grid-current={`${grid.width}x${grid.height}`}
      className="flex flex-col gap-2"
    >
      <p className="tm-hint leading-relaxed">
        格子是这间画布的坐标尺，尺寸只影响当前房间。调整后全部节点按「占几格不变」重新换算位置与大小，其它房间不受影响。
      </p>

      <div className={ROW}>
        <span className={ROW_LABEL}>格子宽</span>
        <input
          type="number"
          aria-label="格子宽"
          data-tm-canvas-grid-width=""
          min={CANVAS_GRID_CELL_MIN}
          max={CANVAS_GRID_CELL_MAX}
          step={1}
          value={widthDraft}
          onChange={(event) => setWidthDraft(event.target.value)}
          className="min-w-0 flex-1 tm-input"
        />
      </div>

      <div className={ROW}>
        <span className={ROW_LABEL}>格子高</span>
        <input
          type="number"
          aria-label="格子高"
          data-tm-canvas-grid-height=""
          min={CANVAS_GRID_CELL_MIN}
          max={CANVAS_GRID_CELL_MAX}
          step={1}
          value={heightDraft}
          onChange={(event) => setHeightDraft(event.target.value)}
          className="min-w-0 flex-1 tm-input"
        />
      </div>

      <button
        type="button"
        data-tm-canvas-grid-apply=""
        disabled={readOnly}
        onClick={() => void apply()}
        className="tm-btn tm-btn--primary"
      >
        应用格子尺寸
      </button>

      <div data-tm-canvas-grid-status="" className="tm-hint">
        {error ? `应用失败：${error}` : status || `当前 ${grid.width} × ${grid.height}`}
      </div>
      {readOnly && <div className="tm-hint">画布只读中 · 回到 100% 后可调整</div>}
    </div>
  )
})
