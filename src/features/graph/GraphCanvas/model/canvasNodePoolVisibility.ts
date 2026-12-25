/**
 * 节点池可见性（DOM 直写，零 React 开销）。
 *
 * 【为什么需要】可见性窗口换批时，React 要在同一帧 mount/unmount 上百个节点，
 * 连带整层 paint / Layerize。实验（profile-canvas-large-room --scenario=pooled）
 * 证明：**已挂载但 visibility:hidden 的节点不产生 paint chunk** —— 895 个节点
 * 全部挂载、窗口外 376~644 个隐藏时，纯 compositor 平移的 Layerize 反而比
 * frozen 基线更低（314/195/153ms vs 756ms）。因此把「挂载」与「可见」拆开：
 *  - 池窗口（大）决定 React 挂载哪些节点，换批频率低；
 *  - 可见窗口（小）由这里每帧直写 visibility 切换，不触发任何 React 渲染。
 *
 * 节点世界坐标从节点元素的 style.transform 读取（React Flow NodeWrapper 恒写
 * `translate(x,y)`），因此本模块不需要节点数据，也不订阅任何 store。
 *
 * 【刻意不处理边】边是 SVG `<g>`，没有 offsetWidth/offsetHeight，读几何要 getBBox
 * （强制同步布局且更贵）；边层继续用可见性窗口批量换批。
 *
 * 【与 React 的关系】节点 wrapper 不再内联写 visibility（保持 CSS 默认可见），
 * 可见性完全由本模块直写；池窗口换批在 layout effect 里、绘制前完成隐藏。
 * 拖动 / resize 会改 wrapper 的内联 transform / 宽高：这里按内联字符串变化增量
 * 刷新缓存几何，避免缓存坐标过期导致可见性判断错误或刻意隐藏失效。
 */
import { useLayoutEffect } from 'react'
import type { RefObject } from 'react'
import { subscribeVisualViewport } from './canvasViewportRuntime'
import {
  getCanvasVisibleWorldRect,
  type CanvasVisibilityRect,
} from './useCanvasVisibilityWindow'

const TRANSLATE_RE = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/

interface NodeElementEntry {
  element: HTMLElement
  transformRaw: string
  x: number
  y: number
  widthRaw: string
  heightRaw: string
  width: number
  height: number
  /** 当前是否可见；null 表示尚未写过，避免首帧重复写。 */
  visible: boolean | null
}

const cacheByHost = new WeakMap<HTMLElement, NodeElementEntry[]>()

/**
 * 重建元素缓存：池窗口换批（节点 DOM 增删）后调用一次。
 *
 * 【尺寸读取必须避免强制同步布局】offsetWidth/offsetHeight 会强制 flush 布局，
 * 池换批帧里与数百个节点挂载挤在一起，实测把该帧从 ~90ms 推到 ~200ms。
 * 节点 wrapper 已把节点尺寸内联写进 style.width/height，读 style
 * 不触发布局；只有内联样式缺失（理论上不会发生）才回落 offsetWidth。
 */
function readElementGeometry(element: HTMLElement): {
  transformRaw: string
  x: number
  y: number
  widthRaw: string
  heightRaw: string
  width: number
  height: number
} {
  const transformRaw = element.style.transform || ''
  const match = TRANSLATE_RE.exec(transformRaw)
  const widthRaw = element.style.width
  const heightRaw = element.style.height
  const inlineWidth = Number.parseFloat(widthRaw)
  const inlineHeight = Number.parseFloat(heightRaw)
  return {
    transformRaw,
    x: match ? Number(match[1]) : Number.NaN,
    y: match ? Number(match[2]) : Number.NaN,
    widthRaw,
    heightRaw,
    width: Number.isFinite(inlineWidth) ? inlineWidth : element.offsetWidth,
    height: Number.isFinite(inlineHeight) ? inlineHeight : element.offsetHeight,
  }
}

export function rebuildCanvasNodePoolCache(host: HTMLElement): void {
  const entries: NodeElementEntry[] = []
  for (const element of host.querySelectorAll<HTMLElement>('.react-flow__node')) {
    const geometry = readElementGeometry(element)
    if (!Number.isFinite(geometry.x) || !Number.isFinite(geometry.y)) continue
    entries.push({
      element,
      transformRaw: geometry.transformRaw,
      x: geometry.x,
      y: geometry.y,
      widthRaw: geometry.widthRaw,
      heightRaw: geometry.heightRaw,
      width: geometry.width,
      height: geometry.height,
      visible: null,
    })
  }
  cacheByHost.set(host, entries)
}

/** 拖动 / resize 后按内联样式字符串变化增量刷新单元素几何（只读 style，不触发布局）。 */
function refreshEntryGeometry(entry: NodeElementEntry): void {
  const element = entry.element
  const transformRaw = element.style.transform || ''
  if (transformRaw !== entry.transformRaw) {
    entry.transformRaw = transformRaw
    const match = TRANSLATE_RE.exec(transformRaw)
    if (match) {
      entry.x = Number(match[1])
      entry.y = Number(match[2])
    }
  }
  const widthRaw = element.style.width
  const heightRaw = element.style.height
  if (widthRaw === entry.widthRaw && heightRaw === entry.heightRaw) return
  entry.widthRaw = widthRaw
  entry.heightRaw = heightRaw
  const inlineWidth = Number.parseFloat(widthRaw)
  const inlineHeight = Number.parseFloat(heightRaw)
  entry.width = Number.isFinite(inlineWidth) ? inlineWidth : element.offsetWidth
  entry.height = Number.isFinite(inlineHeight) ? inlineHeight : element.offsetHeight
}

/** 按可见窗口切换节点显隐；每帧调用，只写发生变化的元素。 */
export function applyCanvasNodePoolVisibility(host: HTMLElement, rect: CanvasVisibilityRect): void {
  const entries = cacheByHost.get(host)
  if (!entries) return
  for (const entry of entries) {
    refreshEntryGeometry(entry)
    const visible = entry.x + entry.width > rect.left
      && entry.x < rect.right
      && entry.y + entry.height > rect.top
      && entry.y < rect.bottom
    if (entry.visible === visible) continue
    entry.visible = visible
    entry.element.style.visibility = visible ? '' : 'hidden'
  }
}

/** 池卸载 / 房间切换时清空，避免持有已脱离文档的元素。 */
export function resetCanvasNodePoolCache(host: HTMLElement): void {
  cacheByHost.delete(host)
}

/**
 * 订阅视觉视口，每帧把可见窗口写进节点 visibility。
 * poolKey 变化（池窗口换批）时重建元素缓存；用 layout effect 保证新挂载节点
 * 在绘制前就按可见窗口隐藏，不会先可见一帧再被隐藏。
 */
export function useCanvasNodePoolVisibility(
  scope: string,
  hostRef: RefObject<HTMLElement | null>,
  poolKey: unknown,
): void {
  useLayoutEffect(() => {
    const host = hostRef.current
    if (!host) return
    rebuildCanvasNodePoolCache(host)
    const apply = () => {
      const rect = getCanvasVisibleWorldRect(scope)
      if (rect) applyCanvasNodePoolVisibility(host, rect)
    }
    apply()
    const unsubscribe = subscribeVisualViewport(scope, apply)
    return () => {
      unsubscribe()
      resetCanvasNodePoolCache(host)
    }
  }, [scope, hostRef, poolKey])
}
