/**
 * 「固定左上角」模式的原生滚动外壳（2026-12-08）。
 *
 * 【为什么是 sticky 而不是把 ReactFlow 撑大】
 * React Flow 是 transform-based 无限画布，本身没有滚动条。若把它的 DOM 直接塞进
 * 一个 width/height = 内容尺寸的 spacer，pane 会变成整张内容那么大，
 * `onlyRenderVisibleElements` 的可见性窗口和所有 Panel 定位都会按大容器算，
 * 2000 节点下性能与坐标双双崩掉（见 GraphCanvas 文件头的缩放热路径结论）。
 * 这里让 ReactFlow 恒住在一块 **尺寸 = 视口** 的双向 sticky 层里：
 *  - 滚动条是真原生的（可拖、可键盘、overscroll 不带动祖先）；
 *  - sticky 层在屏幕上不动，ReactFlow 的容器尺寸 / 可见性窗口 / Panel 定位恒定；
 *  - 内容位移只发生一次：scrollLeft/Top 经纯函数换算成 viewport.x/y，
 *    由 xyflow 的 transform 完成，绝不出现「滚动 + transform」双重位移。
 *
 * 【双向同步是幂等的，不需要防抖或递归锁】
 *  scroll → transform：按 viewportForScrollOffset 算目标 viewport，值没变就不写；
 *  transform → scroll：按 scrollOffsetForViewport 算目标 scrollLeft/Top，值没变就不写。
 * 程序化定位（搜索 / 容器跳转 / 返回视野）改了 viewport 时，store.subscribe
 * 会把滚动条一起带过去；用户拖滚动条时 d3-zoom 完全不参与。两边天然收敛。
 *
 * 【滚轮】普通滚轮 / Shift+滚轮默认不拦，交给 scrollHost 的原生滚动；
 * Ctrl/⌘+滚轮（含触控板捏合）在捕获阶段拦下，走「视口左上角锚定」的同一套缩放，
 * 既阻止浏览器页面缩放，也不让 xyflow 默认的「朝光标缩放」破坏固定左上角语义。
 * 【2026-12-21 阅读模式】按住 Space 期间普通滚轮同样在捕获阶段拦下（阻止原生滚动），
 * 复用同一套左上角锚定缩放与节流；控件落点（.nowheel / panel / 活跃容器面）仍放行。
 *
 * 【2026-12-09 第四轮：不变量守卫】双向同步只描述了「正常来源」，但 xyflow 的
 * transform 是全局可写状态：autoPan / setCenter / fitView / 节点 focus / ZoomPane
 * 都能绕过 scroll 直接写它。旧链路的 transform → scroll 投影用 Math.max(0, …)
 * 把 viewport.x > 0 静默吞成 0，滚动位置本来就是 0 ⇒ 不写 DOM ⇒ 不触发 scroll
 * 事件 ⇒ 永远没有反向纠正，于是网格向负世界无限漂移、滚动条却到不了那片区域。
 * 现在合法状态只有一个：scroll ∈ [0, maxScrollOffset]，viewport 恒等于它的投影。
 * 任何 transform 写入都先经 clampFixedViewport 投影；偏差超过 0.5 就 rAF 合并
 * 回写合法 viewport（幂等收敛），初始化重放窗口内跳过以免和 defaultViewport 打架。
 * 程序化定位也统一走 applyFixedViewport，不再各自 setCenter / setViewport。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { useReactFlow, useStoreApi } from '@xyflow/react'
import type { CanvasGridSize } from '../../../../domain/graph/canvasGrid'
import {
  canvasZoomThrottleFramesForGraph,
  clampPendingWheelDelta,
  normalizeWheelDelta,
} from '../../../../domain/graph/zoomScale'
import { useGraphStore } from '../../../../stores/graphStore'
import { clampRawZoomForMode, fromDisplayPercentForMode } from '../../../../domain/graph/zoomModes'
import {
  CANVAS_RULER_COLUMN_HEIGHT,
  CANVAS_RULER_THICKNESS,
  NO_CANVAS_RULER,
  type CanvasRulerThickness,
} from '../../../../domain/graph/canvasRuler'
import {
  CANVAS_SCROLLBAR_EDGE_GAP,
  CANVAS_SCROLLBAR_THICKNESS,
  CANVAS_SCROLLBAR_THUMB_THICKNESS,
  canvasScrollbarTrackLength,
} from '../../../../domain/graph/canvasScrollbar'
import {
  boundsAreEqual,
  clampFixedViewport,
  clampScrollOffset,
  compensateScrollOffsetForBounds,
  maxScrollOffset,
  scrollContentSizeForBounds,
  viewportForScrollOffset,
  zoomAtViewportTopLeft,
  type ScrollContentBounds,
} from '../../../../domain/graph/canvasPan'
import { TM_UI } from '../../../../shared/ui/controlStyles'
import { registerCanvasZoomApplier, registerCanvasRawZoomApplier, registerFixedViewportApplier } from '../model/canvasPanRuntime'
import { publishCanvasRuler, resetCanvasRuler } from '../model/canvasRulerRuntime'
import { publishCanvasScrollbar, resetCanvasScrollbar } from '../model/canvasScrollbarRuntime'
import { useFixedCanvasPanGesture } from '../model/useFixedCanvasPanGesture'
import { useCanvasReadingMode } from '../model/useCanvasReadingMode'
import { isCanvasReadingModeActive } from '../model/canvasReadingMode'
import { resetCanvasPaintLite, touchCanvasPaintLite } from '../model/canvasPaintLite'
import CanvasRulerHeaders from './CanvasRulerHeaders'
import CanvasOverlayScrollbars from './CanvasOverlayScrollbars'
import CanvasProjectionLayer from './CanvasProjectionLayer'
import FixedCanvasZoomControl from './FixedCanvasZoomControl'
import RoomBreadcrumb from './RoomBreadcrumb'

/**
 * 【2026-12-22 P1】宿主尺寸缓存读取：ResizeObserver 是唯一常规写点，
 * 首次回调前（0×0）兜底读一次并回填缓存；热路径只读缓存。
 * 拆成模块级函数是为了让依赖表里只有真正会变的闭包（tabId / applyLegalViewport），
 * 稳定缓存的读取不占 hook 依赖项。
 */
