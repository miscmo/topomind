/**
 * 画布设置 ·「新建节点」：设置**本画布**新建节点的默认占格（列数 × 行数）。
 *
 * 【2026-12-10】原先只有全局一份 `defaultNodeSize`（4 列 × 3 行），所有画布共用；
 * 现在每个画布（房间）可独立设置，真源是 `_config.json` 的 `roomNewNodeSizes`
 * （roomKey → {columns, rows}），房间键与图型 / 平移模式 / 标头开关严格同源。
 * 没有记录的画布继续回落全局默认，老档行为零变化。
 *
 * 单位恒为「格数」而不是像素：实际像素 = 格数 × 本房间格子尺寸，
 * 所以改格子尺寸后新节点自动跟着变，永远是整数格。
 */
import { memo, useCallback, useEffect, useState } from 'react'
import { useStorage } from '@/core/storage'
import { useGraphUiStore } from '@/stores/graphUiStore'
import { useGraphSession } from '@/stores/tabs/tabStore'
import {
  NEW_NODE_CELLS_MAX,
  NEW_NODE_CELLS_MIN,
  resolveRoomNewNodeCells,
} from '@/domain/graph/roomNodeSize'

const ROW = 'flex items-center gap-2'
const ROW_LABEL = 'tm-label w-[56px] shrink-0'

/** 空输入 / 非数字按「未修改」处理，不能让 Number('') = 0 被夹成 1 格。 */
function parseCellsDraft(value: string, fallback: number): number {
  const trimmed = value.trim()
  if (!trimmed) return fallback
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(NEW_NODE_CELLS_MIN, Math.min(NEW_NODE_CELLS_MAX, Math.round(parsed)))
}

export default memo(function CanvasNewNodeSizeSettings({ tabId }: { tabId: string }) {
  // 与 GraphCanvas / CanvasViewSettings 的 roomKey 严格同源：房间根用 tabId 兜底，
  // 否则设置会写进另一个 key，出现「改了没反应」。
  const roomPath = useGraphSession(tabId)?.roomPath ?? ''
  const roomKey = roomPath || tabId

  const storage = useStorage()
  const roomSizes = useGraphUiStore((s) => s.roomNewNodeSizes)
  const setRoomNewNodeSizes = useGraphUiStore((s) => s.setRoomNewNodeSizes)
  const globalDefault = useGraphUiStore((s) => s.defaultNodeSize)
  const roomCells = resolveRoomNewNodeCells(roomSizes, roomKey)
  const effectiveColumns = roomCells?.columns ?? globalDefault.width
  const effectiveRows = roomCells?.rows ?? globalDefault.height

  const [columnsDraft, setColumnsDraft] = useState(() => String(effectiveColumns))
  const [rowsDraft, setRowsDraft] = useState(() => String(effectiveRows))
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')

  // 切房间 / 别处改了设置时，输入框跟着真源回正。
  useEffect(() => {
    setColumnsDraft(String(effectiveColumns))
    setRowsDraft(String(effectiveRows))
    setStatus('')
    setError('')
  }, [roomKey, effectiveColumns, effectiveRows])

  const commitMap = useCallback((next: Record<string, { columns: number; rows: number }>, previous: Record<string, { columns: number; rows: number }>, okMessage: string) => {
    setRoomNewNodeSizes(next)
    setError('')
    setStatus(okMessage)
    void storage.writeConfig({ roomNewNodeSizes: next }).catch((cause) => {
      // 写盘失败回滚运行时，避免「改了但刷新又变回去」。
      setRoomNewNodeSizes(previous)
      setStatus('')
      setError(cause instanceof Error ? cause.message : String(cause))
    })
  }, [setRoomNewNodeSizes, storage])

  const apply = useCallback(() => {
    const columns = parseCellsDraft(columnsDraft, effectiveColumns)
    const rows = parseCellsDraft(rowsDraft, effectiveRows)
    if (columns === effectiveColumns && rows === effectiveRows && roomCells) {
      setError('')
      setStatus('新建节点尺寸未变化')
      return
    }
    // read-modify-write：从最新 store 取，避免快速切换时覆盖别的房间。
    const previous = useGraphUiStore.getState().roomNewNodeSizes
    const next = { ...previous, [roomKey]: { columns, rows } }
    commitMap(next, previous, `本画布新建节点将占 ${columns} 列 × ${rows} 行`)
  }, [columnsDraft, rowsDraft, effectiveColumns, effectiveRows, roomCells, roomKey, commitMap])

  const reset = useCallback(() => {
    const previous = useGraphUiStore.getState().roomNewNodeSizes
    if (!(roomKey in previous)) {
      setError('')
      setStatus('本画布未单独设置，已跟随全局默认')
      return
    }
    const next = { ...previous }
    delete next[roomKey]
    commitMap(next, previous, `已恢复全局默认（${globalDefault.width} 列 × ${globalDefault.height} 行）`)
  }, [roomKey, commitMap, globalDefault.width, globalDefault.height])

  return (
    <div
      data-tm-canvas-new-node-size-settings=""
      data-tm-canvas-new-node-size-current={`${effectiveColumns}x${effectiveRows}`}
      data-tm-canvas-new-node-size-room={roomCells ? 'room' : 'global'}
      className="flex flex-col gap-2"
    >
      <div className={ROW}>
        <span className={ROW_LABEL}>列数 / 行数</span>
        <input
          type="number"
          aria-label="新建节点列数"
          data-tm-canvas-new-node-columns=""
          min={NEW_NODE_CELLS_MIN}
          max={NEW_NODE_CELLS_MAX}
          step={1}
          value={columnsDraft}
          onChange={(event) => setColumnsDraft(event.target.value)}
          className="min-w-0 flex-1 tm-input"
        />
        <input
          type="number"
          aria-label="新建节点行数"
          data-tm-canvas-new-node-rows=""
          min={NEW_NODE_CELLS_MIN}
          max={NEW_NODE_CELLS_MAX}
          step={1}
          value={rowsDraft}
          onChange={(event) => setRowsDraft(event.target.value)}
          className="min-w-0 flex-1 tm-input"
        />
      </div>

      <div className="flex gap-1">
        <button
          type="button"
          data-tm-canvas-new-node-size-apply=""
          onClick={apply}
          className="tm-btn tm-btn--primary flex-1"
        >应用</button>
        <button
          type="button"
          data-tm-canvas-new-node-size-reset=""
          onClick={reset}
          className="tm-btn"
        >恢复默认</button>
      </div>

      <div data-tm-canvas-new-node-size-status="" data-tm-canvas-new-node-size-error={error || ''} className="tm-hint">
        {error
          ? `保存失败：${error}`
          : status || `本画布新建节点占 ${effectiveColumns} 列 × ${effectiveRows} 行（${roomCells ? '本画布独立设置' : '跟随全局默认'}）`}
      </div>
    </div>
  )
})
