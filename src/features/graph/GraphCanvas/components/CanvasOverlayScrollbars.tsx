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
 * 高频数据走 canvasScrollbarRuntime 外部通道。
 *
 * 【2026-12-19 滑块几何直写 DOM】以前组件订阅快照，平移每帧都要重渲染一次 React
 * 树；现在订阅回调里直接按字段 diff 写滑块 style 与 data-tm-canvas-scrollbar-*
 * 属性，React 只在「有没有滑块」或「是否正在拖拽」这类低频状态变化时重渲染。
 * DOM 结构、类名、data-* 与拖动 / 轨道点击反解口径与改造前逐项一致。
 */
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react'
import {
  computeCanvasScrollbarThumb,
  scrollForCanvasScrollbarPointer,
  scrollForCanvasScrollbarThumb,
  type CanvasScrollbarThumb,
} from '../../../../domain/graph/canvasScrollbar'
import { TM_UI } from '../../../../shared/ui/controlStyles'
import {
  getCanvasScrollbarSnapshot,
  subscribeCanvasScrollbar,
  type CanvasScrollbarSnapshot,
} from '../model/canvasScrollbarRuntime'
import { getVisualScrollApplier } from '../model/canvasPanRuntime'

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

interface ThumbGeometryCache {
  length: number
  offset: number
  lengthAttr: string
  offsetAttr: string
}

const thumbGeometryCache = new WeakMap<HTMLDivElement, ThumbGeometryCache>()

/** 单轴几何：只调用领域层纯函数，不在组件里另算比例。 */
function computeThumbForAxis(axis: Axis, snap: CanvasScrollbarSnapshot): CanvasScrollbarThumb {
  return axis === 'vertical'
    ? computeCanvasScrollbarThumb({
        scroll: snap.scrollTop,
        maxScroll: snap.maxScrollTop,
        trackLength: snap.trackHeight,
        viewportLength: snap.viewportHeight,
      })
    : computeCanvasScrollbarThumb({
        scroll: snap.scrollLeft,
        maxScroll: snap.maxScrollLeft,
        trackLength: snap.trackWidth,
        viewportLength: snap.viewportWidth,
      })
}

/** 索引直写：位置只走 transform（合成层平移，不触发布局）；长度变化才写宽高。 */
function applyThumbGeometry(el: HTMLDivElement, axis: Axis, thumb: CanvasScrollbarThumb): void {
  const lengthAttr = String(Math.round(thumb.length))
  const offsetAttr = String(Math.round(thumb.offset))
  const applyOffset = (offset: number) => {
    el.style.transform = axis === 'vertical'
      ? `translate3d(0, ${offset}px, 0)`
      : `translate3d(${offset}px, 0, 0)`
  }
  const applyLength = (length: number) => {
    if (axis === 'vertical') el.style.height = `${length}px`
    else el.style.width = `${length}px`
  }
  const cached = thumbGeometryCache.get(el)
  if (!cached) {
    el.setAttribute('data-tm-canvas-scrollbar-length', lengthAttr)
    el.setAttribute('data-tm-canvas-scrollbar-offset', offsetAttr)
    // 固定起点后由 transform 承担滚动位移；CSS 只保留横轴/纵轴的居中对齐。
    if (axis === 'vertical') el.style.top = '0'
    else el.style.left = '0'
    applyLength(thumb.length)
    applyOffset(thumb.offset)
    thumbGeometryCache.set(el, { length: thumb.length, offset: thumb.offset, lengthAttr, offsetAttr })
    return
  }
  if (cached.lengthAttr !== lengthAttr) {
    cached.lengthAttr = lengthAttr
    el.setAttribute('data-tm-canvas-scrollbar-length', lengthAttr)
  }
  if (cached.offsetAttr !== offsetAttr) {
    cached.offsetAttr = offsetAttr
    el.setAttribute('data-tm-canvas-scrollbar-offset', offsetAttr)
  }
  if (cached.length !== thumb.length) {
    cached.length = thumb.length
    applyLength(thumb.length)
  }
  if (cached.offset !== thumb.offset) {
    cached.offset = thumb.offset
    applyOffset(thumb.offset)
  }
}

interface ScrollbarTrackProps {
  axis: Axis
  dragging: boolean
  thumbRef: RefObject<HTMLDivElement | null>
  onDragStart: (axis: Axis, thumbLength: number, pointer: number) => void
  onTrackPress: (axis: Axis, pointerOffset: number) => void
}

/** 轨道 = 透明命中区（比滑块宽，方便抓取）；滑块绝对定位在轨道内。 */
function ScrollbarTrack({
  axis, dragging, thumbRef, onDragStart, onTrackPress,
}: ScrollbarTrackProps) {
  const trackRef = useRef<HTMLDivElement | null>(null)

  const handleTrackPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    const track = trackRef.current
    if (!track) return
    event.preventDefault()
    event.stopPropagation()
    const box = track.getBoundingClientRect()
    onTrackPress(axis, axis === 'vertical' ? event.clientY - box.top : event.clientX - box.left)
  }, [axis, onTrackPress])

  const handleThumbPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    // 几何是直写 DOM 的，React 不持有最新滑块长度：事件当下从快照重新取一次。
    const thumb = computeThumbForAxis(axis, getCanvasScrollbarSnapshot())
    onDragStart(axis, thumb.length, axis === 'vertical' ? event.clientY : event.clientX)
  }, [axis, onDragStart])

  return (
    <div
      ref={trackRef}
      className={TM_UI.canvasScrollbar}
      data-tm-canvas-scrollbar={axis}
      data-tm-canvas-scrollbar-dragging={dragging ? 'true' : 'false'}
      onPointerDown={handleTrackPointerDown}
    >
      <div
        ref={thumbRef}
        className={TM_UI.canvasScrollbarThumb}
        data-tm-canvas-scrollbar-thumb={axis}
        onPointerDown={handleThumbPointerDown}
      />
    </div>
  )
}