function ensureHostSize(host: HTMLElement, ref: { current: { width: number; height: number } }): { width: number; height: number } {
  const cached = ref.current
  if (cached.width === 0 && cached.height === 0) {
    cached.width = host.clientWidth
    cached.height = host.clientHeight
  }
  return cached
}

/** 滚动位置语义属性给 GUI 回归直读，不进 React state。值没变就不重复写，避免每帧无谓的 DOM 标脏。 */
function publishScrollAttrs(host: HTMLElement): void {
  const left = String(Math.round(host.scrollLeft))
  const top = String(Math.round(host.scrollTop))
  if (host.getAttribute('data-tm-canvas-scroll-left') !== left) {
    host.setAttribute('data-tm-canvas-scroll-left', left)
  }
  if (host.getAttribute('data-tm-canvas-scroll-top') !== top) {
    host.setAttribute('data-tm-canvas-scroll-top', top)
  }
}

/** 标头刻度只认这五个量；内容区尺寸已扣掉让位厚度，标头条不会被多算一段。 */
function publishRulerState(
  host: HTMLElement,
  size: { width: number; height: number },
  zoom: number,
  ruler: CanvasRulerThickness,
): void {
  publishCanvasRuler({
    scrollLeft: host.scrollLeft,
    scrollTop: host.scrollTop,
    zoom,
    viewportWidth: Math.max(0, size.width - ruler.width),
    viewportHeight: Math.max(0, size.height - ruler.height),
  })
}

/**
 * 覆盖式滚动条的滑块几何真源：轨道长度 / 内容区长度都扣掉标头让位量，
 * 滚动上界与 applySpacerSize 用的是同一个 scrollContentSizeForBounds，
 * 所以滑块行程与真实可滚距离永远一致（scroll = 0 ⇒ 滑块贴内容区顶端）。
 */
function publishScrollbarState(
  host: HTMLElement,
  size: { width: number; height: number },
  bounds: ScrollContentBounds,
  zoom: number,
  ruler: CanvasRulerThickness,
): void {
  const max = maxScrollOffset(bounds, zoom, size, ruler)
  const viewportWidth = Math.max(0, size.width - ruler.width)
  const viewportHeight = Math.max(0, size.height - ruler.height)
  publishCanvasScrollbar({
    scrollLeft: host.scrollLeft,
    scrollTop: host.scrollTop,
    maxScrollLeft: max.left,
    maxScrollTop: max.top,
    trackWidth: canvasScrollbarTrackLength(viewportWidth),
    trackHeight: canvasScrollbarTrackLength(viewportHeight),
    viewportWidth,
    viewportHeight,
  })
}

