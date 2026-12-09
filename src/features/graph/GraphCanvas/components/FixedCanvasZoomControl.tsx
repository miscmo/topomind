/**
 * 「固定左上角」模式专用的左下角缩放控件（2026-12-08；2026-12-09 改为按需展开）。
 *
 * 默认态只留一行比例读数：无边框、无阴影、无滑块，画布左下角保持干净；
 * 只有鼠标移到读数上（或键盘聚焦、拖动滑块）才平滑展开 − / 滑块 / +，
 * 移开 / 失焦 / 松手后立即收回，不占画布、不抢视线、不打断沉浸。
 *
 * 设计约束：
 *  - 折叠是**纯视觉态**，工具区 DOM 常驻：语义选择器、程序化点击、键盘可达性
 *    全部保留，GUI 回归无需 hover 也能驱动 − / + / 回 100%；
 *  - 比例读数固定在最左，工具区向右长出，展开时读数本身不位移，
 *    鼠标停留在读数上不会因容器变宽而「脱离」控件来回闪；
 *  - 只有 mouse 指针的 hover 才展开（触屏点按不留下常驻工具条）；
 *    鼠标按出来的 focus 会被识别并忽略，避免点完「回 100%」后工具条钉住不收；
 *  - 拖动滑块时指针可能跑出控件（range 有隐式 pointer capture），
 *    用 dragging 状态 + 全局 pointerup 兜底，绝不中途收回导致拖动被打断；
 *  - 挂在 CanvasScrollFrame 的 sticky 层里，相对**视口**固定，不随内容滚动；
 *  - nodrag / nowheel / nopan：控件内的拖动与滚轮不能被 xyflow 的手势层抢走；
 *  - 比例读数统一走 useCanvasZoom + formatZoomPercent（外部通道，画布主体零重渲染），
 *    容器上的 data-tm-canvas-zoom-percent 语义宿主仍由 canvasZoomRuntime 独占，不重复写；
 *  - 倍率边界取 ZOOM_MODE_BOUNDS.normal，和滚轮 / GUI 桥共用 30%~200% 唯一真源。
 */
import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { Minus, Plus } from 'lucide-react'
import { formatZoomPercent, toDisplayPercent } from '../../../../domain/graph/zoomScale'
import { ZOOM_MODE_BOUNDS } from '../../../../domain/graph/zoomModes'
import { TM_UI } from '../../../../shared/ui/controlStyles'
import { useCanvasZoom } from '../model/canvasZoomRuntime'
import { applyCanvasZoomPercent } from '../model/canvasPanRuntime'

const MIN_PERCENT = ZOOM_MODE_BOUNDS.normal.minDisplayPercent
const MAX_PERCENT = ZOOM_MODE_BOUNDS.normal.maxDisplayPercent
const STEP_PERCENT = 10

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 100
  return Math.min(MAX_PERCENT, Math.max(MIN_PERCENT, Math.round(value)))
}

export default memo(function FixedCanvasZoomControl() {
  // 高频读数走外部通道：镜头每帧变化只重渲染这一行控件，不碰画布主体。
  const zoomLevel = useCanvasZoom()
  const percent = clampPercent(toDisplayPercent(zoomLevel))
  const text = formatZoomPercent(zoomLevel)

  const rootRef = useRef<HTMLDivElement>(null)
  // 记录最近一次指针按下的时刻：紧随其后的 focus 是鼠标/触屏按出来的，不是键盘进入。
  const pointerFocusAtRef = useRef(0)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [dragging, setDragging] = useState(false)
  const expanded = hovered || focused || dragging

  const apply = useCallback((next: number) => {
    applyCanvasZoomPercent(clampPercent(next))
  }, [])

  // 拖动结束统一收口：松手后按真实 :hover 重新判定，指针若已离开就顺势收回。
  useEffect(() => {
    if (!dragging) return
    const finish = () => {
      setDragging(false)
      setHovered(rootRef.current?.matches(':hover') ?? false)
    }
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', finish)
    return () => {
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', finish)
    }
  }, [dragging])

  return (
    <div
      ref={rootRef}
      className={`${TM_UI.canvasZoomControl} nodrag nowheel nopan`}
      data-tm-canvas-zoom-control=""
      data-tm-canvas-zoom-control-percent={percent}
      data-tm-canvas-zoom-control-expanded={expanded ? 'true' : 'false'}
      role="group"
      aria-label="画布缩放"
      onPointerEnter={(event) => { if (event.pointerType === 'mouse') setHovered(true) }}
      onPointerLeave={(event) => { if (event.pointerType === 'mouse') setHovered(false) }}
      onPointerDownCapture={() => { pointerFocusAtRef.current = Date.now() }}
      onFocusCapture={() => {
        if (Date.now() - pointerFocusAtRef.current > 400) setFocused(true)
      }}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false)
      }}
    >
      <button
        type="button"
        className={TM_UI.canvasZoomValue}
        data-tm-canvas-zoom-reset=""
        title="点击回到 100% · 悬停调整比例"
        aria-label={`当前 ${text}，点击恢复到 100%`}
        onClick={() => apply(100)}
      >
        {text}
      </button>
      <div
        className={TM_UI.canvasZoomActions}
        data-tm-canvas-zoom-actions=""
        aria-hidden={!expanded}
      >
        <button
          type="button"
          className={TM_UI.canvasZoomButton}
          data-tm-canvas-zoom-out=""
          title={`缩小 ${STEP_PERCENT}%`}
          aria-label="缩小"
          disabled={percent <= MIN_PERCENT}
          onClick={() => apply(percent - STEP_PERCENT)}
        >
          <Minus className="tm-icon tm-icon--sm" aria-hidden="true" />
        </button>
        <input
          type="range"
          className={TM_UI.canvasZoomSlider}
          data-tm-canvas-zoom-slider=""
          aria-label="缩放比例"
          min={MIN_PERCENT}
          max={MAX_PERCENT}
          step={1}
          value={percent}
          onPointerDown={() => setDragging(true)}
          onChange={(event) => apply(Number(event.target.value))}
        />
        <button
          type="button"
          className={TM_UI.canvasZoomButton}
          data-tm-canvas-zoom-in=""
          title={`放大 ${STEP_PERCENT}%`}
          aria-label="放大"
          disabled={percent >= MAX_PERCENT}
          onClick={() => apply(percent + STEP_PERCENT)}
        >
          <Plus className="tm-icon tm-icon--sm" aria-hidden="true" />
        </button>
      </div>
    </div>
  )
})
