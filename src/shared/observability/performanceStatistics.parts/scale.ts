import { CANVAS_OPERATION_LABELS } from '../performanceContract'
import { average, percentile, type PerformanceSample } from '../performanceMetrics'
import { isSlowSample, rate } from './sampleBase.ts'

// ===== 画布规模与链路统计 =====
// 画布样本统一在 params 里带 nodeCount / edgeCount / affectedCount / scaleLabel，
// 这里只做纯推导：分桶 → 每桶 P95 → 相邻桶增长率（规模敏感度）→ 链路瀑布。

export const SCALE_BUCKETS = [
  { id: 'lt200', label: '< 200 节点', min: 0, max: 200 },
  { id: '200-1k', label: '200 - 1k', min: 200, max: 1000 },
  { id: '1k-5k', label: '1k - 5k', min: 1000, max: 5000 },
  { id: '5k-20k', label: '5k - 20k', min: 5000, max: 20000 },
  { id: '20k+', label: '20k+', min: 20000, max: Number.POSITIVE_INFINITY },
] as const

export type ScaleBucketId = typeof SCALE_BUCKETS[number]['id']

export const SCALE_BUCKET_LABELS: Record<ScaleBucketId | 'all', string> = {
  all: '全部规模',
  lt200: '< 200 节点',
  '200-1k': '200 - 1k 节点',
  '1k-5k': '1k - 5k 节点',
  '5k-20k': '5k - 20k 节点',
  '20k+': '20k+ 节点',
}

export function scaleBucketOf(nodeCount: number): ScaleBucketId {
  if (!Number.isFinite(nodeCount) || nodeCount < 0) return 'lt200'
  for (const bucket of SCALE_BUCKETS) {
    if (nodeCount >= bucket.min && nodeCount < bucket.max) return bucket.id
  }
  return '20k+'
}

export interface SampleScale {
  nodeCount: number
  edgeCount: number
  affectedCount: number
  hiddenCount: number
  scaleLabel: string
  operation: string
}

function numericParam(params: Record<string, unknown>, key: string): number {
  const value = params[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

export function readSampleScale(sample: PerformanceSample): SampleScale {
  const params = sample.params ?? {}
  const nodeCount = numericParam(params, 'nodeCount')
  const edgeCount = numericParam(params, 'edgeCount')
  const affectedCount = Math.max(1, numericParam(params, 'affectedCount') || 1)
  const hiddenCount = numericParam(params, 'hiddenCount')
  const operation = typeof params.operation === 'string' ? params.operation : ''
  const scaleLabel = typeof params.scaleLabel === 'string' && params.scaleLabel
    ? params.scaleLabel
    : nodeCount > 0 ? `${nodeCount} 节点 · 影响 ${affectedCount}` : ''
  return { nodeCount, edgeCount, affectedCount, hiddenCount, scaleLabel, operation }
}

/** 每个受影响节点的平均耗时，让「移动 1 个节点」与「移动 200 个节点」可横向比较。 */
export function perUnitMs(sample: PerformanceSample): number {
  return Math.round((sample.durationMs / readSampleScale(sample).affectedCount) * 100) / 100
}

export interface ScaleBucketStatistics {
  bucket: ScaleBucketId
  label: string
  count: number
  slowCount: number
  slowRate: number
  p50Ms: number
  p95Ms: number
  avgPerUnitMs: number
}

export function computeScaleStatistics(samples: PerformanceSample[]): ScaleBucketStatistics[] {
  const groups = new Map<ScaleBucketId, PerformanceSample[]>()
  for (const sample of samples) {
    const nodeCount = readSampleScale(sample).nodeCount
    if (nodeCount <= 0) continue
    const bucket = scaleBucketOf(nodeCount)
    const group = groups.get(bucket)
    if (group) group.push(sample)
    else groups.set(bucket, [sample])
  }
  return SCALE_BUCKETS.map((bucket) => {
    const group = groups.get(bucket.id) ?? []
    const durations = group.map((sample) => sample.durationMs).sort((a, b) => a - b)
    const slowCount = group.filter(isSlowSample).length
    return {
      bucket: bucket.id,
      label: bucket.label,
      count: group.length,
      slowCount,
      slowRate: rate(slowCount, group.length),
      p50Ms: percentile(durations, 0.5),
      p95Ms: percentile(durations, 0.95),
      avgPerUnitMs: average(group.map(perUnitMs)),
    }
  })
}

export interface ScaleSensitivity {
  key: string
  label: string
  buckets: Array<{ bucket: ScaleBucketId; label: string; p95Ms: number; count: number }>
  maxGrowthPercent: number
  scaleSensitive: boolean
}

/** 相邻非空规模桶的 P95 增长率；斜率大 = 该操作随节点数劣化，优先排查。 */
export function computeScaleSensitivity(
  samples: PerformanceSample[],
  groupBy: 'operation' | 'metric' = 'operation',
): ScaleSensitivity[] {
  const grouped = new Map<string, PerformanceSample[]>()
  for (const sample of samples) {
    const scale = readSampleScale(sample)
    if (scale.nodeCount <= 0) continue
    const key = groupBy === 'operation' ? (scale.operation || sample.metric) : sample.metric
    const group = grouped.get(key)
    if (group) group.push(sample)
    else grouped.set(key, [sample])
  }
  return Array.from(grouped.entries()).map(([key, group]) => {
    const buckets = SCALE_BUCKETS.map((bucket) => {
      const members = group.filter((sample) => scaleBucketOf(readSampleScale(sample).nodeCount) === bucket.id)
      const durations = members.map((sample) => sample.durationMs).sort((a, b) => a - b)
      return {
        bucket: bucket.id,
        label: bucket.label,
        p95Ms: percentile(durations, 0.95),
        count: members.length,
      }
    })
    const filled = buckets.filter((bucket) => bucket.count > 0)
    let maxGrowthPercent = 0
    for (let index = 1; index < filled.length; index += 1) {
      const previous = filled[index - 1].p95Ms
      if (previous > 0) {
        maxGrowthPercent = Math.max(maxGrowthPercent, ((filled[index].p95Ms - previous) / previous) * 100)
      }
    }
    maxGrowthPercent = Math.round(maxGrowthPercent * 10) / 10
    return {
      key,
      label: groupBy === 'operation'
        ? (CANVAS_OPERATION_LABELS[key as keyof typeof CANVAS_OPERATION_LABELS] ?? key)
        : key,
      buckets,
      maxGrowthPercent,
      scaleSensitive: filled.length >= 2 && maxGrowthPercent >= 50,
    }
  }).sort((a, b) => b.maxGrowthPercent - a.maxGrowthPercent)
}
