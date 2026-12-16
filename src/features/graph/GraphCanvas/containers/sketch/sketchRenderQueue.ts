/**
 * Sketch 预览的重绘调度：并发闸门 + rAF 合并 + 指令缓存 + backing store 预算。
 *
 * 照 `svgPreviewQueue.ts` 的成熟模式（并发闸门 + 有界 LRU）做，但三处刻意不同：
 *
 * 1. **并发按帧计，不是按「同时在跑的 Promise」计**。SVG 预览慢在异步导出，
 *    而 canvas 重绘是**同步阻塞主线程**的 —— 30 个节点同帧全画就是一次 30 倍的长任务。
 *    因此闸门是「每帧最多画 N 个」，剩下的排到下一帧。
 * 2. **缓存的是指令（Path2D）而不是位图**。位图会随节点 CSS 尺寸 / DPR 失效，
 *    指令在任何分辨率下都能回放；节点 resize / 重新进入视口时不必重新解析 JSON、
 *    也不必重新构造路径。
 * 3. **多一条 backing store 预算**。canvas 位图不归 JS 堆管，GC 回收不可靠；
 *    `onlyRenderVisibleElements` 下视口进出可达上千次 mount/unmount，
 *    没有预算就会出现「房间越用越卡、内存一路涨」且无从观测。
 *
 * 本模块是纯 TS：不 import React、不碰 DOM（`requestAnimationFrame` 缺失时退回宏任务），
 * 门禁脚本可以在 Node 里真跑。
 */
import type { SketchRenderPlan } from './sketchRenderer'

/** 每帧最多重绘的节点数。比 SVG 的 3 更保守：canvas 重绘同步阻塞主线程。 */
export const SKETCH_RENDER_MAX_CONCURRENCY = 2
/** 渲染计划（指令）缓存容量，按 LRU 淘汰。 */
export const SKETCH_RENDER_CACHE_LIMIT = 128
/** 单房间同时可见的 sketch backing store 总量红线（字节）。 */
export const SKETCH_BACKING_STORE_BUDGET_BYTES = 128 * 1024 * 1024
/** 预算不足时逐级回退的像素比。低于 0.5 画面已经不可读，不再继续降。 */
const BACKING_DPR_FALLBACKS: readonly number[] = [1, 0.5]

// ---------------------------------------------------------------------------
// 1) 调度：key 去重（rAF 合并） + 每帧最多 N 个
// ---------------------------------------------------------------------------

/**
 * 待绘队列。Map 保插入序：同一个 key 重复入队只保留**最后一次**的绘制闭包、
 * 且保留它原来的排队位置 —— 这就是「同一帧内多次 version / size 变化合并成一次」。
 */
const pending = new Map<string, () => void>()
let scheduled = false
let failureCount = 0

function nextFrame(callback: () => void): void {
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => callback())
    return
  }
  // 门禁脚本 / 无 DOM 环境：退回宏任务，行为语义（异步、分批）保持一致。
  setTimeout(callback, 0)
}

function schedule(): void {
  if (scheduled) return
  scheduled = true
  nextFrame(flushSlice)
}

function flushSlice(): void {
  scheduled = false
  let drawn = 0
  for (const [key, draw] of pending) {
    pending.delete(key)
    try {
      draw()
    } catch {
      // 单个节点重绘失败不能拖垮整批：画板载荷来自磁盘，坏数据不该让整个房间白屏。
      // 失败次数可观测（sketchRenderFailureCount），不静默吞掉。
      failureCount += 1
    }
    drawn += 1
    if (drawn >= SKETCH_RENDER_MAX_CONCURRENCY) break
  }
  if (pending.size > 0) schedule()
}

/**
 * 排队一次重绘。返回取消函数：组件卸载 / 依赖再变时调用，避免画到已摘掉的 canvas 上。
 */
export function scheduleSketchRender(key: string, draw: () => void): () => void {
  pending.set(key, draw)
  schedule()
  return () => { pending.delete(key) }
}

export function sketchRenderQueueSize(): number {
  return pending.size
}

export function sketchRenderFailureCount(): number {
  return failureCount
}

