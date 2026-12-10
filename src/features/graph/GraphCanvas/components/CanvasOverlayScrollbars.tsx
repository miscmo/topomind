/**
 * 「固定左上角」模式的覆盖式滚动条（2026-12-10）。
 *
 * 原生滚动条已整体隐藏（滚动能力完全保留），这里只在 sticky 层上画**一个圆角滑块**：
 *  - 轨道起点 = 内容区起点（已扣行列标头让位量），所以滑块顶端贴住内容区顶端时
 *    scrollTop 恒为 0 —— 原生滚动条的轨道覆盖整块宿主，行程与内容区错位一个标头
 *    厚度，才会出现「滑块到顶了内容还没到顶」；
 *  - 没有可滚距离（内容只有一屏）时整条不渲染；
 *  - 没有三角按钮、没有轨道底色、没有按钮与滑块之间的空隙。
 *
 * 滑块几何全部来自 domain/graph/canvasScrollbar.ts 的纯函数，组件里不另算一遍；
 * 高频数据走 canvasScrollbarRuntime 外部通道，只有本叶子组件重渲染。
 */
import { memo, useCallback, useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type RefObject } from 'react'
import {
  computeCanvasScrollbarThumb,
  scrollForCanvasScrollbarPointer,
  scrollForCanvasScrollbarThumb,
  type CanvasScrollbarThumb,
} from '../../../../domain/graph/canvasScrollbar'
import { TM_UI } from '../../../../shared/ui/controlStyles'
import { useCanvasScrollbar } from '../model/canvasScrollbarRuntime'

type Axis = 'vertical' | 'horizontal'

interface DragSession {
  axis: Axis
  /** 按下时指针在屏幕上的 clientY / clientX。 */
  startPointer: number
  startScroll: number
  maxScroll: number
  trackLength: number
  thumbLength: number
}

interface ScrollbarTrackProps {
  axis: Axis
  thumb: CanvasScrollbarThumb
  dragging: boolean
  onDragStart: (axis: Axis, thumbLength: number, pointer: number) => void
  onTrackPress: (axis: Axis, pointerOffset: number, thumb: CanvasScrollbarThumb) => void
}

/** 轨道 = 透明命中区（比滑块宽，方便抓取）；滑块绝对定位在轨道内。 */
function ScrollbarTrack({
  axis, thumb, dragging, onDragStart, onTrackPress,
}: ScrollbarTrackProps) {
  const trackRef = useRef<HTMLDivElement | null>(null)

  const handleTrackPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    const track = trackRef.current
    if (!track) return
    event.preventDefault()
    event.stopPropagation()
    const box = track.getBoundingClientRect()
    onTrackPress(axis, axis === 'vertical' ? event.clientY - box.top : event.clientX - box.left, thumb)
  }, [axis, onTrackPress, thumb])

  const handleThumbPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    onDragStart(axis, thumb.length, axis === 'vertical' ? event.clientY : event.clientX)
  }, [axis, onDragStart, thumb.length])

  const style: CSSProperties = axis === 'vertical'
    ? { top: `${thumb.offset}px`, height: `${thumb.length}px` }
    : { left: `${thumb.offset}px`, width: `${thumb.length}px` }

  return (
    <div
      ref={trackRef}
      className={TM_UI.canvasScrollbar}
      data-tm-canvas-scrollbar={axis}
      data-tm-canvas-scrollbar-dragging={dragging ? 'true' : 'false'}
      onPointerDown={handleTrackPointerDown}
    >
      <div
        className={TM_UI.canvasScrollbarThumb}
        data-tm-canvas-scrollbar-thumb={axis}
        data-tm-canvas-scrollbar-length={Math.round(thumb.length)}
        data-tm-canvas-scrollbar-offset={Math.round(thumb.offset)}
        style={style}
        onPointerDown={handleThumbPointerDown}
      />
    </div>
  )
}

export default memo(function CanvasOverlayScrollbars({
  hostRef,
}: {
  hostRef: RefObject<HTMLDivElement | null>
}) {
  const snap = useCanvasScrollbar()
  const [draggingAxis, setDraggingAxis] = useState<Axis | null>(null)
  const sessionRef = useRef<DragSession | null>(null)

  const vertical = computeCanvasScrollbarThumb({
    scroll: snap.scrollTop,
    maxScroll: snap.maxScrollTop,
    trackLength: snap.trackHeight,
    viewportLength: snap.viewportHeight,
  })
  const horizontal = computeCanvasScrollbarThumb({
    scroll: snap.scrollLeft,
    maxScroll: snap.maxScrollLeft,
    trackLength: snap.trackWidth,
    viewportLength: snap.viewportWidth,
  })

  const handleDragStart = useCallback((axis: Axis, thumbLength: number, pointer: number) => {
    const host = hostRef.current
    if (!host) return
    sessionRef.current = {
      axis,
      startPointer: pointer,
      startScroll: axis === 'vertical' ? host.scrollTop : host.scrollLeft,
      maxScroll: axis === 'vertical' ? snap.maxScrollTop : snap.maxScrollLeft,
      trackLength: axis === 'vertical' ? snap.trackHeight : snap.trackWidth,
      thumbLength,
    }
    setDraggingAxis(axis)
  }, [hostRef, snap.maxScrollLeft, snap.maxScrollTop, snap.trackHeight, snap.trackWidth])

  const handleTrackPress = useCallback((axis: Axis, pointerOffset: number, thumb: CanvasScrollbarThumb) => {
    const host = hostRef.current
    if (!host) return
    const next = scrollForCanvasScrollbarPointer({
      pointerOffset,
      thumbLength: thumb.length,
      maxScroll: axis === 'vertical' ? snap.maxScrollTop : snap.maxScrollLeft,
      trackLength: axis === 'vertical' ? snap.trackHeight : snap.trackWidth,
    })
    if (axis === 'vertical') host.scrollTop = next
    else host.scrollLeft = next
  }, [hostRef, snap.maxScrollLeft, snap.maxScrollTop, snap.trackHeight, snap.trackWidth])

  // 拖动期间监听 window：指针移出滑块 / 轨道 / 画布也不会丢事件。
  useEffect(() => {
    if (!draggingAxis) return
    const onMove = (event: PointerEvent) => {
      const session = sessionRef.current
      const host = hostRef.current
      if (!session || !host) return
      const travel = Math.max(1, session.trackLength - session.thumbLength)
      const startThumbOffset = session.maxScroll > 0
        ? (session.startScroll / session.maxScroll) * travel
        : 0
      const delta = (session.axis === 'vertical' ? event.clientY : event.clientX) - session.startPointer
      const next = scrollForCanvasScrollbarThumb({
        thumbOffset: startThumbOffset + delta,
        thumbLength: session.thumbLength,
        maxScroll: session.maxScroll,
        trackLength: session.trackLength,
      })
      if (session.axis === 'vertical') host.scrollTop = next
      else host.scrollLeft = next
    }
    const onUp = () => {
      sessionRef.current = null
      setDraggingAxis(null)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [draggingAxis, hostRef])

  return (
    <>
      {vertical.visible && (
        <ScrollbarTrack
          axis="vertical"
          thumb={vertical}
          dragging={draggingAxis === 'vertical'}
          onDragStart={handleDragStart}
          onTrackPress={handleTrackPress}
        />
      )}
      {horizontal.visible && (
        <ScrollbarTrack
          axis="horizontal"
          thumb={horizontal}
          dragging={draggingAxis === 'horizontal'}
          onDragStart={handleDragStart}
          onTrackPress={handleTrackPress}
        />
      )}
    </>
  )
})
