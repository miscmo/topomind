/**
 * 画布手势 Canvas2D 投影层（P0-2，2026-12-23）。
 *
 * 【为什么】手势期即便已有 paint-lite 与单 svg 边层，React Flow 仍会为视口内
 * 全部节点/连线维持 DOM 布局、绘制与合成（Retina 下光栅面积 ×4）。相机手势期间
 * 只需看见「拓扑 + 标题」，因此把 DOM 图层临时隐藏，改由本层在单张 Canvas2D 上
 * 画轻量场景（背景格线 / 编组框 / 连线 / 节点底色与标题），手势结束（paint-lite
 * 150ms 恢复计时到点）立即恢复 DOM，静止态与改造前逐像素一致。
 *
 * 性能约束：
 *  - 场景（几何 / 样式 token / Path2D）只在 nodes/edges/groups/grid 或样式模板变化时
 *    重建一次，跨手势复用；
 *  - 每帧只做可见性裁剪 + Canvas literal 绘制，不触达 React state，不读布局；
 *  - 颜色 token 在每次手势激活时按当前主题解析一次并缓存，不逐节点重复
 *    getComputedStyle。
 */
import { useEffect, useRef, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { useStoreApi } from '@xyflow/react'
import type { CanvasGridSize } from '../../../../domain/graph/canvasGrid'
import { CANVAS_GRID_LINE_WIDTH } from '../../../../domain/graph/canvasGrid'
import { NODE_GROUP_FRAME_DOUBLE_GAP } from '../../../../domain/graph/nodeGroups'
import { useGraphStoreApi } from '../../../../stores/graphStore'
import { useGraphUiStore } from '../../../../stores/graphUiStore'
import { useTabStore } from '../../../../stores/tabs/tabStore'
import { useCanvasRendererHost } from './CanvasLayerPortals'
import {
  isHostCanvasPaintLiteActive,
  subscribeCanvasPaintLiteHost,
} from '../model/canvasPaintLite'
import { getCanvasDragSessionSnapshot } from '../model/canvasDragSession'
import {
  buildProjectionScene,
  projectionGridLineOrigin,
  selectVisibleProjectionItems,
  type ProjectionScene,
  type ProjectionViewport,
} from '../model/canvasProjectionModel'

export const CANVAS_PROJECTION_ATTR = 'data-tm-canvas-projection'

interface CanvasProjectionLayerProps {
  hostRef: RefObject<HTMLDivElement | null>
  grid: CanvasGridSize
  tabId: string
}

interface CachedScene {
  key: readonly unknown[]
  scene: ProjectionScene
  paths: Map<string, Path2D>
}

function sameKey(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) return false
  }
  return true
}

type ColorResolver = (token: string) => string

function createColorResolver(host: HTMLElement): { resolve: ColorResolver; fontFamily: string } {
  const style = getComputedStyle(host)
  const cache = new Map<string, string>()
  const fontFamily = style.fontFamily || 'sans-serif'
  const resolve: ColorResolver = (token) => {
    if (!token) return 'transparent'
    const cached = cache.get(token)
    if (cached !== undefined) return cached
    let resolved = token
    if (token.startsWith('var(')) {
      const end = token.indexOf(')', 4)
      const name = token.slice(4, end > 4 ? end : token.length).trim()
      const value = name ? style.getPropertyValue(name).trim() : ''
      resolved = value || 'transparent'
    }
    cache.set(token, resolved)
    return resolved
  }
  return { resolve, fontFamily }
}

function roundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.max(0, Math.min(radius, width / 2, height / 2))
  ctx.beginPath()
  if (r <= 0) {
    ctx.rect(x, y, width, height)
    return
  }
  ctx.moveTo(x + r, y)
  ctx.lineTo(x + width - r, y)
  ctx.quadraticCurveTo(x + width, y, x + width, y + r)
  ctx.lineTo(x + width, y + height - r)
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height)
  ctx.lineTo(x + r, y + height)
  ctx.quadraticCurveTo(x, y + height, x, y + height - r)
  ctx.lineTo(x, y + r)
  ctx.quadraticCurveTo(x, y, x + r, y)
  ctx.closePath()
}

