/**
 * 画布视口手势与缩放读数（从 useGraphCanvasModel.ts 拆出的伴生模块）。
 *
 * 负责三件事：
 *  - 连续 zoom 的量化读数（lodZoom / lodTier）与外部读数通道（publishCanvasZoom）；
 *  - 缩放 / 平移手势样本：一次手势一条 performance 记录，帧内只写 ref 不写日志；
 *  - onMove / onMoveEnd 的落盘写回：只同步 zoom 分量，x/y 由滚动条派生。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Viewport } from '@xyflow/react'
import type { GraphContextValue } from '@/contexts/GraphContext'
import type { GraphStoreApi } from '@/stores/graphStore'
import { useGraphUiStore } from '@/stores/graphUiStore'
import { getActiveCanvasReadOnly } from '@/stores/canvasReadOnlyStore'
import { CANVAS_OPERATIONS } from '@/shared/observability/performanceContract'
import {
  createGestureFrameSampler,
  resolveGestureSampleTiming,
  startGestureFrameLoop,
  type GestureFrameSampler,
} from '@/shared/observability/gestureTiming'
import {
  PERFORMANCE_METRICS,
  newPerformanceTraceId,
  recordPerformance,
} from '@/core/performance-log'
import { readCanvasScale } from '@/hooks/useGraph/canvasPerformanceContext'
import {
  ZOOM_REFERENCE,
  quantizeLodZoom,
  resolveLodStage,
} from '@/domain/graph/zoomScale'
import {
  resolveCanvasDetailTier,
  type CanvasDetailTier,
} from '@/domain/graph/canvasDetailBudget.ts'
import { planPersistedViewport } from '@/domain/graph/canvasViewportPersistence'
import { publishCanvasZoom } from '../canvasZoomRuntime'

export interface UseCanvasViewportGestureOptions {
  graphStoreApi: GraphStoreApi
  graph: GraphContextValue
  roomPath: string
  storedViewport: Viewport
  setStoredViewport: (viewport: Viewport) => void
  /**
   * 本画布是否属于当前活跃标签页。多知识库标签页是常驻挂载的，后台标签页
   * 不能把各自房间的落盘倍率写进全局 detail 档位（否则切回来档位是别人的）。
   */
  isCanvasActive: boolean
}

