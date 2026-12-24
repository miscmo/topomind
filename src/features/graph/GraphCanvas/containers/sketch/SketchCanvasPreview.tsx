/**
 * Sketch 容器节点内的只读预览：一个 <canvas>，按 JSON 画一遍。
 *
 * 与其它三类容器预览的三处关键差别：
 *
 * 1. **自己读盘、按 documentId 定向订阅**（`useDocumentExternalRevision`），
 *    不吃 ContainerCard 传下来的 `content`、也不订阅全局 `activeContainerStore.revision`。
 *    原因：全局 revision 是「任何容器落盘 → 所有容器节点重读 + 重新 normalize」的扇出，
 *    sketch 节点多起来 + AI 频繁写就是明显性能问题。按 docId 订阅后，
 *    别的文档写盘完全不会唤醒本组件。
 *    代价是 ContainerCard 的通用读盘对本类型是纯浪费 —— 已由 ContainerTypeSpec.ownsDataRead
 *    把那次读盘也一并关掉。
 *
 * 2. **version 不变则零重绘**。渲染副作用的依赖只有 [version, cssSize, dpr]：
 *    画布缩放改的是 viewport 的 CSS transform，不改变节点 CSS 尺寸，
 *    ResizeObserver 不触发、version 不变 ⇒ 一个像素都不会重画。位图被合成层拉伸
 *    会发虚，这是「缩放不重绘」的既定代价。
 *
 * 3. backing store = CSS 尺寸 × devicePixelRatio（**不乘画布 scale**），
 *    卸载时显式 width = height = 0 释放 —— onlyRenderVisibleElements 下
 *    视口进出可达上千次 mount/unmount，靠 GC 回收位图不靠谱。
 */
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import type { ContainerPreviewProps } from '../containerRenderers'
import {
  normalizeSketchDocumentContent,
  sketchSceneVersion,
  type SketchDocumentContent,
} from '@/features/documents/public'
import {
  buildSketchRenderPlan,
  drawSketchPlan,
  resolveSketchBackground,
  resolveSketchViewTransform,
} from './sketchRenderer'
import { readSketchCanvasTheme } from './sketchCanvasTheme'
import { useThemeStore } from '../../../../../stores/themeStore'
import {
  acquireSketchBackingStore,
  getCachedSketchPlan,
  putCachedSketchPlan,
  releaseSketchBackingStore,
  scheduleSketchRender,
  sketchActiveCanvasCount,
  sketchBackingStoreBytes,
} from './sketchRenderQueue'
import { useStorage } from '../../../../../core/storage'
import { useDocumentExternalRevision } from '@/features/documents/public'
import { PERFORMANCE_METRICS } from '../../../../../shared/observability/performanceContract'
import { recordPerformance } from '../../../../../core/performance-log'

/** 本次会话累计重绘次数；随样本上报，便于在监控页看出「重绘风暴」。 */
let redrawTotal = 0

function reportActiveCanvases(documentId: string): void {
  recordPerformance(PERFORMANCE_METRICS.sketchActiveCanvases, 0, {
    module: 'SketchCanvasPreview',
    contextKey: documentId,
    params: {
      activeCanvases: sketchActiveCanvasCount(),
      backingBytes: sketchBackingStoreBytes(),
    },
  })
}

function SketchPlaceholder({ text }: { text: string }) {
  return (
    <div className="flex h-full w-full items-center justify-center px-3 text-center">
      <span className="rounded bg-[color:color-mix(in_srgb,var(--color-surface)_85%,transparent)] px-2 py-1 text-[length:var(--font-size-sm)] leading-4 text-[color:var(--color-text-muted)]">
        {text}
      </span>
    </div>
  )
}