function drawProjectionFrame(
  ctx: CanvasRenderingContext2D,
  scene: ProjectionScene,
  paths: Map<string, Path2D>,
  transform: ProjectionViewport,
  size: { width: number; height: number },
  dpr: number,
  resolve: ColorResolver,
  fontFamily: string,
  showGrid: boolean,
): void {
  const zoom = Number.isFinite(transform.zoom) && transform.zoom > 0 ? transform.zoom : 1
  const tx = Number.isFinite(transform.x) ? transform.x : 0
  const ty = Number.isFinite(transform.y) ? transform.y : 0

  // 1) 内容区底色（不透明，覆盖隐藏中的 DOM 层）
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.fillStyle = resolve('var(--color-canvas-bg)')
  ctx.fillRect(0, 0, size.width, size.height)

  // 2) 格线：与 React Flow Background 同一世界格点投影
  if (showGrid) {
    const origin = projectionGridLineOrigin({ x: tx, y: ty, zoom }, scene.grid)
    if (origin.stepX >= 1 || origin.stepY >= 1) {
      ctx.beginPath()
      if (origin.stepX >= 1) {
        for (let x = origin.startX; x < size.width; x += origin.stepX) {
          ctx.moveTo(x, 0)
          ctx.lineTo(x, size.height)
        }
      }
      if (origin.stepY >= 1) {
        for (let y = origin.startY; y < size.height; y += origin.stepY) {
          ctx.moveTo(0, y)
          ctx.lineTo(size.width, y)
        }
      }
      ctx.strokeStyle = resolve('var(--color-canvas-grid)')
      ctx.lineWidth = CANVAS_GRID_LINE_WIDTH
      ctx.stroke()
    }
  }

  const visible = selectVisibleProjectionItems(scene, { x: tx, y: ty, zoom }, size)
  ctx.setTransform(dpr * zoom, 0, 0, dpr * zoom, dpr * tx, dpr * ty)

  // 3) 编组框（世界坐标）
  if (visible.groups.length > 0) {
    ctx.lineJoin = 'miter'
    ctx.lineCap = 'butt'
    ctx.setLineDash([])
    for (const group of visible.groups) {
      ctx.strokeStyle = resolve(group.border)
      ctx.lineWidth = group.outerWidth
      const ow = group.outerWidth
      ctx.strokeRect(
        group.x + ow / 2,
        group.y + ow / 2,
        Math.max(0, group.width - ow),
        Math.max(0, group.height - ow),
      )
      if (group.frameStyle === 'double') {
        const gap = NODE_GROUP_FRAME_DOUBLE_GAP
        const iw = group.innerWidth
        ctx.lineWidth = iw
        ctx.strokeRect(
          group.x + gap + iw / 2,
          group.y + gap + iw / 2,
          Math.max(0, group.width - gap * 2 - iw),
          Math.max(0, group.height - gap * 2 - iw),
        )
      }
      if (group.label && group.headerHeight > 0 && group.headerFontSize * zoom >= 4) {
        ctx.fillStyle = resolve(group.headerColor)
        ctx.font = `${group.headerFontStyle} ${group.headerFontWeight} ${group.headerFontSize}px ${fontFamily}`
        ctx.textBaseline = 'middle'
        ctx.textAlign = group.headerTextAlign
        const pad = 6
        const x = group.headerTextAlign === 'left'
          ? group.x + pad
          : group.headerTextAlign === 'right' ? group.x + group.width - pad : group.x + group.width / 2
        const y = group.headerAbove
          ? group.y + group.headerHeight / 2
          : group.y + group.height + group.headerHeight / 2
        const maxWidth = Math.max(0, group.width - pad * 2)
        if (maxWidth >= 4) ctx.fillText(group.label, x, y, maxWidth)
      }
    }
  }

  // 4) 连线（世界坐标路径；箭头 marker 在 paint-lite 下本就退场，投影期同样不画）
  if (visible.edges.length > 0) {
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    for (const edge of visible.edges) {
      const path = paths.get(edge.id)
      if (!path) continue
      ctx.strokeStyle = resolve(edge.stroke)
      ctx.lineWidth = edge.strokeWidth
      ctx.globalAlpha = edge.opacity
      if (edge.dash) ctx.setLineDash(edge.dash)
      else ctx.setLineDash([])
      ctx.stroke(path)
    }
    ctx.globalAlpha = 1
    ctx.setLineDash([])
  }

  // 5) 节点：底色 / 标题区与标题 / 居中描边
  if (visible.nodes.length > 0) {
    ctx.textBaseline = 'middle'
    for (const node of visible.nodes) {
      const surface = resolve('var(--color-surface)')
      ctx.fillStyle = surface
      if (node.borderRadius > 0) {
        roundedRectPath(ctx, node.x, node.y, node.width, node.height, node.borderRadius)
        ctx.fill()
      } else {
        ctx.fillRect(node.x, node.y, node.width, node.height)
      }
      if (node.showTitle && node.headerHeight > 0) {
        ctx.fillStyle = resolve(node.headerBackground)
        ctx.fillRect(node.x, node.y, node.width, node.headerHeight)
        if (node.label && node.headerHeight > 0 && node.width * zoom >= 20 && node.fontSize * zoom >= 4) {
          ctx.fillStyle = resolve(node.titleColor)
          ctx.font = `${node.fontStyle} ${node.fontWeight} ${node.fontSize}px ${fontFamily}`
          ctx.textAlign = node.textAlign
          const pad = 4
          const maxWidth = Math.max(0, node.width - pad * 2)
          if (maxWidth >= 4) {
            const x = node.textAlign === 'left'
              ? node.x + pad
              : node.textAlign === 'right' ? node.x + node.width - pad : node.x + node.width / 2
            ctx.fillText(node.label, x, node.y + node.headerHeight / 2, maxWidth)
          }
        }
      }
      if (node.borderWidth > 0) {
        ctx.strokeStyle = resolve(node.border)
        ctx.lineWidth = node.borderWidth
        if (node.borderRadius > 0) {
          roundedRectPath(ctx, node.x, node.y, node.width, node.height, node.borderRadius)
          ctx.stroke()
        } else {
          ctx.strokeRect(node.x, node.y, node.width, node.height)
        }
      }
    }
  }
}

