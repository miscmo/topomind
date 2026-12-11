/**
 * useResizePanel — Right panel drag-resize logic
 *
 * Responsibilities:
 * - Track mousedown on resize handle
 * - Update panel width via onWidthChange during drag
 * - Disable text selection + set col-resize cursor during drag
 * - Clean up on mouseup
 */
import { useState, useRef, useCallback, useEffect } from 'react'

export interface UseResizePanelOptions {
  /** Initial panel width (used as the starting drag width) */
  initialWidth: number
  /** Called with new width during drag */
  onWidthChange: (width: number) => void
  /** Called while drag updates */
  onResizeChange?: (result: { width: number; rawWidth: number }) => void
  /** Called when drag ends */
  onResizeEnd?: (result: { width: number; rawWidth: number }) => void
  minWidth?: number
  maxWidth?: number
  direction?: 'left' | 'right'
}

/** 拖拽起点 / 区间可由调用方按当前 DOM 实测覆盖，避免 React 渲染快照滞后造成死区。 */
export interface ResizeStartOptions {
  startWidth?: number
  minWidth?: number
  maxWidth?: number
}

export function useResizePanel(options: UseResizePanelOptions) {
  const { initialWidth, onWidthChange, onResizeChange, onResizeEnd, minWidth = 200, maxWidth = 800, direction = 'right' } = options
  const [isResizing, setIsResizing] = useState(false)
  const dragStartXRef = useRef(0)
  const dragStartWidthRef = useRef(0)
  const currentWidthRef = useRef(initialWidth)
  const currentRawWidthRef = useRef(initialWidth)
  const boundsRef = useRef<{ min: number; max: number } | null>(null)
  const originalUserSelectRef = useRef('')
  const originalCursorRef = useRef('')

  const handleMouseDown = useCallback((e: React.MouseEvent<HTMLDivElement>, startOptions?: ResizeStartOptions) => {
    e.preventDefault()
    e.stopPropagation()
    // 调用方可传入面板此刻的真实 DOM 宽度与区间：initialWidth / min / max 来自 React
    // 渲染快照，在视口尚未测量出来的那一帧可能是 0，用它起步会把宽度永久钳进下限死区。
    const overrideWidth = startOptions?.startWidth
    const startWidth = typeof overrideWidth === 'number'
      && Number.isFinite(overrideWidth) && overrideWidth > 0
      ? overrideWidth
      : initialWidth
    const overrideMin = startOptions?.minWidth
    const overrideMax = startOptions?.maxWidth
    boundsRef.current = typeof overrideMin === 'number' && typeof overrideMax === 'number'
      && Number.isFinite(overrideMin) && Number.isFinite(overrideMax)
      ? { min: overrideMin, max: overrideMax }
      : null
    dragStartXRef.current = e.clientX
    dragStartWidthRef.current = startWidth
    currentWidthRef.current = startWidth
    currentRawWidthRef.current = startWidth
    setIsResizing(true)
  }, [initialWidth])

  const finishResize = useCallback(() => {
    if (!isResizing) return
    setIsResizing(false)
    onResizeEnd?.({
      width: currentWidthRef.current,
      rawWidth: currentRawWidthRef.current,
    })
  }, [isResizing, onResizeEnd])

  const handleMouseMove = useCallback((e: MouseEvent) => {
    if (!isResizing) return
    const delta = e.clientX - dragStartXRef.current
    const rawWidth = direction === 'left'
      ? dragStartWidthRef.current + delta
      : dragStartWidthRef.current - delta
    // 优先用 mousedown 时按实测重算的区间；再保证 lo <= hi，避免异常 min/max 造成死区。
    const lo0 = boundsRef.current?.min ?? minWidth
    const hi0 = boundsRef.current?.max ?? maxWidth
    const lo = Math.max(0, Math.min(lo0, hi0))
    const hi = Math.max(lo, hi0)
    const newWidth = Math.max(lo, Math.min(hi, rawWidth))
    currentRawWidthRef.current = rawWidth
    currentWidthRef.current = newWidth
    onWidthChange(newWidth)
    onResizeChange?.({
      width: newWidth,
      rawWidth,
    })
  }, [direction, isResizing, minWidth, maxWidth, onWidthChange, onResizeChange])

  useEffect(() => {
    if (!isResizing) return
    originalUserSelectRef.current = document.body.style.userSelect
    originalCursorRef.current = document.body.style.cursor
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'col-resize'
    const onMove = (e: MouseEvent) => handleMouseMove(e)
    const onUp = () => finishResize()
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    window.addEventListener('blur', onUp)
    return () => {
      document.body.style.userSelect = originalUserSelectRef.current
      document.body.style.cursor = originalCursorRef.current
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('blur', onUp)
    }
  }, [isResizing, handleMouseMove, finishResize])

  return { isResizing, handleMouseDown }
}