export default memo(function CanvasOverlayScrollbars({
  hostRef,
  tabId,
}: {
  hostRef: RefObject<HTMLDivElement | null>
  tabId: string
}) {
  const verticalThumbRef = useRef<HTMLDivElement | null>(null)
  const horizontalThumbRef = useRef<HTMLDivElement | null>(null)
  const [visible, setVisible] = useState<{ vertical: boolean; horizontal: boolean }>(() => {
    const snap = getCanvasScrollbarSnapshot()
    return {
      vertical: computeThumbForAxis('vertical', snap).visible,
      horizontal: computeThumbForAxis('horizontal', snap).visible,
    }
  })
  const [draggingAxis, setDraggingAxis] = useState<Axis | null>(null)
  const sessionRef = useRef<DragSession | null>(null)

  /** 把快照几何直写进当前挂载的滑块节点，并返回本帧的显隐状态。 */
  const applyGeometry = useCallback(() => {
    const snap = getCanvasScrollbarSnapshot()
    const vertical = computeThumbForAxis('vertical', snap)
    const horizontal = computeThumbForAxis('horizontal', snap)
    if (verticalThumbRef.current) applyThumbGeometry(verticalThumbRef.current, 'vertical', vertical)
    if (horizontalThumbRef.current) applyThumbGeometry(horizontalThumbRef.current, 'horizontal', horizontal)
    return { vertical: vertical.visible, horizontal: horizontal.visible }
  }, [])

  // 每次 React 提交后同步一次几何：显隐切换后新挂载的滑块能在首帧绘制前拿到尺寸。
  useLayoutEffect(() => {
    applyGeometry()
  })

  // 高频通道：rAF 合并后的通知里直写 DOM，只有显隐状态变化才让 React 重渲染。
  useEffect(() => subscribeCanvasScrollbar(() => {
    const next = applyGeometry()
    setVisible((previous) => (
      previous.vertical === next.vertical && previous.horizontal === next.horizontal ? previous : next
    ))
  }), [applyGeometry])

  const writeAxisScroll = useCallback((axis: Axis, value: number, flush = false) => {
    const host = hostRef.current
    if (!host) return
    const applier = getVisualScrollApplier(tabId)
    if (applier) {
      const current = applier.getOffset()
      if (axis === 'vertical') applier.scrollTo(current.left, value)
      else applier.scrollTo(value, current.top)
      if (flush) applier.flush()
      return
    }
    if (axis === 'vertical') host.scrollTop = value
    else host.scrollLeft = value
  }, [hostRef, tabId])

  const handleDragStart = useCallback((axis: Axis, thumbLength: number, pointer: number) => {
    const host = hostRef.current
    if (!host) return
    const snap = getCanvasScrollbarSnapshot()
    const offset = getVisualScrollApplier(tabId)?.getOffset() ?? { left: host.scrollLeft, top: host.scrollTop }
    sessionRef.current = {
      axis,
      startPointer: pointer,
      startScroll: axis === 'vertical' ? offset.top : offset.left,
      maxScroll: axis === 'vertical' ? snap.maxScrollTop : snap.maxScrollLeft,
      trackLength: axis === 'vertical' ? snap.trackHeight : snap.trackWidth,
      thumbLength,
    }
    setDraggingAxis(axis)
  }, [hostRef, tabId])

  const handleTrackPress = useCallback((axis: Axis, pointerOffset: number) => {
    const snap = getCanvasScrollbarSnapshot()
    const thumb = computeThumbForAxis(axis, snap)
    const next = scrollForCanvasScrollbarPointer({
      pointerOffset,
      thumbLength: thumb.length,
      maxScroll: axis === 'vertical' ? snap.maxScrollTop : snap.maxScrollLeft,
      trackLength: axis === 'vertical' ? snap.trackHeight : snap.trackWidth,
    })
    writeAxisScroll(axis, next, true)
  }, [writeAxisScroll])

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
      writeAxisScroll(session.axis, next)
    }
    const onUp = () => {
      sessionRef.current = null
      setDraggingAxis(null)
      getVisualScrollApplier(tabId)?.flush()
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [draggingAxis, hostRef, tabId, writeAxisScroll])

  return (
    <>
      {visible.vertical && (
        <ScrollbarTrack
          axis="vertical"
          dragging={draggingAxis === 'vertical'}
          thumbRef={verticalThumbRef}
          onDragStart={handleDragStart}
          onTrackPress={handleTrackPress}
        />
      )}
      {visible.horizontal && (
        <ScrollbarTrack
          axis="horizontal"
          dragging={draggingAxis === 'horizontal'}
          thumbRef={horizontalThumbRef}
          onDragStart={handleDragStart}
          onTrackPress={handleTrackPress}
        />
      )}
    </>
  )
})
