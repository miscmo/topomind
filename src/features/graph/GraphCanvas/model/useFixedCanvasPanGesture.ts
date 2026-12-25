/**
 * 「固定左上角」模式的画布拖拽平移（2026-12-12；2026-12-21 扩为三种入口）。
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
 * 【三入口】
 *  1. `canvas-fixed-pan`（gesture / 50）：空白拖拽平移。只认画布空白层；节点 / 连线 /
 *     手柄 / 组控件 / 浮层 / 输入 / 标头 / 滚动条 / 缩放控件一律保留自己的交互。
 *     修饰键让给表格格选区；
 *  2. 中键拖拽平移（同一订阅内 button === 1）：任何模式都能用，落点不限空白与节点，
 *     只避开画布浮层类控件；用 pointerdown preventDefault + 宿主 mousedown / auxclick
 *     兜底阻止浏览器中键自动滚动；
 *  3. `canvas-reading-pan`（gesture / 120）：阅读模式（按住 Space）下的左键拖拽平移。
 *     优先级高于组手势（100）与空白平移（50）：按住空格时整块画布都是可拖表面，
 *     节点 / 连线 / 组覆盖层在 CSS 层 pointer-events:none，pointerdown 由这里先消费，
 *     组手势 / 格选区 / 普通空白平移都收不到这一手势。点击（未过阈值）也整次吞掉，
 *     不选中、不取消选中、不弹右键菜单；松手/取消时一律抑制补发的 click。
 *     松开空格时若正在拖拽，手势继续到 pointerup 再收口，避免视口中途跳变。
 *
 * 【起点绝对位置重算】每帧都用「按下时的 scroll ± 总位移」而不是累加增量，
 * 浏览器把 scroll 量化到设备像素也不会逐帧漂；拖到边界后反向拖能立刻跟手。
 * 【落点仲裁】构件的交互由选择器显式声明，不靠 DOM 层级碰运气。
 */
import { useEffect, useRef, type RefObject } from 'react'
import { subscribeInput } from '../../../../shared/input/inputBus.ts'
import { suppressFollowUpClick } from '../../../../shared/input/suppressFollowUpClick.ts'
import { isCanvasReadingModeActive } from './canvasReadingMode'
import { getVisualScrollApplier } from './canvasPanRuntime'

/** 空白命中：这些层都在 pane 内，且没有自己的指针语义。 */
const PAN_BLANK_SELECTOR = [
  '.react-flow__pane', '.react-flow__viewport', '.react-flow__background',
  '.react-flow__edges', '.react-flow__connections',
].join(', ')

/** 保留自身交互的落点：命中任何一个都不启动空白拖拽平移。 */
const PAN_BLOCKED_SELECTOR = [
  '.react-flow__node', '.react-flow__edge', '.react-flow__handle',
  '.react-flow__resize-control', '.react-flow__panel',
  '.react-flow__nodesselection', '.react-flow__selection',
  '[data-tm-group-frames]', '[data-tm-group-selection-overlay]',
  '[data-tm-group-resize-handle]', '[data-tm-cell-range-rect]',
  '[data-tm-context-menu]', '[data-tm-context-menu-item]',
  '[data-tm-group-menu]', '[data-tm-edge-relation-picker]', '[data-tm-edge-relation-editor]',
  'input', 'textarea', 'select', '[contenteditable]', '[role="textbox"]',
  '[data-tm-container-surface="active"]',
].join(', ')

/**
 * 画布自有浮层 / 控件：中键平移与阅读模式平移都必须避开，
 * 否则拖它们会同时触发按钮点击 / 预设列表收起等自身交互。
 * 注意这里刻意不含 `.react-flow__node` / `.react-flow__edge`：
 * 中键与阅读模式要能把节点表面也当拖拽表面。
 */
