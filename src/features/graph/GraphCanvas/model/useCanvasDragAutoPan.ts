/**
 * 「拖节点 / 拖组贴边自动滚」的手势层（2026-12-16）。
 *
 * 【要解决的两个手感问题】
 *  1. 拖到窗口贴边时画布不滚：节点 / 组一贴边就卡住，拖不出窗口范围；
 *  2. 往回拖时画布却自动缩小：包围盒实时收缩 ⇒ spacer 变短 ⇒ 浏览器把
 *     scrollLeft/Top 钳回新上界 ⇒ 屏幕内容整体跳一下（由 GraphCanvas 的
 *     单调 floor 解决，本 hook 只负责「滚」）。
 *
 * 【硬契约：镜头只能由 scroll 驱动】
 * 这里**只写 host.scrollLeft / scrollTop**，绝不 setViewport / panBy。
 * transform 由 CanvasScrollFrame 的 scroll → transform 同步跟上，
 * 与滚轮、拖滚动条、空白拖拽平移共用同一条真源。
 *
 * 【为什么要在下一帧补发合成事件】
 * xyflow 的 XYDrag 每帧用「**绝对指针 client 坐标 + 当前 transform**」重算节点
 * 位置（getPointerPosition），组手势的 useGroupGesture 也是每帧
 * `screenToFlowPosition(client)` 重算。指针停在边缘不动时没有新事件，
 * 节点就停在原世界坐标不动 —— 滚动只会让节点在屏幕上「被镜头带走」。
 * 所以每帧滚完之后必须**再喂一次同坐标的 move 事件**，让它们按新 transform
 * 重算：节点 / 组于是始终跟手，屏幕上不动、世界坐标持续外扩。
 *
 * 顺序必须是「本帧滚 → 下一帧补发」：scroll 事件在渲染更新阶段才派发，
 * transform 要等它走完 syncFromScroll 才会变；同帧补发会读到旧 transform，
 * 补发等于没补。
 *
 * 【为什么发 pointermove + mousemove 两条】
 * 组手势监听 window 的 pointermove（按 pointerId 过滤会话）；
 * xyflow 走 d3-drag，d3 把 mousemove / mouseup 挂在 `select(event.view)`（= window）
 * 上，且 mousemove 不校验 buttons。两条都发才能同时喂饱两条链路。
 * 合成事件必须带 pointerId（组手势过滤）与 view: window（d3 的 select(event.view)）。
 *
 * 【安全网】xyflow 的 abort 路径不回调 onNodeDragStop、组手势没有
 * setPointerCapture（窗口外松手收不到 pointerup），所以这里统一用
 * blur / Escape / pointerup / pointercancel / 「pointermove 但 buttons === 0」
 * 把会话 reset 归零，绝不让跟随循环变成常驻。
 */
import { useEffect } from 'react'
import { subscribeInput } from '../../../../shared/input/inputBus.ts'
import {
  CANVAS_DRAG_AUTOPAN_EDGE_ZONE_PX,
  isAutoScrolling,
  planCanvasAutoScroll,
} from '../../../../domain/graph/canvasAutoScroll'
import { resetCanvasDragSession, useCanvasDragSessionActive } from './canvasDragSession'

/** 没有真实 pointermove 可参考时的兜底指针 id（鼠标主指针恒为 1）。 */
const FALLBACK_POINTER_ID = 1

interface SyntheticMove {
  x: number
  y: number
  pointerId: number
}

/** 同坐标补发：先 pointermove（组手势），再 mousemove（d3-drag / xyflow）。 */
function dispatchSyntheticMove(move: SyntheticMove): void {
  const base = {
    clientX: move.x,
    clientY: move.y,
    screenX: move.x,
    screenY: move.y,
    buttons: 1,
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
  }
  try {
    window.dispatchEvent(new PointerEvent('pointermove', {
      ...base,
      button: -1,
      pointerId: move.pointerId,
      pointerType: 'mouse',
      isPrimary: true,
    }))
  } catch {
    // 老环境没有 PointerEvent 构造器：组手势这一帧不跟随，xyflow 仍能跟上。
  }
  window.dispatchEvent(new MouseEvent('mousemove', { ...base, button: 0 }))
}

