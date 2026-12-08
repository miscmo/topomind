/**
 * 画布缩放瞬时比例（左下角，只在镜头变化时短暂出现）。
 *
 * 心智模型：比例读数是「缩放这个动作」的反馈，不是常驻控件。滚轮连续缩放时
 * 每帧重置倒计时，因此一直可见；松手后保持 ZOOM_INDICATOR_HOLD_MS 再淡出，
 * 不缩放的时间里画布左下角保持干净。
 *
 * 设计约束：
 *  - 不用 xyflow 的 Panel：底部 Panel 已整体下线，且会与导航层让位规则纠缠；
 *    这里只是画布根容器（position:relative）里的一个绝对定位浮层。
 *  - pointer-events-none + 常驻 DOM：淡入淡出只改 opacity，不拦任何画布手势。
 *  - 不接管也不替换 data-tm-canvas-zoom-percent：那个语义属性仍是回归唯一读数源，
 *    本组件只负责给用户看的一行文字，两者共用 formatZoomPercent 同一份换算。
 */
import { memo, useEffect, useRef, useState } from 'react'
import { formatZoomPercent } from '../../../../domain/graph/zoomScale'
import { TM_UI } from '../../../../shared/ui/controlStyles'
import { useCanvasZoom } from '../model/canvasZoomRuntime'

/** 停止缩放后比例读数继续停留的时间（ms）。滚轮每帧变化都会重置这个倒计时。 */
export const ZOOM_INDICATOR_HOLD_MS = 900

/** zoomLevel 的变化阈值：与模型层 setZoomLevel 的判定同量级，抖动的浮点尾数不算缩放。 */
const ZOOM_EPSILON = 0.0005

export default memo(function CanvasZoomIndicator() {
  // 高频读数走外部通道：镜头每帧变化只重渲染这一行文字，不碰画布主体。
  const zoomLevel = useCanvasZoom()
  const [visible, setVisible] = useState(false)
  const lastZoomRef = useRef(zoomLevel)
  const timerRef = useRef<number | null>(null)

  useEffect(() => {
    if (Math.abs(lastZoomRef.current - zoomLevel) < ZOOM_EPSILON) return
    lastZoomRef.current = zoomLevel
    setVisible(true)
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      setVisible(false)
    }, ZOOM_INDICATOR_HOLD_MS)
  }, [zoomLevel])

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
  }, [])

  return (
    <div
      className={TM_UI.zoomIndicator}
      data-tm-canvas-zoom-indicator=""
      data-tm-canvas-zoom-indicator-visible={visible ? 'true' : 'false'}
      aria-hidden={!visible}
    >
      {formatZoomPercent(zoomLevel)}
    </div>
  )
})
