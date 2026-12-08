/**
 * 画布镜头读数的运行时通道（高频状态外置）。
 *
 * 背景：缩放 / 平移时 viewport.zoom 每帧都变。旧实现把它放进
 * GraphCanvas 的 React state，于是**每一帧**都会：
 *   1. 重渲染 GraphCanvas（ReactFlow 不是 memo 组件，整棵 JSX 重新构造）；
 *   2. 重跑 StoreUpdater 的受追踪 props 比较（见 GraphCanvas.tsx 文件头注释）；
 *   3. 重跑 useSemanticLod / applyLodNodeHidden 等全图派生。
 * 一次 O(1) 的 transform 更新因此被放大成 O(N) 的协调工作。
 *
 * 现在读数走 useSyncExternalStore：只有真正展示比例的三个小组件订阅它，
 * 画布主体在整个手势期间保持零重渲染。容器上的
 * `data-tm-canvas-zoom-percent` 语义属性由 bindCanvasZoomPercentHost
 * 直接写 DOM（回归脚本的唯一读数源），同样不经过 React。
 *
 * 契约：读数、阈值、换算公式一律沿用 zoomScale，不改任何显示语义。
 */
import { useSyncExternalStore } from 'react'
import { formatZoomPercent, ZOOM_REFERENCE } from '../../../../domain/graph/zoomScale'

/** 与旧 updateZoomLevel 相同的浮点尾数阈值。 */
const ZOOM_EPSILON = 0.001

let currentZoom = ZOOM_REFERENCE
const listeners = new Set<() => void>()
const percentHosts = new Set<HTMLElement>()

function notify(): void {
  const percent = formatZoomPercent(currentZoom)
  for (const host of percentHosts) {
    if (host.getAttribute('data-tm-canvas-zoom-percent') !== percent) {
      host.setAttribute('data-tm-canvas-zoom-percent', percent)
    }
  }
  for (const listener of listeners) listener()
}

/** 每帧调用：值没跨过阈值就完全不通知，缩放期间零 React 更新。 */
export function publishCanvasZoom(nextZoom: number): void {
  if (!Number.isFinite(nextZoom)) return
  if (Math.abs(nextZoom - currentZoom) <= ZOOM_EPSILON) return
  currentZoom = nextZoom
  notify()
}

export function getCanvasZoom(): number {
  return currentZoom
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** 只给展示比例的小组件用；返回原始 raw zoom，显示换算交给 formatZoomPercent。 */
export function useCanvasZoom(): number {
  return useSyncExternalStore(subscribe, getCanvasZoom, getCanvasZoom)
}

/**
 * 把 `data-tm-canvas-zoom-percent` 绑到画布根容器。
 * 该容器同时也是 CanvasZoomBridge 的 __tmZoomTo / __tmResetViewport 宿主，
 * 直写属性不会与 React 的 props 管理冲突（JSX 里不再声明它）。
 */
export function bindCanvasZoomPercentHost(host: HTMLElement | null): () => void {
  if (!host) return () => {}
  percentHosts.add(host)
  host.setAttribute('data-tm-canvas-zoom-percent', formatZoomPercent(currentZoom))
  return () => { percentHosts.delete(host) }
}