export const SketchCanvasPreview = memo(function SketchCanvasPreview({
  documentId, cardPath, title, visible,
}: ContainerPreviewProps) {
  const storage = useStorage()
  const holderRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  /** 最近一次真正画过的 canvas，供卸载清理用（见下方 effect 的注释）。 */
  const lastCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const [cssSize, setCssSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 })
  const [loaded, setLoaded] = useState<{ key: string; value: SketchDocumentContent } | null>(null)
  const [loadErrorKey, setLoadErrorKey] = useState<string | null>(null)
  // 按 docId 订阅：别的文档写盘不会让本组件重读。
  const revision = useDocumentExternalRevision(documentId)
  // 主题 / 主题色切换后需要重绘：Canvas 颜色是绘制时取的计算值，不是 CSS 变量。
  const theme = useThemeStore((state) => state.theme)
  const accentColor = useThemeStore((state) => state.accentColor)
  const palette = useMemo(() => readSketchCanvasTheme(theme, accentColor), [theme, accentColor])

  const docKey = `${cardPath}:${documentId}`
  const content = loaded?.key === docKey ? loaded.value : undefined
  // 失败态按 docKey 归属：版本 / 文档变化自动失效，无需在 effect 里同步清空。
  const loadError = loadErrorKey === docKey

  useEffect(() => {
    if (!visible || !documentId) return undefined
    let cancelled = false
    void storage.readTopoDocument(cardPath, documentId).then((raw) => {
      if (cancelled) return
      try {
        setLoaded({ key: docKey, value: normalizeSketchDocumentContent(raw, title) })
        setLoadErrorKey((current) => (current === docKey ? null : current))
      } catch {
        // 未知 version：显示「版本不受支持」，绝不回写覆盖原始数据。
        setLoadErrorKey(docKey)
      }
    }).catch(() => { if (!cancelled) setLoadErrorKey(docKey) })
    return () => { cancelled = true }
  }, [cardPath, documentId, docKey, revision, storage, title, visible])

  const block = content?.blocks[0] ?? null
  const hasBlock = block !== null
  const version = useMemo(() => (content ? sketchSceneVersion(content) : -1), [content])

  useEffect(() => {
    const holder = holderRef.current
    if (!holder) return undefined
    const observer = new ResizeObserver(() => {
      const width = holder.clientWidth
      const height = holder.clientHeight
      setCssSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }))
    })
    observer.observe(holder)
    const width = holder.clientWidth
    const height = holder.clientHeight
    setCssSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }))
    return () => observer.disconnect()
  }, [visible, loadError, hasBlock])

  // 唯一的重绘入口。依赖里没有 content / block 对象本身，只有它们的版本号：
  // 内容没变（version 相同）时这个 effect 根本不重跑。
  //
  // 真正的绘制被推进 sketchRenderQueue：同一帧最多画 SKETCH_RENDER_MAX_CONCURRENCY 个节点，
  // 30 个节点进房间时不会一次性把主线程打满；渲染计划按 version 进指令缓存，
  // 节点 resize / 重新进入视口时直接回放，不重新解析 JSON、不重新构造路径。
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !block || cssSize.width <= 0 || cssSize.height <= 0) {
      releaseSketchBackingStore(documentId)
      return undefined
    }
    const key = `${documentId}:${block.id}:${version}`
    const cached = getCachedSketchPlan(key)
    const plan = cached ?? buildSketchRenderPlan(block, key, version)
    if (!cached) putCachedSketchPlan(key, plan)
    const cacheHit = cached !== undefined

    return scheduleSketchRender(key, () => {
      const startedAt = performance.now()
      lastCanvasRef.current = canvas
      // backing store = CSS 尺寸 × devicePixelRatio（**不乘画布 scale**）；
      // 超出单房间预算时逐级降 DPR，而不是让节点空白。
      const allocation = acquireSketchBackingStore(
        documentId, cssSize.width, cssSize.height, window.devicePixelRatio || 1,
      )
      if (canvas.width !== allocation.pixelWidth) canvas.width = allocation.pixelWidth
      if (canvas.height !== allocation.pixelHeight) canvas.height = allocation.pixelHeight

      const ctx = canvas.getContext('2d')
      if (!ctx) {
        releaseSketchBackingStore(documentId)
        return
      }
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.clearRect(0, 0, allocation.pixelWidth, allocation.pixelHeight)
      // 先用场景底色铺满整个 backing store：等比居中后两侧的留白要跟画布同色，
      // 否则会出现一圈与场景不一致的边框。
      ctx.fillStyle = resolveSketchBackground(plan.background, palette)
      ctx.fillRect(0, 0, allocation.pixelWidth, allocation.pixelHeight)

      const view = resolveSketchViewTransform(block, cssSize.width, cssSize.height)
      ctx.setTransform(
        allocation.dpr * view.scale, 0, 0, allocation.dpr * view.scale,
        allocation.dpr * view.offsetX, allocation.dpr * view.offsetY,
      )
      drawSketchPlan(ctx, plan, palette)
      redrawTotal += 1
      recordPerformance(PERFORMANCE_METRICS.sketchRedraw, performance.now() - startedAt, {
        module: 'SketchCanvasPreview',
        contextKey: documentId,
        params: {
          total: redrawTotal,
          cacheHit,
          degraded: allocation.degraded,
          elements: plan.commands.length,
          backingBytes: allocation.bytes,
        },
      })
    })
  }, [version, cssSize.width, cssSize.height, block, documentId, palette])

  // 卸载时显式释放 backing store：Chromium 下仅摘掉 DOM 引用不保证及时回收位图，
  // 而 onlyRenderVisibleElements 会让同一节点反复 mount/unmount。
  //
  // 刻意读 lastCanvasRef 而不是 canvasRef：首次渲染若是占位态，canvas 还没挂载，
  // canvasRef.current 在 cleanup 里已经是 null —— 那一帧的位图就永远泄漏了。
  useEffect(() => {
    reportActiveCanvases(documentId)
    return () => {
      const canvas = lastCanvasRef.current
      if (canvas) {
        canvas.width = 0
        canvas.height = 0
        lastCanvasRef.current = null
      }
      releaseSketchBackingStore(documentId)
      reportActiveCanvases(documentId)
    }
  }, [documentId])

  if (loadError) {
    return <SketchPlaceholder text="载荷读取失败或版本不受支持，原始数据已保留" />
  }
  if (!content) {
    return <SketchPlaceholder text="正在加载画板内容…" />
  }
  if (!block) {
    return <SketchPlaceholder text="空白画板 · 双击开始绘制" />
  }

  return (
    <div
      ref={holderRef}
      className="absolute inset-0 overflow-hidden"
      data-tm-sketch-preview={documentId}
      data-tm-sketch-preview-version={version}
      aria-label={`${title} 画板预览`}
    >
      <canvas
        ref={canvasRef}
        // 节点拖拽 / 框选 / 连线全部由外层节点壳接管，canvas 绝不参与命中。
        className="pointer-events-none block h-full w-full"
      />
    </div>
  )
})