export default function CanvasProjectionLayer({ hostRef, grid, tabId }: CanvasProjectionLayerProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const rendererHost = useCanvasRendererHost()
  const xyflowStore = useStoreApi()
  const graphStore = useGraphStoreApi()

  useEffect(() => {
    const host = hostRef.current
    const canvas = canvasRef.current
    if (!host || !canvas || !rendererHost) return
    const isTabActive = () => useTabStore.getState().activeTabId === tabId
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    let active = false
    let raf = 0
    let size = { width: 0, height: 0 }
    let dpr = 1
    let colorContext: { resolve: ColorResolver; fontFamily: string } | null = null
    let cachedScene: CachedScene | null = null
    let prewarmTimer: number | null = null
    let prewarmIdle: number | null = null
    let disposed = false

    const measure = () => {
      const rect = canvas.getBoundingClientRect()
      const width = Math.max(0, Math.round(rect.width))
      const height = Math.max(0, Math.round(rect.height))
      const nextDpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1))
      if (width === size.width && height === size.height && nextDpr === dpr
        && canvas.width === Math.round(width * nextDpr) && canvas.height === Math.round(height * nextDpr)) return
      size = { width, height }
      dpr = nextDpr
      canvas.width = Math.max(1, Math.round(width * dpr))
      canvas.height = Math.max(1, Math.round(height * dpr))
    }

    const ensureScene = (): CachedScene | null => {
      const state = graphStore.getState()
      const ui = useGraphUiStore.getState()
      const key = [
        state.nodes,
        state.edges,
        state.groups,
        grid.width,
        grid.height,
        ui.nodeStyleTemplates,
        ui.defaultNodeStyle,
        ui.groupStyleTemplate,
      ] as const
      if (cachedScene && sameKey(cachedScene.key, key)) return cachedScene
      const scene = buildProjectionScene(
        { nodes: state.nodes, edges: state.edges, groups: state.groups },
        {
          grid,
          nodeStyleTemplates: ui.nodeStyleTemplates,
          defaultNodeStyle: ui.defaultNodeStyle,
          groupStyleTemplate: ui.groupStyleTemplate,
        },
      )
      const paths = new Map<string, Path2D>()
      for (const edge of scene.edges) {
        try {
          paths.set(edge.id, new Path2D(edge.path))
        } catch {
          // 单条脏路径跳过，其余边照常绘制；恢复 DOM 后仍是原链路渲染。
        }
      }
      cachedScene = { key, scene, paths }
      return cachedScene
    }

    const drawNow = () => {
      raf = 0
      if (!active) return
      if (size.width <= 0 || size.height <= 0) measure()
      if (size.width <= 0 || size.height <= 0) return
      const scene = ensureScene()
      if (!scene) return
      if (!colorContext) colorContext = createColorResolver(host)
      const transformTuple = xyflowStore.getState().transform
      const transform: ProjectionViewport = {
        x: Number.isFinite(transformTuple[0]) ? transformTuple[0] : 0,
        y: Number.isFinite(transformTuple[1]) ? transformTuple[1] : 0,
        zoom: Number.isFinite(transformTuple[2]) && transformTuple[2] > 0 ? transformTuple[2] : 1,
      }
      drawProjectionFrame(
        ctx,
        scene.scene,
        scene.paths,
        transform,
        size,
        dpr,
        colorContext.resolve,
        colorContext.fontFamily,
        useGraphUiStore.getState().showGrid,
      )
      if (host.getAttribute(CANVAS_PROJECTION_ATTR) !== 'true') {
        host.setAttribute(CANVAS_PROJECTION_ATTR, 'true')
      }
    }

    const scheduleDraw = () => {
      if (!active || raf) return
      raf = requestAnimationFrame(drawNow)
    }

    const cancelPrewarm = () => {
      if (prewarmIdle !== null && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(prewarmIdle)
      }
      prewarmIdle = null
      if (prewarmTimer !== null) {
        window.clearTimeout(prewarmTimer)
        prewarmTimer = null
      }
    }

    const schedulePrewarm = () => {
      if (disposed || !isTabActive()) return
      cancelPrewarm()
      const run = () => {
        prewarmIdle = null
        prewarmTimer = null
        if (disposed || !isTabActive()) return
        if (active || getCanvasDragSessionSnapshot().active) return
        ensureScene()
      }
      if (typeof window.requestIdleCallback === 'function') {
        prewarmIdle = window.requestIdleCallback(run, { timeout: 2500 })
      } else {
        prewarmTimer = window.setTimeout(run, 800)
      }
    }

    const start = () => {
      if (active) return
      if (!isTabActive()) return
      if (!isHostCanvasPaintLiteActive(host)) return
      // 节点 / 组拖动会话由真实 DOM 跟随指针，投影会让被拖节点看起来停在原地。
      if (getCanvasDragSessionSnapshot().active) return
      active = true
      colorContext = null
      measure()
      scheduleDraw()
    }

    const stop = () => {
      if (!active) {
        if (host.getAttribute(CANVAS_PROJECTION_ATTR) !== null) {
          host.removeAttribute(CANVAS_PROJECTION_ATTR)
        }
        return
      }
      active = false
      if (raf) {
        cancelAnimationFrame(raf)
        raf = 0
      }
      if (host.getAttribute(CANVAS_PROJECTION_ATTR) !== null) {
        host.removeAttribute(CANVAS_PROJECTION_ATTR)
      }
    }

    const syncActivation = () => {
      if (isHostCanvasPaintLiteActive(host)) start()
      else stop()
    }

    const onScroll = () => {
      if (!active && isHostCanvasPaintLiteActive(host)) start()
      if (active) scheduleDraw()
    }

    const onPointerDown = () => {
      if (!active) return
      // 拖拽平移的手势由 pointerdown 触发后才激活；其他模式（滚轮 / 惯性滚动）下
      // 一旦用户按下指针，立即恢复 DOM，保证点击/拖拽命中真实节点与控件。
      if (host.getAttribute('data-tm-canvas-pan-dragging') === 'true') return
      stop()
    }

    const onStoreChange = () => {
      if (!active) {
        if (isHostCanvasPaintLiteActive(host)) start()
        return
      }
      scheduleDraw()
    }

    const unsubscribePaint = subscribeCanvasPaintLiteHost(host, syncActivation)
    const unsubscribeTab = useTabStore.subscribe((state, previous) => {
      if (state.activeTabId === previous.activeTabId) return
      if (state.activeTabId === tabId) {
        syncActivation()
        if (!active) schedulePrewarm()
      } else {
        cancelPrewarm()
        stop()
      }
    })
    const unsubscribeStore = xyflowStore.subscribe((state, previous) => {
      if (state.transform !== previous.transform || state.width !== previous.width || state.height !== previous.height) {
        onStoreChange()
      }
    })
    // 数据稳定后空闲预热投影场景与 Path2D：首次平移/缩放直接命中缓存，不把场景构建
    // 挤进首个手势帧；连续拖节点时只重置空闲调度，不重复构建。
    const unsubscribeGraph = graphStore.subscribe((state, previous) => {
      if (state.nodes !== previous.nodes || state.edges !== previous.edges || state.groups !== previous.groups) {
        schedulePrewarm()
      }
    })
    host.addEventListener('scroll', onScroll, { passive: true })
    host.addEventListener('pointerdown', onPointerDown, { capture: true })
    const observer = new ResizeObserver(() => {
      if (!active) return
      measure()
      scheduleDraw()
    })
    observer.observe(canvas)
    syncActivation()
    schedulePrewarm()

    return () => {
      disposed = true
      cancelPrewarm()
      observer.disconnect()
      unsubscribeStore()
      unsubscribeGraph()
      unsubscribePaint()
      unsubscribeTab()
      host.removeEventListener('scroll', onScroll)
      host.removeEventListener('pointerdown', onPointerDown, { capture: true })
      stop()
    }
  }, [hostRef, rendererHost, xyflowStore, graphStore, grid, tabId])

  if (!rendererHost) return null
  return createPortal(
    <canvas
      ref={canvasRef}
      className="tm-canvas-projection"
      data-tm-canvas-projection-canvas=""
      aria-hidden="true"
    />,
    rendererHost,
  )
}
