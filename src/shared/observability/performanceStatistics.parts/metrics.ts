import {
  PERFORMANCE_CATEGORIES,
  PERFORMANCE_CATEGORY_IDS,
  type PerformanceCategoryId,
  type PerformanceMetricId,
} from '../performanceContract'
import { average, percentile, type PerformanceSample } from '../performanceMetrics'
import { isSlowSample, rate } from './sampleBase.ts'

/**
 * 统计层只需要定义表的基础字段。宿主插件 API 里的定义是「可选元数据」版本，
 * shared 里的定义是「完整元数据」版本，两者都能直接传进来，避免页面再造一份适配类型。
 */
export interface StatisticsMetricDefinition {
  id: PerformanceMetricId
  label: string
  shortLabel: string
  color: string
  thresholdMs: number
  category?: PerformanceCategoryId
  categoryLabel?: string
  description?: string
}

export interface MetricStatistics {
  metric: PerformanceMetricId
  label: string
  shortLabel: string
  color: string
  category: PerformanceCategoryId
  categoryLabel: string
  thresholdMs: number
  description: string
  count: number
  successCount: number
  failCount: number
  slowCount: number
  successRate: number
  slowRate: number
  avgMs: number
  minMs: number
  maxMs: number
  p50Ms: number
  p90Ms: number
  p95Ms: number
  p99Ms: number
  lastTimestampMs: number
}

/** 按定义表顺序输出全部指标（含 count=0），页面可据此显示「已接入但未采样」。 */
export function computeMetricStatistics(
  samples: PerformanceSample[],
  definitions: StatisticsMetricDefinition[],
): MetricStatistics[] {
  const grouped = new Map<string, PerformanceSample[]>()
  for (const sample of samples) {
    const bucket = grouped.get(sample.metric)
    if (bucket) bucket.push(sample)
    else grouped.set(sample.metric, [sample])
  }

  return definitions.map((definition) => {
    const group = grouped.get(definition.id) ?? []
    const durations = group.map((sample) => sample.durationMs).sort((a, b) => a - b)
    const successCount = group.filter((sample) => sample.success).length
    const slowCount = group.filter(isSlowSample).length
    const category = definition.category ?? 'runtime'
    return {
      metric: definition.id,
      label: definition.label,
      shortLabel: definition.shortLabel,
      color: definition.color,
      category,
      categoryLabel: definition.categoryLabel ?? PERFORMANCE_CATEGORIES[category].label,
      thresholdMs: definition.thresholdMs,
      description: definition.description ?? '',
      count: group.length,
      successCount,
      failCount: group.length - successCount,
      slowCount,
      successRate: rate(successCount, group.length),
      slowRate: rate(slowCount, group.length),
      avgMs: average(durations),
      minMs: durations[0] ?? 0,
      maxMs: durations[durations.length - 1] ?? 0,
      p50Ms: percentile(durations, 0.5),
      p90Ms: percentile(durations, 0.9),
      p95Ms: percentile(durations, 0.95),
      p99Ms: percentile(durations, 0.99),
      lastTimestampMs: group.reduce((max, sample) => Math.max(max, sample.timestampMs), 0),
    }
  })
}

export interface CategoryStatistics {
  category: PerformanceCategoryId
  label: string
  color: string
  count: number
  failCount: number
  slowCount: number
  p95Ms: number
}

export function computeCategoryStatistics(
  samples: PerformanceSample[],
): CategoryStatistics[] {
  return PERFORMANCE_CATEGORY_IDS.map((category) => {
    const group = samples.filter((sample) => sample.category === category)
    const durations = group.map((sample) => sample.durationMs).sort((a, b) => a - b)
    return {
      category,
      label: PERFORMANCE_CATEGORIES[category].label,
      color: PERFORMANCE_CATEGORIES[category].color,
      count: group.length,
      failCount: group.filter((sample) => !sample.success).length,
      slowCount: group.filter(isSlowSample).length,
      p95Ms: percentile(durations, 0.95),
    }
  })
}

export interface PerformanceOverview {
  total: number
  successCount: number
  failCount: number
  slowCount: number
  successRate: number
  slowRate: number
  avgMs: number
  p50Ms: number
  p95Ms: number
  p99Ms: number
  activeMetricCount: number
  sessionCount: number
  coveredMetricCount: number
  firstTimestampMs: number
  lastTimestampMs: number
}