const PAN_CHROME_SELECTOR = [
  '.react-flow__panel', '.react-flow__nodesselection', '.react-flow__selection',
  '[data-tm-canvas-zoom-control]', '[data-tm-canvas-scrollbar]',
  '[data-tm-room-breadcrumb]', '[data-tm-context-menu]', '[data-tm-context-menu-item]',
  '[data-tm-group-menu]', '[data-tm-edge-relation-picker]', '[data-tm-edge-relation-editor]',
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
  /** 无论是否越过拖拽阈值，松手都吞掉补发 click（阅读模式的单击必须完全惰性）。 */
  inertClick: boolean
}

function isBlankPane(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if (!target.closest(PAN_BLANK_SELECTOR)) return false
  return !target.closest(PAN_BLOCKED_SELECTOR)
}

function isChromeTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return !!target.closest(PAN_CHROME_SELECTOR)
}

/** 只在滚动外壳里挂载，外壳之外不注册任何监听。 */
export function useFixedCanvasPanGesture(hostRef: RefObject<HTMLDivElement | null>, tabId?: string): void {
  /** 空白拖拽 / 中键拖拽会话。 */
  const sessionRef = useRef<PanSession | null>(null)
  /** 阅读模式左键拖拽会话：与上者互不干扰（一次指针只会有一个会话）。 */
  const readingSessionRef = useRef<PanSession | null>(null)

  useEffect(() => {
    const host = hostRef.current
    if (!host) return

    // 拖拽期禁选用捕获阶段截断 selectstart：不写 host/body 的继承型 user-select，
    // 避免每次开始/结束拖拽让整棵画布节点子树重算样式。
    let selectGuardActive = false
    const preventSelectStart = (event: Event) => {
      if (event.cancelable) event.preventDefault()
    }
    const enableSelectGuard = () => {
      if (selectGuardActive) return
      selectGuardActive = true
      document.addEventListener('selectstart', preventSelectStart, true)
    }
    const disableSelectGuard = () => {
      if (!selectGuardActive) return
      selectGuardActive = false
      document.removeEventListener('selectstart', preventSelectStart, true)
    }

    // 拖拽位移按 rAF 合并：高回报率鼠标 / 触控板的多次 pointermove 只落一次
    // scrollLeft/Top 写入；浏览器随后派发一次 scroll 事件驱动 viewport 同步。
    const readScrollOffset = () => {
      const applier = tabId ? getVisualScrollApplier(tabId) : null
      return applier ? applier.getOffset() : { left: host.scrollLeft, top: host.scrollTop }
    }

    let pendingScroll: { left: number; top: number } | null = null
    let scrollRaf = 0
    const applyPendingScroll = () => {
      scrollRaf = 0
      const next = pendingScroll
      pendingScroll = null
      if (!next) return
      const applier = tabId ? getVisualScrollApplier(tabId) : null
      if (applier) {
        applier.scrollTo(next.left, next.top)
        return
      }
      if (Math.abs(host.scrollLeft - next.left) > 0.5) host.scrollLeft = next.left
      if (Math.abs(host.scrollTop - next.top) > 0.5) host.scrollTop = next.top
    }
    const flushPendingScroll = () => {
      if (scrollRaf) {
        cancelAnimationFrame(scrollRaf)
        scrollRaf = 0
      }
      applyPendingScroll()
      const applier = tabId ? getVisualScrollApplier(tabId) : null
      applier?.flush()
    }
    const scheduleScroll = (left: number, top: number) => {
      pendingScroll = { left, top }
      if (scrollRaf) return
      scrollRaf = requestAnimationFrame(applyPendingScroll)
    }

    const finishSession = (target: RefObject<PanSession | null>, dragging: boolean, inertClick: boolean) => {
      const session = target.current
      target.current = null
      flushPendingScroll()
      host.removeAttribute('data-tm-canvas-pan-dragging')
      disableSelectGuard()
      if (dragging || inertClick || session?.inertClick) suppressFollowUpClick()
    }

    const advanceSession = (session: PanSession, event: PointerEvent) => {
      if (event.pointerId !== session.pointerId) return
      const dx = event.clientX - session.startX
      const dy = event.clientY - session.startY
      if (!session.dragging) {
        if (Math.hypot(dx, dy) < PAN_DRAG_THRESHOLD_PX) return
        session.dragging = true
        host.setAttribute('data-tm-canvas-pan-dragging', 'true')
        enableSelectGuard()
      }
      // 抓住画布拖：指针右移 ⇒ 内容右移 ⇒ viewport.x 增大 ⇒ scrollLeft 减小。
      // 不钳制、不累加：浏览器与 syncFromScroll 的 clampScrollOffset 才是上界真源。
      scheduleScroll(session.startLeft - dx, session.startTop - dy)
    }

    const cancelActiveSessions = () => {
      if (sessionRef.current) finishSession(sessionRef, sessionRef.current.dragging, sessionRef.current.inertClick)
      if (readingSessionRef.current) {
        finishSession(readingSessionRef, readingSessionRef.current.dragging, readingSessionRef.current.inertClick)
      }
    }

    // ── 普通订阅：空白左键拖拽平移 + 中键任意落点拖拽平移 ──
    const onPointerDown = (event: PointerEvent, ctx: { consume: (r?: string) => void; requestNativeStop: () => void; requestPreventDefault: () => void }) => {
      if (event.pointerType !== 'mouse') return
      const isMiddle = event.button === 1
      if (!isMiddle && event.button !== 0) return
      // 总线在 window 捕获派发，这里补回「只管滚动宿主内部」的边界。
      if (!host.contains(event.target as Node)) return
      if (isMiddle) {
        if (isChromeTarget(event.target)) return
        cancelActiveSessions()
        ctx.consume('canvas-fixed-pan:middle')
        ctx.requestNativeStop()
        ctx.requestPreventDefault()
        const start = readScrollOffset()
        sessionRef.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          startLeft: start.left,
          startTop: start.top,
          dragging: false,
          inertClick: false,
        }
        return
      }
      // 阅读模式的手势由高优先级订阅接管，这里不再重复处理左键。
      if (isCanvasReadingModeActive()) return
      // Shift / Ctrl / ⌘ 是格选区；Alt 留给系统手势。
      if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return
      if (!isBlankPane(event.target)) return
      cancelActiveSessions()
      const start = readScrollOffset()
      sessionRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startLeft: start.left,
        startTop: start.top,
        dragging: false,
        inertClick: false,
      }
    }

    const onPointerMove = (event: PointerEvent) => {
      const session = sessionRef.current
      if (!session || event.pointerId !== session.pointerId) return
      advanceSession(session, event)
    }

    const onPointerUp = (event: PointerEvent) => {
      const session = sessionRef.current
      if (!session || event.pointerId !== session.pointerId) return
      finishSession(sessionRef, session.dragging, session.inertClick)
    }
    const onPointerCancel = (event: PointerEvent) => {
      const session = sessionRef.current
      if (!session || event.pointerId !== session.pointerId) return
      finishSession(sessionRef, session.dragging, session.inertClick)
    }

    /**
     * 【2026-12-16 输入总线】仲裁顺序显式化：组手势 priority 100 > 平移 50 > 格选区 40。
     * 旧实现靠「window 捕获 → 宿主捕获 → 容器捕获」的 DOM 层级隐式排序，
     * 任何一层改挂载点都会悄悄改变优先级。
     * 【2026-12-21】阅读模式平移 120 > 组手势 100，按住空格时任意落点先归阅读模式。
     */
    const unsubscribe = subscribeInput<PointerEvent>({
      id: 'canvas-fixed-pan',
      phase: 'gesture',
      priority: 50,
      types: ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'windowblur'],
      handle: (ctx) => {
        const event = ctx.event as PointerEvent
        switch (ctx.type) {
          case 'pointerdown': onPointerDown(event, ctx); break
          case 'pointermove': onPointerMove(event); break
          case 'pointerup': onPointerUp(event); break
          case 'pointercancel': onPointerCancel(event); break
          case 'windowblur': cancelActiveSessions(); break
        }
      },
    })

    // ── 阅读模式订阅：按住 Space 时左键在任意非控件落点拖拽平移 ──
    const onReadingPointerDown = (event: PointerEvent, ctx: { consume: (r?: string) => void; requestNativeStop: () => void; requestPreventDefault: () => void }) => {
      if (!isCanvasReadingModeActive()) return
      if (event.button !== 0 || event.pointerType !== 'mouse') return
      if (!host.contains(event.target as Node)) return
      if (isChromeTarget(event.target)) return
      cancelActiveSessions()
      ctx.consume('canvas-reading-pan:pointerdown')
      ctx.requestNativeStop()
      ctx.requestPreventDefault()
      const start = readScrollOffset()
      readingSessionRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startLeft: start.left,
        startTop: start.top,
        dragging: false,
        inertClick: true,
      }
    }

    const onReadingPointerMove = (event: PointerEvent) => {
      const session = readingSessionRef.current
      if (!session || event.pointerId !== session.pointerId) return
      // 窗口外松手收不到 pointerup 的安全网：真实事件但按键已全部松开 ⇒ 立即收口。
      if (event.isTrusted && event.buttons === 0) {
        finishSession(readingSessionRef, session.dragging, session.inertClick)
        return
      }
      advanceSession(session, event)
    }

    const onReadingPointerEnd = (event: PointerEvent) => {
      const session = readingSessionRef.current
      if (!session || event.pointerId !== session.pointerId) return
      finishSession(readingSessionRef, session.dragging, session.inertClick)
    }

    /** 阅读模式下右键菜单同样惰性：不弹节点 / 组 / 空白菜单（浮层控件内除外）。 */
    const onReadingContextMenu = (event: MouseEvent, ctx: { consume: (r?: string) => void; requestNativeStop: () => void; requestPreventDefault: () => void }) => {
      if (!isCanvasReadingModeActive()) return
      if (!host.contains(event.target as Node)) return
      if (isChromeTarget(event.target)) return
      // 走总线消费标记位：组手势（100）与浮层菜单（canvas / 节点右键）据此让路。
      ctx.consume('canvas-reading-pan:contextmenu')
      ctx.requestNativeStop()
      ctx.requestPreventDefault()
    }

    // 中键浏览器默认行为（Windows / Linux 自动滚动、链接粘贴）：pointerdown preventDefault
    // 已挡兼容鼠标事件，这里再兜一层 native mousedown / auxclick，避免平台差异漏网。
    const preventMiddleDefault = (event: MouseEvent) => {
      if (event.button === 1) event.preventDefault()
    }
    host.addEventListener('mousedown', preventMiddleDefault)
    host.addEventListener('auxclick', preventMiddleDefault)

    const unsubscribeReading = subscribeInput({
      id: 'canvas-reading-pan',
      phase: 'gesture',
      priority: 120,
      types: ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'contextmenu', 'windowblur'],
      handle: (ctx) => {
        switch (ctx.type) {
          case 'pointerdown': onReadingPointerDown(ctx.event as PointerEvent, ctx); break
          case 'pointermove': onReadingPointerMove(ctx.event as PointerEvent); break
          case 'pointerup':
          case 'pointercancel': onReadingPointerEnd(ctx.event as PointerEvent); break
          case 'contextmenu': onReadingContextMenu(ctx.event as MouseEvent, ctx); break
          case 'windowblur':
            if (readingSessionRef.current) {
              finishSession(readingSessionRef, readingSessionRef.current.dragging, readingSessionRef.current.inertClick)
            }
            break
        }
      },
    })

    return () => {
      unsubscribe()
      unsubscribeReading()
      host.removeEventListener('mousedown', preventMiddleDefault)
      host.removeEventListener('auxclick', preventMiddleDefault)
      finishSession(sessionRef, false, false)
      finishSession(readingSessionRef, false, false)
      if (scrollRaf) cancelAnimationFrame(scrollRaf)
      scrollRaf = 0
      pendingScroll = null
      disableSelectGuard()
    }
  }, [hostRef, tabId])
}