export function useCanvasViewportGesture({
  graphStoreApi,
  graph,
  roomPath,
  storedViewport,
  setStoredViewport,
  isCanvasActive,
}: UseCanvasViewportGestureOptions) {
  // zoomLevel 不再是 React state：镜头每帧变化只写外部运行时通道，
  // 展示比例的小组件各自订阅，画布主体在整个手势期间零重渲染。
  const zoomLevelRef = useRef(ZOOM_REFERENCE)
  // LOD 吃量化后的连续 zoom：滚轮每帧变，但只有跨 2% 显示比台阶才 setState。
  const [lodZoom, setLodZoom] = useState(() => quantizeLodZoom(ZOOM_REFERENCE))
  const lodZoomRef = useRef(lodZoom)
  // 粗档位只用来清空「搜索临时显示」，不参与可见性裁剪。
  const [lodTier, setLodTier] = useState(() => resolveLodStage(ZOOM_REFERENCE))
  const lodTierRef = useRef(lodTier)
  // 远景 detail 预算档位：跨滞回阈值才写 store（整屏节点/边按档降级），
  // 帧内只做一次整数比较，不是每帧 setState。ref 是本画布自己的档位真源，
  // 全局 store 只镜像「当前活跃画布」的档位（多标签页常驻挂载互不串味）。
  const detailTierRef = useRef<CanvasDetailTier>(0)

  const updateZoomLevel = useCallback((nextZoom: number) => {
    const nextLodZoom = quantizeLodZoom(nextZoom)
    if (Math.abs(nextLodZoom - lodZoomRef.current) > 0.0001) {
      lodZoomRef.current = nextLodZoom
      setLodZoom(nextLodZoom)
    }
    const nextStage = resolveLodStage(nextZoom)
    if (nextStage !== lodTierRef.current) {
      lodTierRef.current = nextStage
      setLodTier(nextStage)
    }
    const nextDetailTier = resolveCanvasDetailTier(nextZoom, detailTierRef.current)
    if (nextDetailTier !== detailTierRef.current) {
      detailTierRef.current = nextDetailTier
    }
    // 只允许活跃标签页写全局档位：非活跃画布保持自己的 ref 不动，
    // 切回活跃时 isActive 变化会重跑本回调，把本画布的档位对齐回全局。
    if (isCanvasActive && useGraphUiStore.getState().canvasDetailTier !== detailTierRef.current) {
      useGraphUiStore.getState().setCanvasDetailTier(detailTierRef.current)
    }
    if (Math.abs(zoomLevelRef.current - nextZoom) <= 0.001) return
    zoomLevelRef.current = nextZoom
    // 读数通道是模块级单例，只镜像「当前活跃画布」：后台常驻画布的 transform 变化
    // 绝不能把活跃画布的比例读数 / data 属性刷成别人的值。切回活跃时由
    // resetCanvasZoom 强制对齐一次。
    if (isCanvasActive) publishCanvasZoom(nextZoom)
  }, [isCanvasActive])

  // 区分"缩放"和"平移"：只有缩放会让大批节点进出视口，需要降级渲染。
  // 这里靠 zoom 是否变化来判断——onMove 对平移和缩放都会触发，但平移时 zoom 恒定。
  const zoomingRef = useRef(false)
  const lastMoveZoomRef = useRef<number | null>(null)
  const zoomEndTimerRef = useRef<number | null>(null)
  const gestureEndTimerRef = useRef<number | null>(null)
  // rAF 帧间隔采样器：每次手势新建、结束时停掉（见 gestureTiming.ts）。
  // maxFrameMs 取真实渲染帧间隔，pointer 事件间隔只作 rAF 缺席时的兜底。
  const viewportSamplerRef = useRef<GestureFrameSampler | null>(null)
  const viewportFrameStopRef = useRef<(() => void) | null>(null)
  const viewportGestureRef = useRef<{
    operation: 'zoom' | 'pan'
    traceId: string
    startedAt: number
    lastFrameAt: number
    frameCount: number
    maxFrameMs: number
    zoomFrom: number
    zoomTo: number
    hiddenBefore: number
  } | null>(null)

  const stopViewportFrameLoop = useCallback(() => {
    if (viewportFrameStopRef.current) {
      viewportFrameStopRef.current()
      viewportFrameStopRef.current = null
    }
    viewportSamplerRef.current = null
  }, [])

  // 缩放 / 平移按一次手势上报一条样本：每帧只更新 ref，帧内不写日志、不 setState。
  const finishViewportGesture = useCallback(() => {
    if (gestureEndTimerRef.current !== null) {
      window.clearTimeout(gestureEndTimerRef.current)
      gestureEndTimerRef.current = null
    }
    const gesture = viewportGestureRef.current
    if (!gesture) return
    viewportGestureRef.current = null
    const frameStats = viewportSamplerRef.current?.stats() ?? null
    stopViewportFrameLoop()
    const operation = gesture.operation === 'zoom' ? CANVAS_OPERATIONS.zoom : CANVAS_OPERATIONS.pan
    // durationMs 只取最慢一帧；总时长（含按住不动）另存 elapsedMs，见 gestureTiming.ts。
    // rAF 样本优先（真实渲染帧间隔）；一帧都没采到（手势在首帧前结束）时回退事件间隔。
    const maxFrameMs = frameStats && frameStats.frameCount > 0 ? frameStats.maxFrameMs : gesture.maxFrameMs
    const timing = resolveGestureSampleTiming({
      frameCount: gesture.frameCount,
      maxFrameMs,
      elapsedMs: performance.now() - gesture.startedAt,
      dropSingleFrame: false,
    })
    if (!timing) return
    recordPerformance(PERFORMANCE_METRICS.canvasGesture, timing.durationMs, {
      module: 'GraphCanvas',
      traceId: gesture.traceId,
      contextKey: roomPath,
      params: {
        frameCount: gesture.frameCount,
        maxFrameMs: timing.maxFrameMs,
        elapsedMs: timing.elapsedMs,
        rafFrames: frameStats?.frameCount ?? 0,
        idleGapMs: frameStats?.idleGapMs ?? 0,
        activeMs: frameStats?.activeMs ?? 0,
        zoomFrom: Number(gesture.zoomFrom.toFixed(3)),
        zoomTo: Number(gesture.zoomTo.toFixed(3)),
        hiddenBefore: gesture.hiddenBefore,
        hiddenAfter: getActiveCanvasReadOnly().hiddenNodeCount,
        ...readCanvasScale(graphStoreApi, { operation, roomPath }),
      },
    })
  }, [graphStoreApi, roomPath, stopViewportFrameLoop])

  const endZooming = useCallback(() => {
    if (zoomEndTimerRef.current !== null) {
      window.clearTimeout(zoomEndTimerRef.current)
      zoomEndTimerRef.current = null
    }
    finishViewportGesture()
    if (!zoomingRef.current) return
    zoomingRef.current = false
    // 只有活跃标签页能改全局降级态；后台画布收尾不得清掉活跃画布的 zooming 状态。
    if (isCanvasActive) useGraphUiStore.getState().setViewportZooming(false)
  }, [finishViewportGesture, isCanvasActive])

  const handleMove = useCallback((_: unknown, viewport: Viewport) => {
    updateZoomLevel(viewport.zoom)
    const previousZoom = lastMoveZoomRef.current
    lastMoveZoomRef.current = viewport.zoom
    const zoomChanged = previousZoom !== null && Math.abs(viewport.zoom - previousZoom) > 0.0005
    // 后台常驻画布的 transform 变化（例如切回前的 zoom 恢复）不得进入手势采样，
    // 也不能写全局 viewportZooming / 读活跃画布的只读统计。
    if (!isCanvasActive) return

    // 手势会话：逐帧只在 ref 里累加，绝不在这里写日志或 setState。
    // 每帧都产出新 gesture 对象再写回 ref，不原地改上一帧对象（react-hooks/immutability）。
    const now = performance.now()
    const previousGesture = viewportGestureRef.current
    if (!previousGesture) {
      const sampler = createGestureFrameSampler(now)
      viewportSamplerRef.current = sampler
      viewportFrameStopRef.current = startGestureFrameLoop(sampler)
    }
    viewportSamplerRef.current?.event(now)
    const gesture = previousGesture
      ? {
          ...previousGesture,
          operation: zoomChanged ? 'zoom' as const : previousGesture.operation,
          frameCount: previousGesture.frameCount + 1,
          maxFrameMs: Math.max(previousGesture.maxFrameMs, now - previousGesture.lastFrameAt),
          lastFrameAt: now,
          zoomTo: viewport.zoom,
        }
      : {
          operation: zoomChanged ? 'zoom' as const : 'pan' as const,
          traceId: newPerformanceTraceId('viewport'),
          startedAt: now,
          lastFrameAt: now,
          frameCount: 1,
          maxFrameMs: 0,
          zoomFrom: previousZoom ?? viewport.zoom,
          zoomTo: viewport.zoom,
          hiddenBefore: getActiveCanvasReadOnly().hiddenNodeCount,
        }
    viewportGestureRef.current = gesture
    if (gestureEndTimerRef.current !== null) window.clearTimeout(gestureEndTimerRef.current)
    gestureEndTimerRef.current = window.setTimeout(finishViewportGesture, 180)

    if (zoomChanged) {
      // 只在 false → true 时写 store，避免缩放期间每帧 setState
      if (!zoomingRef.current) {
        zoomingRef.current = true
        useGraphUiStore.getState().setViewportZooming(true)
      }
      // 兜底：程序化变换（fitView / setViewport）不一定触发 onMoveEnd，
      // 没有这个定时器会让所有节点永远停在最低细节档。
      if (zoomEndTimerRef.current !== null) window.clearTimeout(zoomEndTimerRef.current)
      zoomEndTimerRef.current = window.setTimeout(endZooming, 180)
    }
  }, [endZooming, finishViewportGesture, isCanvasActive, updateZoomLevel])

  useEffect(() => () => endZooming(), [endZooming])

  const handleMoveEnd = useCallback((event: unknown, viewport: Viewport) => {
    /**
     * 【2026-12-19 平移同步通道】CanvasScrollFrame.syncFromScroll 用 syncViewport 逐帧
     * 同步 d3 时，xyflow 仍会以 setTimeout(0) 派发一次 onMoveEnd({ sync: true })。
     * 那不是手势结束：纯平移的 zoom 不变，落盘比价恒为 null、手势头由 handleMove 的
     * 180ms 兜底定时器收尾。这里直接早退，避免每帧都跑一遍结束逻辑并多产样本。
     */
    if (typeof event === 'object' && event !== null && (event as { sync?: boolean }).sync === true) return
    updateZoomLevel(viewport.zoom)
    if (!isCanvasActive) return
    endZooming()
    /**
     * 【比例按房间持久化 2026-12-09】画布恒为固定左上角：x/y 由滚动条派生，
     * 绝不写回落盘视口；只同步 zoom 分量并排一次 debounced 落盘，
     * 房间各自的 _graph.json 各存各的 zoom，互不串味。
     */
    const next = planPersistedViewport(storedViewport, viewport)
    if (next) {
      setStoredViewport(next)
      void graph.scheduleCurrentRoomSave()
    }
    finishViewportGesture()
  }, [endZooming, finishViewportGesture, graph, isCanvasActive, setStoredViewport, storedViewport, updateZoomLevel])

  return { lodZoom, lodTier, updateZoomLevel, handleMove, handleMoveEnd }
}
