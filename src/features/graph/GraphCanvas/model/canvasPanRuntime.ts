/**
 * 「固定左上角」缩放动作的单一运行时入口（无 React，无 store 依赖）。
 *
 * 为什么需要它：放大动作的真正实现在 CanvasScrollFrame 里（它持有原生滚动容器、
 * 内容包围盒和 xyflow 实例，才能做「视口左上角锚定」）；而调用方有两个——
 * 左下角常驻控件与 CanvasZoomBridge 的 GUI 回归桥。两者都拿不到滚动容器，
 * 也不该为了这个再去订阅每帧变化的 transform（会把画布主体拖进重渲染）。
 *
 * 于是这里只有一个注册点、一个调用点：CanvasScrollFrame 挂载时注册 applier，
 * 卸载时注销；自由模式下没有 applier，桥自然回落到原来的 reactFlow.zoomTo。
 *
 * 【2026-12-09 第四轮】程序化定位（搜索 / 容器跳转 / 返回视野 / 复位）同理：
 * 它们原本直接 setCenter / setViewport，绕过了滚动条真源，能写出
 * viewport.x > 0 这类非法偏移。fixed 模式统一走下面的 applyFixedViewport，
 * 由外壳把目标世界点换算成合法 scroll offset 再投影成 viewport（无动画直达）；
 * 自由模式没有 applier，调用方原样回落 setCenter。
 */
export type CanvasZoomApplier = (displayPercent: number) => void

let applier: CanvasZoomApplier | null = null

export function registerCanvasZoomApplier(next: CanvasZoomApplier): () => void {
  applier = next
  return () => {
    if (applier === next) applier = null
  }
}

/** 返回是否真的由固定模式接管；false 表示当前是自由画布，调用方走自己的路径。 */
export function applyCanvasZoomPercent(displayPercent: number): boolean {
  if (!applier) return false
  applier(displayPercent)
  return true
}

/**
 * 【按房间恢复落盘倍率 2026-12-09】raw zoom 版本的同一入口。
 *
 * 为什么不能复用 applyCanvasZoomPercent：它按「显示百分比」入参，raw zoom 必须先
 * 经 toDisplayPercent 四舍五入再换算回来，0.9326 这类落盘值会被压成 0.93，
 * 每次重开房间都把用户比例悄悄改掉一点。恢复必须按 raw zoom 原值直达。
 */
export type CanvasRawZoomApplier = (rawZoom: number) => void

let rawZoomApplier: CanvasRawZoomApplier | null = null

export function registerCanvasRawZoomApplier(next: CanvasRawZoomApplier): () => void {
  rawZoomApplier = next
  return () => {
    if (rawZoomApplier === next) rawZoomApplier = null
  }
}

/** 返回是否由固定模式接管；false 表示当前是自由画布。 */
export function applyCanvasRawZoom(rawZoom: number): boolean {
  if (!rawZoomApplier) return false
  rawZoomApplier(rawZoom)
  return true
}

/** 程序化定位目标：世界坐标点 + 可选倍率 + 对齐方式。 */
export interface FixedViewportTarget {
  world: { x: number; y: number }
  /** 缺省保持当前倍率。 */
  zoom?: number
  /** center 等价 setCenter；top-left 等价把某个自由视口的左上角世界点重新贴到内容区左上角。 */
  align?: 'center' | 'top-left'
}
export type FixedViewportApplier = (target: FixedViewportTarget) => void

let viewportApplier: FixedViewportApplier | null = null

export function registerFixedViewportApplier(next: FixedViewportApplier): () => void {
  viewportApplier = next
  return () => {
    if (viewportApplier === next) viewportApplier = null
  }
}

/** 返回是否由固定模式接管；false 时调用方回落到 xyflow 的 setCenter / setViewport。 */
export function applyFixedViewport(target: FixedViewportTarget): boolean {
  if (!viewportApplier) return false
  viewportApplier(target)
  return true
}