export function computePerformanceOverview(
  samples: PerformanceSample[],
  definitions: Pick<StatisticsMetricDefinition, 'id'>[],
): PerformanceOverview {
  const durations = samples.map((sample) => sample.durationMs).sort((a, b) => a - b)
  const successCount = samples.filter((sample) => sample.success).length
  const slowCount = samples.filter(isSlowSample).length
  const sessions = new Set(samples.map((sample) => sample.sessionId).filter(Boolean))
  const metrics = new Set(samples.map((sample) => sample.metric))
  const timestamps = samples.map((sample) => sample.timestampMs)
  return {
    total: samples.length,
    successCount,
    failCount: samples.length - successCount,
    slowCount,
    successRate: rate(successCount, samples.length),
    slowRate: rate(slowCount, samples.length),
    avgMs: average(durations),
    p50Ms: percentile(durations, 0.5),
    p95Ms: percentile(durations, 0.95),
    p99Ms: percentile(durations, 0.99),
    activeMetricCount: metrics.size,
    sessionCount: sessions.size,
    coveredMetricCount: definitions.length,
    firstTimestampMs: timestamps.length ? Math.min(...timestamps) : 0,
    lastTimestampMs: timestamps.length ? Math.max(...timestamps) : 0,
  }
}

export interface TimeBucket {
  startMs: number
  endMs: number
  count: number
  failCount: number
  slowCount: number
  avgMs: number
  p95Ms: number
}

/**
 * 按样本实际时间跨度等宽分桶（不是按固定自然时间），纯函数、不依赖当前时间。
 * 空桶会保留，页面才能看出「这一段没有操作」而不是把折线连起来。
 */
export function bucketPerformanceSamples(
  samples: PerformanceSample[],
  bucketCount = 24,
): TimeBucket[] {
  const count = Math.max(1, Math.floor(bucketCount))
  if (samples.length === 0) return []
  const timestamps = samples.map((sample) => sample.timestampMs)
  const min = Math.min(...timestamps)
  const max = Math.max(...timestamps)
  const span = Math.max(max - min, 60_000)
  const width = span / count
  const buckets: TimeBucket[] = Array.from({ length: count }, (_, index) => ({
    startMs: min + index * width,
    endMs: min + (index + 1) * width,
    count: 0,
    failCount: 0,
    slowCount: 0,
    avgMs: 0,
    p95Ms: 0,
  }))
  const groups: number[][] = Array.from({ length: count }, () => [])
  for (const sample of samples) {
    const index = Math.min(count - 1, Math.floor((sample.timestampMs - min) / width))
    const bucket = buckets[index]
    bucket.count += 1
    if (!sample.success) bucket.failCount += 1
    if (isSlowSample(sample)) bucket.slowCount += 1
    groups[index].push(sample.durationMs)
  }
  for (let index = 0; index < count; index += 1) {
    const sorted = groups[index].sort((a, b) => a - b)
    buckets[index].avgMs = average(sorted)
    buckets[index].p95Ms = percentile(sorted, 0.95)
  }
  return buckets
}

export interface TrendComparison {
  currentMs: number
  previousMs: number
  deltaPercent: number
  direction: 'up' | 'down' | 'flat'
}

/** 前半段 vs 后半段的 P95 变化；样本太少时返回 flat，避免给出误导性结论。 */
export function computeTrend(samples: PerformanceSample[]): TrendComparison {
  if (samples.length < 4) return { currentMs: 0, previousMs: 0, deltaPercent: 0, direction: 'flat' }
  const sorted = [...samples].sort((a, b) => a.timestampMs - b.timestampMs)
  const middle = Math.floor(sorted.length / 2)
  const previous = percentile(sorted.slice(0, middle).map((s) => s.durationMs).sort((a, b) => a - b), 0.95)
  const current = percentile(sorted.slice(middle).map((s) => s.durationMs).sort((a, b) => a - b), 0.95)
  const deltaPercent = previous === 0 ? 0 : ((current - previous) / previous) * 100
  return {
    currentMs: current,
    previousMs: previous,
    deltaPercent,
    direction: Math.abs(deltaPercent) < 5 ? 'flat' : deltaPercent > 0 ? 'up' : 'down',
  }
}

export function rankSlowSamples(samples: PerformanceSample[], limit = 8): PerformanceSample[] {
  return [...samples].sort((a, b) => b.durationMs - a.durationMs).slice(0, Math.max(0, limit))
}
