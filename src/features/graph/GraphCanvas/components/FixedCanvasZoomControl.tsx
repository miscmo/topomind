/**
 * 「固定左上角」模式专用的左下角比例控件（2026-12-08；12-09 按需展开；12-18 去拖动条）。
 *
 * 默认态只留一行比例读数：无边框、无阴影、无拖动条；鼠标移到读数上（或键盘聚焦）
 * 时左右平滑长出 − / +，点一次步进 5%；点击读数在上方浮出固定比例列表
 * （25%..200%，步进 25%），由 overlayStack 统一裁决「点外部 / Esc 关闭」。
 * 去掉 range 拖动条：连续拖动会产生高频缩放请求、快速来回拖动还会卡顿，
 * 离散步进与预设列表既能精确落点，又不打断沉浸。
 *
 * 设计约束：
 *  - 折叠是**纯视觉态**：− / + 按钮 DOM 常驻（零宽 + visibility:hidden），
 *    语义选择器、程序化点击、键盘可达性全部保留，GUI 无需 hover 也能驱动步进；
 *  - 只有 mouse 指针的 hover 才展开（触屏点按不留下常驻工具条）；
 *    鼠标按出来的 focus 会被识别并忽略，避免点完按钮后工具条钉住不收；
 *  - 挂在 CanvasScrollFrame 的 sticky 层里，相对**视口**固定，不随内容滚动；
 *  - nodrag / nowheel / nopan：控件内的拖动与滚轮不能被 xyflow 的手势层抢走；
 *  - 比例读数统一走 useCanvasZoom + formatZoomPercent（外部通道，画布主体零重渲染），
 *    容器上的 data-tm-canvas-zoom-percent 语义宿主仍由 canvasZoomRuntime 独占，不重复写；
 *  - 倍率边界取 ZOOM_MODE_BOUNDS.normal，和滚轮 / GUI 桥共用 30%~200% 唯一真源。
 */
import { memo, useCallback, useRef, useState } from 'react'
import { Minus, Plus } from 'lucide-react'
import { formatZoomPercent, toDisplayPercent } from '../../../../domain/graph/zoomScale'
import { ZOOM_MODE_BOUNDS } from '../../../../domain/graph/zoomModes'
import { TM_UI, tmUI } from '../../../../shared/ui/controlStyles'
import { useDismissableOverlay } from '../../../../shared/ui/useDismissableOverlay'
import { useCanvasZoom } from '../model/canvasZoomRuntime'
import { applyCanvasZoomPercent } from '../model/canvasPanRuntime'

const MIN_PERCENT = ZOOM_MODE_BOUNDS.normal.minDisplayPercent
const MAX_PERCENT = ZOOM_MODE_BOUNDS.normal.maxDisplayPercent
const STEP_PERCENT = 5
/** 固定比例列表：25% 起、每次 25%，到 200% 止（低于 30% 的项由统一入口钳到下限）。 */
const PRESET_PERCENTS = Array.from({ length: 8 }, (_, index) => 25 + index * 25)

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
  const [listOpen, setListOpen] = useState(false)
  const expanded = hovered || focused || listOpen

  const apply = useCallback((next: number) => {
    applyCanvasZoomPercent(clampPercent(next))
  }, [])

  // 列表是浮层：点外部 / Esc 只关栈顶，不自己挂第二套 window 监听。
  useDismissableOverlay({
    open: listOpen,
    rootRef,
    onDismiss: () => setListOpen(false),
    id: 'canvas-zoom-presets',
  })

  return (
    <div
      ref={rootRef}
      className={`${TM_UI.canvasZoomControl} nodrag nowheel nopan`}
      data-tm-canvas-zoom-control=""
      data-tm-canvas-zoom-control-percent={percent}
      data-tm-canvas-zoom-control-expanded={expanded ? 'true' : 'false'}
      data-tm-canvas-zoom-presets-open={listOpen ? 'true' : 'false'}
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
        className={tmUI(TM_UI.canvasZoomButton, TM_UI.canvasZoomStep)}
        data-tm-canvas-zoom-out=""
        title={`缩小 ${STEP_PERCENT}%`}
        aria-label="缩小"
        disabled={percent <= MIN_PERCENT}
        onClick={() => apply(percent - STEP_PERCENT)}
      >
        <Minus className="tm-icon tm-icon--sm" aria-hidden="true" />
      </button>
      <button
        type="button"
        className={TM_UI.canvasZoomValue}
        data-tm-canvas-zoom-reset=""
        title="点击选择缩放比例"
        aria-label={`当前 ${text}，点击选择缩放比例`}
        aria-haspopup="menu"
        aria-expanded={listOpen}
        onClick={() => setListOpen((current) => !current)}
      >
        {text}
      </button>
      <button
        type="button"
        className={tmUI(TM_UI.canvasZoomButton, TM_UI.canvasZoomStep)}
        data-tm-canvas-zoom-in=""
        title={`放大 ${STEP_PERCENT}%`}
        aria-label="放大"
        disabled={percent >= MAX_PERCENT}
        onClick={() => apply(percent + STEP_PERCENT)}
      >
        <Plus className="tm-icon tm-icon--sm" aria-hidden="true" />
      </button>

      {listOpen && (
        <div
          className={TM_UI.canvasZoomPresets}
          data-tm-canvas-zoom-presets=""
          role="menu"
          aria-label="缩放比例"
        >
          {PRESET_PERCENTS.map((preset) => (
            <button
              key={preset}
              type="button"
              role="menuitem"
              data-tm-canvas-zoom-preset={preset}
              data-active={percent === preset ? 'true' : undefined}
              aria-current={percent === preset ? 'true' : undefined}
              className={percent === preset ? TM_UI.canvasZoomPresetActive : TM_UI.canvasZoomPreset}
              onClick={() => { apply(preset); setListOpen(false) }}
            >
              {preset}%
            </button>
          ))}
        </div>
      )}
    </div>
  )
})
