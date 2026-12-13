/**
 * 「固定左上角」模式的**画布空白拖拽平移**（2026-12-12）。
 *
 * 【为什么写 scroll 而不是开 panOnDrag】固定模式的镜头唯一真源是原生滚动条的
 * scrollLeft / scrollTop：CanvasScrollFrame.syncFromScroll 把它换算成 viewport，
 * clampScrollOffset / clampFixedViewport 再把任意来源的 transform 投影回合法域。
 * 一旦开 xyflow 的 panOnDrag，d3-zoom 会直接写 transform 绕过滚动条，
 * 正是「无限网格向负世界漂移、滚动条却到不了那片区域」的老根因。
 * 所以这里只做一件事：把指针位移换成 scroll 位置；范围由浏览器自身的
 * [0, scrollWidth − clientWidth] 与 syncFromScroll 的 clamp 共同钳死，
 * 不在这里另算一份上界，也不会把越界量累积进下一次手势。
 *
 * 【起点绝对位置重算】每帧都用「按下时的 scroll ± 总位移」而不是累加增量，
 * 浏览器把 scroll 量化到设备像素也不会逐帧漂；拖到边界后反向拖能立刻跟手。
 *
 * 【落点仲裁】只认画布空白层；节点 / 连线 / 手柄 / 组控件 / 浮层 / 输入 /
 * 标头 / 滚动条 / 缩放控件一律保留自己的交互。修饰键让给表格格选区，
 * 空格组感知态让给编组层级（window 捕获阶段的组手势会先 stopPropagation）。
 * 拖完吞掉浏览器补发的那一次 click，否则 onPaneClick 会清掉已有选中。
 */
import { useEffect, useRef, type RefObject } from 'react'

/** 空白命中：这些层都在 pane 内，且没有自己的指针语义。 */
const PAN_BLANK_SELECTOR = [
  '.react-flow__pane', '.react-flow__viewport', '.react-flow__background',
  '.react-flow__edges', '.react-flow__connections',
].join(', ')

/** 保留自身交互的落点：命中任何一个都不启动平移。 */
const PAN_BLOCKED_SELECTOR = [
  '.react-flow__node', '.react-flow__edge', '.react-flow__handle',
  '.react-flow__resize-control', '.react-flow__panel',
  '.react-flow__nodesselection', '.react-flow__selection',
  '[data-tm-group-frames]', '[data-tm-group-selection-overlay]',
  '[data-tm-group-resize-handle]', '[data-tm-cell-range-rect]',
  '[data-tm-context-menu]', '[data-tm-context-menu-item]',
  'input', 'textarea', 'select', '[contenteditable]', '[role="textbox"]',
  '[data-tm-container-surface="active"]',
].join(', ')

/** 小于这个位移仍算单击：不吞 click、不写 scroll、不给 grabbing 光标。 */
const PAN_DRAG_THRESHOLD_PX = 3

interface PanSession {
  pointerId: number
  startX: number
  startY: number
  startLeft: number
  startTop: number
  dragging: boolean
}

function isBlankPane(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if (!target.closest(PAN_BLANK_SELECTOR)) return false
  return !target.closest(PAN_BLOCKED_SELECTOR)
}

/** 与格选区同构：只吞紧随手势的那一次 click，120ms 后自动摘除。 */
function suppressFollowUpClick(): void {
  let timer = 0
  const cleanup = () => {
    window.removeEventListener('click', onClick, true)
    window.clearTimeout(timer)
  }
  const onClick = (event: MouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
    cleanup()
  }
  timer = window.setTimeout(cleanup, 120)
  window.addEventListener('click', onClick, true)
}

/** 只在滚动外壳里挂载，外壳之外不注册任何监听。 */
export function useFixedCanvasPanGesture(hostRef: RefObject<HTMLDivElement | null>): void {
  const sessionRef = useRef<PanSession | null>(null)

  useEffect(() => {
    const host = hostRef.current
    if (!host) return

    const finish = (dragging: boolean) => {
      sessionRef.current = null
      host.removeAttribute('data-tm-canvas-pan-dragging')
      host.style.userSelect = ''
      if (dragging) suppressFollowUpClick()
    }

    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0 || event.pointerType !== 'mouse') return
      // Shift / Ctrl / ⌘ 是格选区；Alt 留给系统手势。
      if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return
      // 空格按住 = 组感知态：整块组矩形要可选 / 可拖，画布不抢这一手势。
      if (document.querySelector('.react-flow[data-tm-group-scope="true"]')) return
      if (!isBlankPane(event.target)) return
      sessionRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startLeft: host.scrollLeft,
        startTop: host.scrollTop,
        dragging: false,
      }
    }

    const onPointerMove = (event: PointerEvent) => {
      const session = sessionRef.current
      if (!session || event.pointerId !== session.pointerId) return
      const dx = event.clientX - session.startX
      const dy = event.clientY - session.startY
      if (!session.dragging) {
        if (Math.hypot(dx, dy) < PAN_DRAG_THRESHOLD_PX) return
        session.dragging = true
        host.setAttribute('data-tm-canvas-pan-dragging', 'true')
        host.style.userSelect = 'none'
      }
      // 抓住画布拖：指针右移 ⇒ 内容右移 ⇒ viewport.x 增大 ⇒ scrollLeft 减小。
      // 不钳制、不累加：浏览器与 syncFromScroll 的 clampScrollOffset 才是上界真源。
      const left = session.startLeft - dx
      const top = session.startTop - dy
      if (Math.abs(host.scrollLeft - left) > 0.5) host.scrollLeft = left
      if (Math.abs(host.scrollTop - top) > 0.5) host.scrollTop = top
    }

    const onPointerUp = (event: PointerEvent) => {
      const session = sessionRef.current
      if (!session || event.pointerId !== session.pointerId) return
      finish(session.dragging)
    }
    const onPointerCancel = () => {
      if (!sessionRef.current) return
      finish(sessionRef.current.dragging)
    }

    // 捕获阶段挂在滚动宿主上：早于 GraphCanvas 根容器的格选区监听，
    // 晚于 window 捕获阶段的组层级手势；三者不互相 stopPropagation。
    host.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('pointermove', onPointerMove, true)
    window.addEventListener('pointerup', onPointerUp, true)
    window.addEventListener('pointercancel', onPointerCancel, true)
    return () => {
      host.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('pointermove', onPointerMove, true)
      window.removeEventListener('pointerup', onPointerUp, true)
      window.removeEventListener('pointercancel', onPointerCancel, true)
      finish(false)
    }
  }, [hostRef])
}