/** 标头刻度与滚动条滑块共用同一次发布（同一组 scroll / zoom / 尺寸读数）。 */
function publishFrameState(
  host: HTMLElement,
  size: { width: number; height: number },
  bounds: ScrollContentBounds,
  zoom: number,
  ruler: CanvasRulerThickness,
): void {
  publishRulerState(host, size, zoom, ruler)
  publishScrollbarState(host, size, bounds, zoom, ruler)
}

interface CanvasScrollFrameProps {
  /** 房间面包屑的路径订阅按 tab 隔离；在列标槽位里渲染。 */
  tabId: string
  bounds: ScrollContentBounds
  /** 房间格子尺寸：标头刻度用它 × zoom，与画布格线严格同源。 */
  grid: CanvasGridSize
  /** 房间级「行列标头」开关；关闭时让位量为 0，内容区回到整块视口。 */
  rulersVisible: boolean
  children: ReactNode
}

/** 【2026-12-12】自由画布下线后只有这一层外壳，模式开关与 Fragment 回落已删除。 */
export default function CanvasScrollFrame({
  tabId, bounds, grid, rulersVisible, children,
}: CanvasScrollFrameProps) {
  const scrollHostRef = useRef<HTMLDivElement | null>(null)
  const spacerRef = useRef<HTMLDivElement | null>(null)
  const stickyRef = useRef<HTMLDivElement | null>(null)
  const boundsRef = useRef<ScrollContentBounds>(bounds)
  /** 初始化完成前只撑尺寸、不写滚动位置：见下方双 rAF 初始化的注释。 */
  const initializedRef = useRef(false)
  /** 守卫回写合并到下一帧：不在 d3-zoom 的 zoom 回调里同步再写 transform，避免重入。 */
  const legalViewportRafRef = useRef(0)
  const pendingLegalViewportRef = useRef<{ x: number; y: number; zoom: number } | null>(null)
  /** 上一次写进 spacer / sticky 的尺寸串：值没变就跳过 style 写入（平移每帧都会走到 applySpacerSize）。 */
  const spacerSizeRef = useRef({
    contentWidth: '',
    contentHeight: '',
    stickyWidth: '',
    stickyHeight: '',
  })
  /**
   * 【2026-12-22 P1】宿主尺寸缓存：ResizeObserver 是唯一常规 DOM 读点，
   * syncFromScroll / applySpacerSize / publishFrameState / 程序化定位全部复用这份缓存，
   * 平移每帧不再读 clientWidth/clientHeight（读写交替会强制同步布局）。
   * observer 首次回调前的调用兜底读一次并缓存。
   */
  const hostSizeRef = useRef({ width: 0, height: 0 })
  const readHostSize = useCallback((host: HTMLElement): { width: number; height: number } => (
    ensureHostSize(host, hostSizeRef)
  ), [])
  // 同步函数都是稳定引用（useCallback([])），让位量走 ref 读，避免开关切换时
  // 重建订阅、也避免闭包里读到旧的 0。
  const ruler: CanvasRulerThickness = rulersVisible ? CANVAS_RULER_THICKNESS : NO_CANVAS_RULER
  const rulerRef = useRef<CanvasRulerThickness>(ruler)
  const reactFlow = useReactFlow()
  const store = useStoreApi()
  const [viewportSize, setViewportSize] = useState({ width: 0, height: 0 })
  // 按 React 规则只在 effect 里写 ref：这个 layout effect 声明在所有会调用
  // syncFromTransform 的 effect 之前，所以开关切换当帧它们读到的就是新让位量。
  useLayoutEffect(() => {
    rulerRef.current = ruler
  }, [ruler])

  /** 按 zoom 撑 spacer / sticky：滚动上界与标头让位量的唯一尺寸写入点。 */
  const applySpacerSize = useCallback((zoom: number): { width: number; height: number } | null => {
    const host = scrollHostRef.current
    const spacer = spacerRef.current
    const sticky = stickyRef.current
    if (!host || !spacer || !sticky) return null
    const size = readHostSize(host)
    const content = scrollContentSizeForBounds(boundsRef.current, zoom, size, rulerRef.current)
    // 先撑 spacer（浏览器会据此 clamp scrollLeft/Top），再写滚动位置。
    // 尺寸串没变就不重复写：平移时 zoom / bounds 都不变，重复写同值 style 仍会标脏样式。
    const contentWidth = `${content.width}px`
    const contentHeight = `${content.height}px`
    const stickyWidth = `${size.width}px`
    const stickyHeight = `${size.height}px`
    const cached = spacerSizeRef.current
    if (cached.contentWidth !== contentWidth) {
      spacer.style.width = contentWidth
      cached.contentWidth = contentWidth
    }
    if (cached.contentHeight !== contentHeight) {
      spacer.style.height = contentHeight
      cached.contentHeight = contentHeight
    }
    if (cached.stickyWidth !== stickyWidth) {
      sticky.style.width = stickyWidth
      cached.stickyWidth = stickyWidth
    }
    if (cached.stickyHeight !== stickyHeight) {
      sticky.style.height = stickyHeight
      cached.stickyHeight = stickyHeight
    }
    return size
  }, [readHostSize])

  /** 非法 transform 的收敛：写回后偏差为 0，下一次订阅不再触发，天然幂等。 */
  const scheduleLegalViewport = useCallback((viewport: { x: number; y: number; zoom: number }) => {
    pendingLegalViewportRef.current = viewport
    if (legalViewportRafRef.current) return
    legalViewportRafRef.current = requestAnimationFrame(() => {
      legalViewportRafRef.current = 0
      const next = pendingLegalViewportRef.current
      pendingLegalViewportRef.current = null
      if (!next) return
      const current = reactFlow.getViewport()
      if (Math.abs(current.x - next.x) > 0.5 || Math.abs(current.y - next.y) > 0.5
        || Math.abs(current.zoom - next.zoom) > 0.0005) {
        void reactFlow.setViewport(next, { duration: 0 })
      }
    })
  }, [reactFlow])

  /** transform → scroll：只写 DOM，不进 React state（缩放每帧都会走这里）。 */
  const syncFromTransform = useCallback((transform: readonly [number, number, number]) => {
    const host = scrollHostRef.current
    if (!host) return
    const [x, y, zoom] = transform
    const size = applySpacerSize(zoom)
    if (!size) return
    // 合法域唯一真源：任何来源的 transform 都先投影，越界量既不累积也不静默丢弃。
    const legal = clampFixedViewport(boundsRef.current, { x, y, zoom }, size, rulerRef.current)
    if (!initializedRef.current) {
      // 刚挂载的 ReactFlow：它的 ZoomPane 在自己的 useEffect 里还会应用一次
      // defaultViewport（落盘视口那份 x/y）。初始化窗口内只把滚动位置钉在 0，
      // 等下一次 setViewport 成功后自然收敛，别把滚动条推到中间。
      // 守卫必须跳过这个窗口，否则会和 rAF 重放互相覆盖。
      if (host.scrollLeft !== 0) host.scrollLeft = 0
      if (host.scrollTop !== 0) host.scrollTop = 0
      publishScrollAttrs(host)
      publishFrameState(host, size, boundsRef.current, zoom, rulerRef.current)
      return
    }
    if (Math.abs(x - legal.viewport.x) > 0.5 || Math.abs(y - legal.viewport.y) > 0.5) {
      scheduleLegalViewport(legal.viewport)
    }
    if (Math.abs(host.scrollLeft - legal.offset.left) > 0.5) host.scrollLeft = legal.offset.left
    if (Math.abs(host.scrollTop - legal.offset.top) > 0.5) host.scrollTop = legal.offset.top
    publishScrollAttrs(host)
    publishFrameState(host, size, boundsRef.current, zoom, rulerRef.current)
  }, [applySpacerSize, scheduleLegalViewport])

  /** scroll → transform：滚动条被拖 / 滚轮滚动 / 键盘翻页后把 viewport 跟上。 */
  const syncFromScroll = useCallback(() => {
    const host = scrollHostRef.current
    if (!host) return
    const current = reactFlow.getViewport()
    const size = readHostSize(host)
    // 原生滚动 / 滚轮 / 滚动条拖动都经过这里：手势期绘制降级由滚动同步刷新（停止 150ms 后恢复）。
    touchCanvasPaintLite(host)
    const max = maxScrollOffset(boundsRef.current, current.zoom, size, rulerRef.current)
    // 浏览器通常会自己钳，这里防御并把越界值写回 DOM：上界随 zoom / 标头让位量变化。
    const offset = clampScrollOffset({ left: host.scrollLeft, top: host.scrollTop }, max)
    if (Math.abs(host.scrollLeft - offset.left) > 0.5) host.scrollLeft = offset.left
    if (Math.abs(host.scrollTop - offset.top) > 0.5) host.scrollTop = offset.top
    const next = viewportForScrollOffset(boundsRef.current, current.zoom, offset)
    if (Math.abs(next.x - current.x) > 0.5 || Math.abs(next.y - current.y) > 0.5) {
      /**
       * 【2026-12-19 平移同步通道】滚动 → transform 改走 d3 的 syncViewport：
       *  - sync 事件跳过 xyflow 的 onTransformChange setState，由这里显式写一次
       *    store.transform（同一帧只通知一次）；
       *  - onMove 仍逐帧派发（标尺 / 比例读数 / 手势头照常，180ms 兜底收尾），
       *    但 onMoveEnd 收到 { sync: true } 会直接忽略（见 useCanvasViewportGesture），
       *    滚动平移不再每帧跑落盘比价、也不再多产出 canvasGesture 样本。
       */
      const panZoom = store.getState().panZoom
      if (panZoom) {
        panZoom.syncViewport(next)
        const transform: [number, number, number] = [next.x, next.y, next.zoom]
        store.setState({ transform })
      } else {
        void reactFlow.setViewport(next, { duration: 0 })
      }
    }
    // 语义属性给 GUI 回归直读，不进 React state。
    publishScrollAttrs(host)
    // transform 差小于 0.5 时不会触发 store.subscribe，标头必须在这里自己同步。
    publishFrameState(host, size, boundsRef.current, current.zoom, rulerRef.current)
  }, [reactFlow, readHostSize, store])

  /**
   * 所有程序化 viewport 写入的唯一出口：撑 spacer → 投影合法域 → 钉 scroll → 写 viewport。
   * 先撑 spacer 是为了让浏览器按目标 zoom 的滚动上界钳制，再写入合法 scroll，
   * 最后写 transform；顺序反过来会在缩小倍率时被旧上界截掉一截。
   * 无动画直达（duration: 0）：fixed 模式的镜头只允许由滚动条驱动。
   */
  const applyLegalViewport = useCallback((desired: { x: number; y: number; zoom: number }) => {
    const host = scrollHostRef.current
    if (!host) return
    const size = applySpacerSize(desired.zoom)
    if (!size) return
    const legal = clampFixedViewport(boundsRef.current, desired, size, rulerRef.current)
    if (Math.abs(host.scrollLeft - legal.offset.left) > 0.5) host.scrollLeft = legal.offset.left
    if (Math.abs(host.scrollTop - legal.offset.top) > 0.5) host.scrollTop = legal.offset.top
    const current = reactFlow.getViewport()
    if (Math.abs(current.x - legal.viewport.x) > 0.5 || Math.abs(current.y - legal.viewport.y) > 0.5
      || Math.abs(current.zoom - legal.viewport.zoom) > 0.0005) {
      void reactFlow.setViewport(legal.viewport, { duration: 0 })
    }
    publishScrollAttrs(host)
    publishFrameState(host, size, boundsRef.current, desired.zoom, rulerRef.current)
  }, [applySpacerSize, reactFlow])

  // 订阅 transform：程序化定位 / 缩放 / 手势后，滚动条与 spacer 尺寸都跟着收敛。
  useEffect(() => {
    syncFromTransform(store.getState().transform)
    return store.subscribe((state, previous) => {
      if (state.transform !== previous.transform) syncFromTransform(state.transform)
    })
  }, [store, syncFromTransform])

  // 窗口 / 左右栏宽度变化：没有 transform 变化也要重算 spacer 与 sticky 尺寸。
  useEffect(() => {
    const host = scrollHostRef.current
    if (!host) return
    const measure = () => {
      const next = { width: host.clientWidth, height: host.clientHeight }
      hostSizeRef.current.width = next.width
      hostSizeRef.current.height = next.height
      setViewportSize((previous) => (
        previous.width === next.width && previous.height === next.height ? previous : next
      ))
      publishFrameState(host, next, boundsRef.current, store.getState().transform[2], rulerRef.current)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(host)
    return () => observer.disconnect()
  }, [store])

  // 标头开关切换：让位厚度变了，spacer 尺寸与刻度可见范围都要重算。
  useEffect(() => {
    const host = scrollHostRef.current
    if (!host) return
    syncFromTransform(store.getState().transform)
    publishFrameState(host, readHostSize(host), boundsRef.current, store.getState().transform[2], rulerRef.current)
  }, [ruler.width, ruler.height, store, syncFromTransform, readHostSize])

  // 卸载（切房间 / 关 tab）时清空通道，避免新标头 / 新滚动条短暂显示旧房间状态。
  useEffect(() => () => {
    resetCanvasRuler()
    resetCanvasScrollbar()
    const host = scrollHostRef.current
    if (host) resetCanvasPaintLite(host)
  }, [])
  // 守卫回写的 rAF 不能越过卸载：那时外壳已不存在，写回去会污染新房间的视口。
  useEffect(() => () => {
    if (legalViewportRafRef.current) cancelAnimationFrame(legalViewportRafRef.current)
    legalViewportRafRef.current = 0
    pendingLegalViewportRef.current = null
  }, [])

  useEffect(() => {
    syncFromTransform(store.getState().transform)
  }, [viewportSize, store, syncFromTransform])

  // 节点拖出左/上边界时包围盒会长大：补偿滚动位置，避免屏幕上所有内容突然右跳。
  useEffect(() => {
    const previous = boundsRef.current
    if (boundsAreEqual(previous, bounds)) return
    const host = scrollHostRef.current
    if (host) {
      const zoom = store.getState().transform[2]
      const next = compensateScrollOffsetForBounds(previous, bounds, zoom, {
        left: host.scrollLeft,
        top: host.scrollTop,
      })
      if (Math.abs(host.scrollLeft - next.left) > 0.5) host.scrollLeft = next.left
      if (Math.abs(host.scrollTop - next.top) > 0.5) host.scrollTop = next.top
    }
    boundsRef.current = bounds
    syncFromTransform(store.getState().transform)
  }, [bounds, store, syncFromTransform])

  // 首次挂载：滚动归零到内容左上角，缩放比例保持当前值。
  // 用 rAF 重试而不是只做一次：ReactFlow 是刚挂载的，d3Zoom 与 defaultViewport
  // 都在它自己的 useEffect 里初始化，layout effect 阶段直接 setViewport 会被覆盖。
  // 每帧重放目标 viewport 直到真正生效（最多 8 帧），再把双向同步交给常规链路。
  useLayoutEffect(() => {
    if (initializedRef.current) return
    const host = scrollHostRef.current
    if (!host) return
    host.scrollLeft = 0
    host.scrollTop = 0
    let raf = 0
    let attempts = 0
    const step = () => {
      const zoom = store.getState().transform[2] || 1
      const target = viewportForScrollOffset(boundsRef.current, zoom, { left: 0, top: 0 })
      const current = reactFlow.getViewport()
      if (Math.abs(current.x - target.x) > 0.5 || Math.abs(current.y - target.y) > 0.5) {
        void reactFlow.setViewport(target, { duration: 0 })
      }
      host.scrollLeft = 0
      host.scrollTop = 0
      const applied = reactFlow.getViewport()
      const ready = Math.abs(applied.x - target.x) < 0.5 && Math.abs(applied.y - target.y) < 0.5
      attempts += 1
      if (!ready && attempts < 8) {
        raf = requestAnimationFrame(step)
        return
      }
      initializedRef.current = true
      syncFromTransform(store.getState().transform)
    }
    raf = requestAnimationFrame(step)
    return () => cancelAnimationFrame(raf)
  }, [reactFlow, store, syncFromTransform])

  // 左下角控件与 GUI 桥共用的缩放入口：锚定视口左上角，30%~200% 钳制在 zoomModes。
  // 倍率一变滚动上界就变，所以必须走统一出口投影，不能只 setViewport。
  // 【2026-12-10】锚点取 transform（精确浮点），不取 DOM scrollLeft/Top：后者会被浏览器
  // 量化到设备像素，110%→100% 往返一次就把量化误差吃进世界点（实测漂 0.27~0.36px）。
  useEffect(() => registerCanvasZoomApplier((percent) => {
    const host = scrollHostRef.current
    if (!host) return
    const [x, y, fromZoom] = store.getState().transform
    const toZoom = fromDisplayPercentForMode('normal', percent)
    if (Math.abs(toZoom - fromZoom) < 0.0005) return
    const next = zoomAtViewportTopLeft(boundsRef.current, fromZoom, toZoom, { x, y, zoom: fromZoom })
    applyLegalViewport(next.viewport)
  }, tabId), [applyLegalViewport, store, tabId])

  // 【按房间恢复落盘倍率 2026-12-09】挂载后把本房间 _graph.json 的 raw zoom 原值
  // 贴回画布。必须走 raw 而不是百分比入口：百分比入口会四舍五入，0.9326 会被压成
  // 0.93，每次重开都把用户比例悄悄改掉一点。倍率一变滚动上界就变，所以同样必须
  // 经 applyLegalViewport 投影，不能只 setViewport。
  useEffect(() => registerCanvasRawZoomApplier((rawZoom) => {
    const host = scrollHostRef.current
    if (!host) return
    const [x, y, currentZoom] = store.getState().transform
    const fromZoom = currentZoom || 1
    const toZoom = clampRawZoomForMode('normal', rawZoom)
    if (Math.abs(toZoom - fromZoom) < 0.0005) return
    const next = zoomAtViewportTopLeft(boundsRef.current, fromZoom, toZoom, { x, y, zoom: fromZoom })
    applyLegalViewport(next.viewport)
  }, tabId), [applyLegalViewport, store, tabId])

  // 程序化定位统一入口：搜索 / 容器跳转 / 返回视野 / 复位只给一个世界点，
  // 由外壳换算成合法 scroll offset 再投影，绝不各自 setCenter / setViewport。
  useEffect(() => registerFixedViewportApplier((target) => {
    const host = scrollHostRef.current
    if (!host) return
    const thickness = rulerRef.current
    const size = ensureHostSize(host, hostSizeRef)
    const zoom = Number.isFinite(target.zoom) && (target.zoom as number) > 0
      ? (target.zoom as number) : (store.getState().transform[2] || 1)
    // 内容区是视口扣掉标头让位量：世界点按 align 落到内容区中心或左上角。
    const contentWidth = Math.max(0, size.width - thickness.width)
    const contentHeight = Math.max(0, size.height - thickness.height)
    const anchorX = target.align === 'top-left' ? 0 : contentWidth / 2
    const anchorY = target.align === 'top-left' ? 0 : contentHeight / 2
    applyLegalViewport({
      x: anchorX - target.world.x * zoom,
      y: anchorY - target.world.y * zoom,
      zoom,
    })
  }, tabId), [applyLegalViewport, store, tabId])

  // 【空白拖拽平移 2026-12-12】手势只写 scrollLeft/scrollTop，镜头仍由滚动条真源驱动，
  // 范围由浏览器 + syncFromScroll 的 clampScrollOffset / clampFixedViewport 钳死；
  // 绝不开 xyflow 的 panOnDrag（会直接写 transform 绕过滚动条）。
  useFixedCanvasPanGesture(scrollHostRef)
  // 【阅读模式 2026-12-21】按住 Space 期间的平移/缩放/惰性点击都读模块级布尔，
  // 这里只负责把按键层挂到滚动宿主上（属性 + 全局状态，不触发 React 重渲染）。
  useCanvasReadingMode(tabId, scrollHostRef)

  // 【2026-12-13 P0 镜头节流】房间规模只用来决定「同一窗口内多少次 wheel 事件
  // 合并成一次镜头更新」；小房间恒同步即时应用（历史手感与全部 GUI 夹具逐值不变），
  // 大房间用 rAF 合并，减少 transform 变化次数。缩放因子 2^(-delta·scale) 可乘，
  // 归一到同一口径后累加与逐事件应用严格等价（见 zoomScale 的分级节流段）。
  const nodeCount = useGraphStore((s) => s.nodes.length)

  // Ctrl/⌘+滚轮与捏合：拦在捕获阶段，阻止浏览器页面缩放 / xyflow 朝光标缩放。
  useEffect(() => {
    const host = scrollHostRef.current
    if (!host) return
    const throttleFrames = canvasZoomThrottleFramesForGraph(nodeCount)
    let pendingDelta = 0
    let raf = 0
    let frameCursor = 0
    let lastAppliedFrame = 0

    /** 三个缩放入口共用的形状：锚点取 transform，落点仍只走 applyLegalViewport。 */
    const applyWheelZoom = (delta: number) => {
      const [x, y, fromZoom] = store.getState().transform
      const toZoom = clampRawZoomForMode('normal', fromZoom * Math.pow(2, -delta * 0.002))
      if (Math.abs(toZoom - fromZoom) < 0.0005) return
      const next = zoomAtViewportTopLeft(boundsRef.current, fromZoom, toZoom, { x, y, zoom: fromZoom })
      // 滚轮缩放同样属于相机手势：置位降级 / 投影态（滚动位置不变时也要生效）。
      touchCanvasPaintLite(host)
      applyLegalViewport(next.viewport)
    }

    const step = () => {
      raf = 0
      frameCursor += 1
      if (pendingDelta !== 0 && frameCursor - lastAppliedFrame >= throttleFrames) {
        lastAppliedFrame = frameCursor
        const delta = pendingDelta
        pendingDelta = 0
        applyWheelZoom(delta)
      }
      if (pendingDelta !== 0) raf = requestAnimationFrame(step)
    }
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(step)
    }

    const onWheel = (event: WheelEvent) => {
      const zoomModifier = event.ctrlKey || event.metaKey
      if (!zoomModifier && !isCanvasReadingModeActive()) return
      const target = event.target instanceof Element ? event.target : null
      const overControl = !!target?.closest('.nowheel, .react-flow__panel, [data-tm-container-surface="active"]')
      // 阅读模式的普通滚轮：控件落点交还控件自己（面板内滚动 / 容器面），不缩放也不拦。
      if (!zoomModifier && overControl) return
      event.preventDefault()
      if (overControl) return
      event.stopPropagation()
      // 与 d3-zoom 同一套 delta 换算（deltaMode=1 是行、0 是像素），
      // 边界由 zoomModes 唯一钳制，与左下角控件的缩放手感一致。
      const scale = event.deltaMode === 1 ? 0.05 : event.deltaMode ? 1 : 0.002
      const normalized = normalizeWheelDelta(event.deltaY, scale)
      if (throttleFrames === 1) {
        applyWheelZoom(normalized)
        return
      }
      pendingDelta = clampPendingWheelDelta(pendingDelta + normalized)
      schedule()
    }
    host.addEventListener('wheel', onWheel, { capture: true, passive: false })
    return () => {
      host.removeEventListener('wheel', onWheel, { capture: true })
      // 与守卫回写同一约定：卸载后不得再把残留增量写进新房间的视口。
      if (raf) cancelAnimationFrame(raf)
      raf = 0
      pendingDelta = 0
    }
  }, [applyLegalViewport, store, nodeCount])

  // CSS 变量把「标头厚度 / 滚动条厚度」这两个真源从 TS 常量传给样式，避免 CSS 里再硬编码一份。
  const frameVars = useMemo(() => ({
    '--tm-canvas-ruler-row-width': `${ruler.width}px`,
    '--tm-canvas-ruler-column-height': `${ruler.height}px`,
    // 面包屑带恒取列标条厚度：即使房间关掉标头，面包屑也仍在视口最上沿有自己的槽位，
    // 不会退化成 0 高把胶囊挤到画布外。厚度仍只有 TS 常量一份真源。
    '--tm-canvas-crumb-band-height': `${CANVAS_RULER_COLUMN_HEIGHT}px`,
    '--tm-canvas-scrollbar-thickness': `${CANVAS_SCROLLBAR_THICKNESS}px`,
    '--tm-canvas-scrollbar-thumb-thickness': `${CANVAS_SCROLLBAR_THUMB_THICKNESS}px`,
    '--tm-canvas-scrollbar-gap': `${CANVAS_SCROLLBAR_EDGE_GAP}px`,
  }) as CSSProperties, [ruler.width, ruler.height])

  return (
    <div
      ref={scrollHostRef}
      className={TM_UI.canvasScrollHost}
      data-tm-canvas-scroll-host=""
      data-tm-canvas-ruler-visible={rulersVisible ? 'true' : 'false'}
      onScroll={syncFromScroll}
    >
      <div ref={spacerRef} className={TM_UI.canvasScrollSpacer}>
        <div ref={stickyRef} className={TM_UI.canvasScrollSticky} style={frameVars}>
          {/* 内容区整体右下让位：世界 (0,0) 仍贴内容区左上角，节点不被标头压住。
              缩放控件也放进这一层，左下角自然落在行号条右侧。 */}
          <div className={TM_UI.canvasRulerContent} data-tm-canvas-ruler-content="">
            {children}
            <CanvasProjectionLayer hostRef={scrollHostRef} grid={grid} tabId={tabId} />
            <FixedCanvasZoomControl />
          </div>
          {rulersVisible && <CanvasRulerHeaders grid={grid} />}
          {/* 【2026-12-11】固定模式的房间面包屑抬到顶部列标条那一层：
              盖在 A/B/C 刻度上而不是压住内容区，槽位本身不接指针事件，
              胶囊半透明让标尺透出来，hover / 聚焦恢复不透明（见 controls.css）。 */}
          <div className={TM_UI.canvasRulerCrumbSlot} data-tm-canvas-ruler-crumb-slot="">
            <RoomBreadcrumb tabId={tabId} />
          </div>
          {/* 覆盖式滚动条：原生滚动条已隐藏，这里只画一个滑块，轨道起点 = 内容区起点。 */}
          <CanvasOverlayScrollbars hostRef={scrollHostRef} />
        </div>
      </div>
    </div>
  )
}
