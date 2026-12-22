/**
 * 手势性能样本口径的唯一来源（零依赖纯函数，门禁可 esbuild 真跑）。
 *
 * 一次手势可能持续数秒，其中大部分时间是用户「按住不动」。把总时长当成操作耗时
 * 去和 drag=300 / zoom=400 / pan=200ms 的单次阈值比，会把每一次普通拖拽都判成慢
 * 操作——真实样本里 pan / zoom 曾因此虚高到 71.4% / 62.5% 慢率。
 * 真正需要监控的是最慢的一帧（主线程卡顿），所以：
 *   durationMs = maxFrameMs，整个手势时长另存 elapsedMs 供追溯，不参与慢判定。
 *
 * 【P1-1 帧间隔口径】maxFrameMs 不再取「相邻 pointer/change 事件间隔」：事件间隔
 * 里混入了用户按住不动的 idle gap，一次 2s 的停顿会被当成 2000ms 的慢帧。
 * 现在手势期间用 rAF 连续采样真实渲染帧间隔（见 createGestureFrameSampler）：
 *   - 按住不动时 rAF 仍按刷新率回调，间隔 ~16ms，不会误报慢帧；
 *   - 主线程真正卡死时 rAF 会跟着停摆，恢复后的第一帧记录下真实卡顿间隔；
 *   - 超过 GESTURE_IDLE_GAP_MS 且间隔内没有任何交互事件的空洞（页面被挂起 /
 *     窗口被遮挡导致 rAF 停摆）不计入最慢帧，只记进 idleGapMs 供追溯；
 *   - resize 单帧即时 change 仍按事件 frameCount<=1 过滤（React Flow 的自动尺寸
 *     变更没有逐帧过程，真实数据里 2768 条 resize 样本全是 frameCount=1 噪声）。
 */
export interface GestureTimingInput {
  frameCount: number
  maxFrameMs: number
  /** 从手势开始到结束的总时长（含静止停留），只作追溯，不参与慢判定。 */
  elapsedMs: number
  /** 该手势类型是否丢弃「只有一帧」的即时 change。resize 为 true，drag / zoom / pan 为 false。 */
  dropSingleFrame: boolean
}

export interface GestureSampleTiming {
  /** 参与 isSlowSample 判定的耗时：最慢一帧。 */
  durationMs: number
  elapsedMs: number
  maxFrameMs: number
}

/** 返回 null 表示这次交互不该产生手势样本。 */
export function resolveGestureSampleTiming(input: GestureTimingInput): GestureSampleTiming | null {
  if (input.dropSingleFrame && input.frameCount <= 1) return null
  const safe = (value: number) => (Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0)
  const maxFrameMs = safe(input.maxFrameMs)
  return {
    durationMs: maxFrameMs,
    elapsedMs: safe(input.elapsedMs),
    maxFrameMs,
  }
}

/** 超过该间隔且间隔内无任何交互事件，视为用户静止 / 页面挂起产生的 idle gap，不计慢帧。 */
export const GESTURE_IDLE_GAP_MS = 120

export interface GestureFrameStats {
  /** 活跃帧最大间隔（ms），即最终上报的 maxFrameMs；无帧时为 0。 */
  maxFrameMs: number
  /** 采到的相邻帧间隔数（不含建立基准的首帧）。 */
  frameCount: number
  /** 被剔除的最长 idle 间隔（ms），仅追溯。 */
  idleGapMs: number
  /** 活跃帧间隔累计时长（ms，已剔除 idle），仅追溯。 */
  activeMs: number
}

export interface GestureFrameSampler {
  /** 手势事件（pointermove / change / zoom）到达时调用，标记该时刻处于活跃交互。 */
  event(at?: number): void
  /** rAF 回调时间戳（与 performance.now 同源）到达时调用。 */
  frame(at: number): void
  /** 手势结束时读取累计统计。 */
  stats(): GestureFrameStats
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
}

/**
 * 以 rAF 帧间隔为唯一真源的手势帧统计器（纯逻辑，不直接调 rAF）。
 * 采样器必须由调用方在每次手势开始时新建，手势结束 / 卸载时丢弃。
 */
export function createGestureFrameSampler(startedAt: number): GestureFrameSampler {
  const origin = Number.isFinite(startedAt) ? startedAt : 0
  let lastFrameAt: number | null = null
  let lastEventAt = origin
  let maxFrameMs = 0
  let frameCount = 0
  let idleGapMs = 0
  let activeMs = 0
  const safe = (value: number) => (Number.isFinite(value) ? Math.max(0, value) : 0)

  return {
    event(at: number = nowMs()) {
      const timestamp = safe(at)
      if (timestamp > lastEventAt) lastEventAt = timestamp
    },
    frame(at: number) {
      const timestamp = safe(at)
      if (lastFrameAt === null) {
        lastFrameAt = timestamp
        return
      }
      const gapStart = lastFrameAt
      const delta = Math.max(0, timestamp - gapStart)
      lastFrameAt = timestamp
      frameCount += 1
      // 短间隔（连续渲染）或间隔内有交互事件（持续拖动 / 卡顿恢复后补发的事件）→ 活跃帧；
      // 否则是静默空洞（按住不动且 rAF 停摆 / 页面挂起），不计入慢帧。
      const active = delta <= GESTURE_IDLE_GAP_MS || lastEventAt >= gapStart
      if (active) {
        if (delta > maxFrameMs) maxFrameMs = delta
        activeMs += delta
      } else if (delta > idleGapMs) {
        idleGapMs = delta
      }
    },
    stats(): GestureFrameStats {
      return {
        maxFrameMs: Math.round(maxFrameMs),
        frameCount,
        idleGapMs: Math.round(idleGapMs),
        activeMs: Math.round(activeMs),
      }
    },
  }
}

/**
 * 在手势存续期间持续驱动 rAF 帧采样（返回停止函数）。
 * 渲染环境缺失 rAF（Node 回归）时退化为空实现，由调用方回退到事件间隔。
 */
export function startGestureFrameLoop(sampler: GestureFrameSampler): () => void {
  if (typeof requestAnimationFrame !== 'function' || typeof cancelAnimationFrame !== 'function') {
    return () => {}
  }
  let frameId = requestAnimationFrame(function tick(timestamp: number) {
    sampler.frame(typeof timestamp === 'number' ? timestamp : nowMs())
    frameId = requestAnimationFrame(tick)
  })
  return () => {
    if (frameId) cancelAnimationFrame(frameId)
    frameId = 0
  }
}
