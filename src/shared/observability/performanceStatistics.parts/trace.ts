import type { PerformanceSample } from '../performanceMetrics'
import { isSlowSample } from './sampleBase.ts'
import { readSampleScale } from './scale.ts'

export interface TraceSpan {
  id: string
  metric: string
  label: string
  operation: string
  durationMs: number
  offsetMs: number
  success: boolean
  scaleLabel: string
}

export interface TraceGroup {
  traceId: string
  contextKey: string
  startMs: number
  totalMs: number
  slow: boolean
  spans: TraceSpan[]
}

/**
 * 把同一次用户操作的主样本与后台子样本串成瀑布。
 * 全量构建 / 写盘在存储层上报，拿不到主链路 traceId，按同房间 + 时间窗归并。
 */
export function groupByTrace(samples: PerformanceSample[], windowMs = 2000): TraceGroup[] {
  const groups = new Map<string, PerformanceSample[]>()
  const orphans: PerformanceSample[] = []
  for (const sample of samples) {
    if (sample.traceId) {
      const group = groups.get(sample.traceId)
      if (group) group.push(sample)
      else groups.set(sample.traceId, [sample])
    } else {
      orphans.push(sample)
    }
  }
  for (const orphan of orphans) {
    const contextKey = typeof orphan.params?.contextKey === 'string' ? orphan.params.contextKey : ''
    let bestKey: string | null = null
    let bestDistance = Number.POSITIVE_INFINITY
    for (const [traceId, group] of groups) {
      const anchor = group[0]
      const anchorContext = typeof anchor.params?.contextKey === 'string' ? anchor.params.contextKey : ''
      if (contextKey && anchorContext && contextKey !== anchorContext) continue
      const distance = Math.abs(orphan.timestampMs - anchor.timestampMs)
      if (distance <= windowMs && distance < bestDistance) {
        bestDistance = distance
        bestKey = traceId
      }
    }
    if (bestKey) groups.get(bestKey)!.push(orphan)
  }
  return Array.from(groups.entries()).map(([traceId, group]) => {
    const sorted = [...group].sort((a, b) => a.timestampMs - b.timestampMs)
    const startMs = sorted[0].timestampMs
    const spans: TraceSpan[] = sorted.map((sample) => ({
      id: sample.id,
      metric: sample.metric,
      label: sample.label,
      operation: readSampleScale(sample).operation,
      durationMs: sample.durationMs,
      offsetMs: sample.timestampMs - startMs,
      success: sample.success,
      scaleLabel: readSampleScale(sample).scaleLabel,
    }))
    return {
      traceId,
      contextKey: typeof sorted[0].params?.contextKey === 'string' ? sorted[0].params.contextKey : '',
      startMs,
      totalMs: spans.reduce((max, span) => Math.max(max, span.offsetMs + span.durationMs), 0),
      slow: group.some(isSlowSample),
      spans,
    }
  }).sort((a, b) => b.startMs - a.startMs)
}