export function useCanvasDragAutoPan(
  containerRef: React.RefObject<HTMLDivElement | null>,
): void {
  const active = useCanvasDragSessionActive()

  useEffect(() => {
    if (!active) return
    let raf = 0
    let hasPointer = false
    let lastX = 0
    let lastY = 0
    let lastPointerId = FALLBACK_POINTER_ID
    let pending: SyntheticMove | null = null
    /** 【2026-12-19 拖节点热帧】宿主与包围盒都只解析一次：以前每帧都 querySelector +
     *  getBoundingClientRect，普通拖节点（没贴边）也会每帧付一次布局读取成本。
     *  宿主失联时重取；窗口 / 面板 resize 时清掉缓存重测。 */
    let cachedHost: HTMLElement | null = null
    let cachedRect: DOMRect | null = null
    const resolveHost = (): HTMLElement | null => {
      if (cachedHost && cachedHost.isConnected) return cachedHost
      cachedHost = containerRef.current?.querySelector('[data-tm-canvas-scroll-host]') as HTMLElement | null
      cachedRect = null
      return cachedHost
    }

    const onPointerMove = (event: PointerEvent) => {
      // 自己补发的合成事件坐标与上一次完全一致，不需要再当「新读数」处理。
      if (!event.isTrusted) return
      // 收不到 pointerup 的兜底：鼠标已经松开却还在发 move ⇒ 手势早就结束了。
      if (event.buttons === 0) {
        resetCanvasDragSession()
        return
      }
      lastX = event.clientX
      lastY = event.clientY
      hasPointer = true
      if (typeof event.pointerId === 'number') lastPointerId = event.pointerId
    }
    const onEnd = () => resetCanvasDragSession()

    const step = () => {
      raf = window.requestAnimationFrame(step)
      // 1) 先补发上一帧滚动对应的合成事件：此刻 transform 已经跟上。
      if (pending) {
        const move = pending
        pending = null
        dispatchSyntheticMove(move)
      }
      if (!hasPointer) return
      const host = resolveHost()
      if (!host) return
      if (!cachedRect) cachedRect = host.getBoundingClientRect()
      // 2) 贴边感应带：指针进入边缘 40px 就开始滚，越靠边越快；四向对称，
      //    左 / 上方向在还有可滚距离时同样往回滚（滚不动时浏览器自己钳住）。
      const delta = planCanvasAutoScroll(
        { x: lastX, y: lastY },
        cachedRect,
        { edgeZone: CANVAS_DRAG_AUTOPAN_EDGE_ZONE_PX },
      )
      if (!isAutoScrolling(delta)) return
      const beforeLeft = host.scrollLeft
      const beforeTop = host.scrollTop
      host.scrollLeft = beforeLeft + delta.dx
      host.scrollTop = beforeTop + delta.dy
      // 3) 真的滚动了才补发：滚不动（贴死 0 或上界）时补发只会空转。
      if (Math.abs(host.scrollLeft - beforeLeft) < 0.5 && Math.abs(host.scrollTop - beforeTop) < 0.5) return
      pending = { x: lastX, y: lastY, pointerId: lastPointerId }
    }

    raf = window.requestAnimationFrame(step)
    // 只观测不仲裁：订阅输入总线 observer 档位，不再自己挂 window 捕获监听。
    const unsubscribe = subscribeInput({
      id: 'canvas-drag-autopan',
      phase: 'observer',
      types: ['pointermove', 'pointerup', 'pointercancel', 'keydown', 'windowblur', 'resize'],
      handle: (ctx) => {
        switch (ctx.type) {
          case 'pointermove': onPointerMove(ctx.event as PointerEvent); break
          case 'keydown':
            if ((ctx.event as KeyboardEvent).key === 'Escape') resetCanvasDragSession()
            break
          case 'resize':
            // 宿主尺寸 / 位置变了：下一帧重新测一次包围盒。
            cachedRect = null
            break
          default: onEnd(); break
        }
      },
    })
    return () => {
      unsubscribe()
      // 跟随循环必须跟着会话一起收：松手后还在滚会把镜头带离用户松手的位置。
      if (raf) window.cancelAnimationFrame(raf)
      raf = 0
      pending = null
    }
  }, [active, containerRef])
}