export function clearSketchRenderQueue(): void {
  pending.clear()
}

// ---------------------------------------------------------------------------
// 2) 指令缓存：按 `${documentId}:${blockId}:${version}` 的有界 LRU
// ---------------------------------------------------------------------------

const planCache = new Map<string, SketchRenderPlan>()

export function getCachedSketchPlan(key: string): SketchRenderPlan | undefined {
  const found = planCache.get(key)
  if (!found) return undefined
  // 命中即刷新到队尾（Map 插入序 = LRU 序）。
  planCache.delete(key)
  planCache.set(key, found)
  return found
}

export function putCachedSketchPlan(key: string, plan: SketchRenderPlan): void {
  planCache.delete(key)
  planCache.set(key, plan)
  while (planCache.size > SKETCH_RENDER_CACHE_LIMIT) {
    const oldest = planCache.keys().next().value
    if (oldest === undefined) break
    planCache.delete(oldest)
  }
}

export function clearSketchRenderCache(): void {
  planCache.clear()
}

export function sketchRenderCacheSize(): number {
  return planCache.size
}

// ---------------------------------------------------------------------------
// 3) backing store 预算：超红线时逐级降 DPR，而不是继续按满分辨率分配
// ---------------------------------------------------------------------------

export interface SketchBackingAllocation {
  pixelWidth: number
  pixelHeight: number
  /** 实际采用的像素比；预算不足时低于 devicePixelRatio。 */
  dpr: number
  bytes: number
  /** 是否因为预算不足而降过级（用于埋点与门禁）。 */
  degraded: boolean
}

/** canvas backing store 是 RGBA，每像素 4 字节。 */
const BYTES_PER_PIXEL = 4

function estimateBackingBytes(cssWidth: number, cssHeight: number, dpr: number): number {
  const pixelWidth = Math.max(1, Math.round(cssWidth * dpr))
  const pixelHeight = Math.max(1, Math.round(cssHeight * dpr))
  return pixelWidth * pixelHeight * BYTES_PER_PIXEL
}

/** id → 当前占用的字节数。id 用 documentId：一个文档同屏只有一个预览 canvas。 */
const activeBacking = new Map<string, number>()

/**
 * 申请一块 backing store。同一 id 重复申请会先归还旧额度（resize 就是重复申请）。
 *
 * 预算不足时**降 DPR 而不是不画**：不画会让节点永久空白，用户只能看到「加载中」；
 * 降 DPR 只是发虚，且此时画面内容仍然正确。仍超出时按最低档分配并标记 degraded ——
 * 红线是告警线，不是让功能不可用的开关。
 */
export function acquireSketchBackingStore(
  id: string,
  cssWidth: number,
  cssHeight: number,
  dpr: number,
): SketchBackingAllocation {
  releaseSketchBackingStore(id)
  const requested = Number.isFinite(dpr) && dpr > 0 ? dpr : 1
  const candidates = [requested, ...BACKING_DPR_FALLBACKS.filter((value) => value < requested)]
  const used = sketchBackingStoreBytes()

  let chosen = candidates[0]
  let degraded = false
  for (const candidate of candidates) {
    chosen = candidate
    if (used + estimateBackingBytes(cssWidth, cssHeight, candidate) <= SKETCH_BACKING_STORE_BUDGET_BYTES) {
      break
    }
    degraded = true
  }

  const pixelWidth = Math.max(1, Math.round(cssWidth * chosen))
  const pixelHeight = Math.max(1, Math.round(cssHeight * chosen))
  const bytes = pixelWidth * pixelHeight * BYTES_PER_PIXEL
  activeBacking.set(id, bytes)
  return { pixelWidth, pixelHeight, dpr: chosen, bytes, degraded }
}

export function releaseSketchBackingStore(id: string): void {
  activeBacking.delete(id)
}

export function sketchBackingStoreBytes(): number {
  let total = 0
  for (const bytes of activeBacking.values()) total += bytes
  return total
}

export function sketchActiveCanvasCount(): number {
  return activeBacking.size
}

export function clearSketchBackingStore(): void {
  activeBacking.clear()
}
