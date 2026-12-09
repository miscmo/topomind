/**
 * 覆盖层几何服务 —— 交互路径零强制同步布局。
 *
 * 【为什么需要它】
 * `useLayoutEffect` 里读 `getBoundingClientRect()` 是一道 Forced Synchronous
 * Layout 栅栏：它把「等整份文档排版完成」直接塞进 React commit 阶段，而 commit
 * 又常常由 mousedown / contextmenu 之类的输入事件同步触发。渲染引擎一旦有
 * 冷态一次性初始化没结清，第一个这么写的浮层就要替整个应用付账，且付款人
 * 由 CSS / 定位细节随机决定，写代码时看不出来。
 *
 * 【契约】
 * 1. 组件只订阅数值（useSyncExternalStore），永远不在 commit 阶段或事件回调里读布局。
 * 2. 全应用共享一个 ResizeObserver，测量统一在 rAF 合帧回调里做；同一帧内
 *    任意多个浮层的尺寸变化只结算一次。
 * 3. 唯一允许在 commit 阶段触发 forced layout 的，是 startupLayoutSettlement
 *    启动归位那一次：它故意把冷态成本钉在启动阶段，交互路径不得复用。
 *
 * 新增浮层请用 useOverlayGeometry，不要再写 `useLayoutEffect + getBoundingClientRect`。
 */
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'

export interface OverlayGeometry {
  width: number
  height: number
  left: number
  top: number
  right: number
  bottom: number
}

type GeometryElement = HTMLElement & { __tmOverlayGeometryId?: number }

interface Registration {
  element: GeometryElement
  boundarySelector: string
  snapshot: OverlayGeometry
  listeners: Set<() => void>
}

function viewportGeometry(): OverlayGeometry {
  const w = typeof window === 'undefined' ? 0 : window.innerWidth
  const h = typeof window === 'undefined' ? 0 : window.innerHeight
  return { width: 0, height: 0, left: 0, top: 0, right: w, bottom: h }
}

const registry = new Map<number, Registration>()
const dirty = new Set<number>()
let nextId = 1
let sharedObserver: ResizeObserver | null = null
let frameHandle = 0
let windowResizeBound = false

function measure(reg: Registration): OverlayGeometry {
  const rect = reg.element.getBoundingClientRect()
  const boundary = reg.boundarySelector
    ? document.querySelector(reg.boundarySelector)
    : null
  const bounds = boundary?.getBoundingClientRect()
  return {
    width: rect.width,
    height: rect.height,
    left: bounds?.left ?? 0,
    top: bounds?.top ?? 0,
    right: bounds?.right ?? window.innerWidth,
    bottom: bounds?.bottom ?? window.innerHeight,
  }
}

function sameGeometry(a: OverlayGeometry, b: OverlayGeometry): boolean {
  return a.width === b.width && a.height === b.height
    && a.left === b.left && a.top === b.top
    && a.right === b.right && a.bottom === b.bottom
}

function flush(): void {
  frameHandle = 0
  const ids = [...dirty]
  dirty.clear()
  for (const id of ids) {
    const reg = registry.get(id)
    if (!reg || !reg.element.isConnected) continue
    const next = measure(reg)
    if (sameGeometry(reg.snapshot, next)) continue
    reg.snapshot = next
    for (const listener of reg.listeners) listener()
  }
}

function scheduleFlush(): void {
  if (frameHandle) return
  frameHandle = requestAnimationFrame(flush)
}

function markDirty(id: number): void {
  dirty.add(id)
  scheduleFlush()
}

function ensureObserver(): void {
  if (typeof window === 'undefined') return
  if (!windowResizeBound) {
    windowResizeBound = true
    window.addEventListener('resize', () => {
      for (const id of registry.keys()) dirty.add(id)
      scheduleFlush()
    })
  }
  if (sharedObserver || typeof ResizeObserver === 'undefined') return
  sharedObserver = new ResizeObserver((entries) => {
    for (const entry of entries) {
      const id = (entry.target as GeometryElement).__tmOverlayGeometryId
      if (id) dirty.add(id)
    }
    scheduleFlush()
  })
}

/**
 * 订阅一个浮层元素的尺寸 + 可用边界。
 * `active=false` 时不观测（元素未挂载），返回上一次的几何值作首帧估算。
 */
export function useOverlayGeometry(
  elementRef: { current: HTMLElement | null },
  options: {
    active: boolean
    boundarySelector?: string
    /** 首帧（尚未测量）的估算值，避免菜单在拿到真实尺寸前贴到窗口右/下边缘。 */
    fallback?: Partial<OverlayGeometry>
  },
): OverlayGeometry {
  const [id] = useState(() => nextId++)
  const boundarySelector = options.boundarySelector ?? ''
  // fallback 只取原始值，避免调用方的对象字面量让 subscribe / getSnapshot 每帧换引用。
  const fallbackWidth = options.fallback?.width ?? 0
  const fallbackHeight = options.fallback?.height ?? 0
  const initialGeometry = useMemo<OverlayGeometry>(
    () => ({ ...viewportGeometry(), width: fallbackWidth, height: fallbackHeight }),
    [fallbackWidth, fallbackHeight],
  )

  const subscribe = useCallback((listener: () => void) => {
    let reg = registry.get(id)
    if (!reg) {
      // 首次订阅时元素可能还没进 DOM（useSyncExternalStore 早于 effect），
      // 用占位注册，effect 里补上真实元素。
      reg = {
        element: document.createElement('div') as GeometryElement,
        boundarySelector,
        snapshot: { ...viewportGeometry(), width: fallbackWidth, height: fallbackHeight },
        listeners: new Set(),
      }
      registry.set(id, reg)
    }
    reg.listeners.add(listener)
    return () => { reg?.listeners.delete(listener) }
  }, [id, boundarySelector, fallbackWidth, fallbackHeight])

  const getSnapshot = useCallback(
    () => registry.get(id)?.snapshot ?? initialGeometry,
    [id, initialGeometry],
  )
  const geometry = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  useEffect(() => {
    if (!options.active) return
    const el = elementRef.current as GeometryElement | null
    if (!el) return
    ensureObserver()
    let reg = registry.get(id)
    if (!reg) {
      reg = { element: el, boundarySelector, snapshot: initialGeometry, listeners: new Set() }
      registry.set(id, reg)
    } else {
      reg.element = el
      reg.boundarySelector = boundarySelector
    }
    el.__tmOverlayGeometryId = id
    sharedObserver?.observe(el)
    // 内容/菜单类型变化不一定改变尺寸，但都要重新确认一次边界；合帧后只结算一次。
    markDirty(id)
    return () => { sharedObserver?.unobserve(el) }
  }, [id, options.active, boundarySelector, elementRef, initialGeometry])

  // 每次渲染后都排一次测量：菜单项切换可能改变高度，ResizeObserver 的通知
  // 在节流窗口里不一定派发。这里只在 rAF 合帧里做，绝不落在 commit 阶段。
  useEffect(() => {
    if (options.active) markDirty(id)
  })

  return geometry
}
