import { CANVAS_OPERATION_LABELS, type PerformanceCategoryId, type PerformanceMetricId } from '../performanceContract'
import type { PerformanceSample } from '../performanceMetrics'
import { isSlowSample } from './sampleBase.ts'
import { readSampleScale, scaleBucketOf, type ScaleBucketId } from './scale.ts'

export type TimeRangePreset = 'all' | '15m' | '1h' | '24h'
export type SampleStatusFilter = 'all' | 'success' | 'failed' | 'slow'

export const TIME_RANGE_LABELS: Record<TimeRangePreset, string> = {
  all: '全部',
  '15m': '近 15 分钟',
  '1h': '近 1 小时',
  '24h': '近 24 小时',
}

export const STATUS_LABELS: Record<SampleStatusFilter, string> = {
  all: '全部状态',
  success: '仅成功',
  failed: '仅失败',
  slow: '仅慢操作',
}

export interface PerformanceFilters {
  range: TimeRangePreset
  /** 空数组表示不过滤 */
  categories: PerformanceCategoryId[]
  metrics: PerformanceMetricId[]
  status: SampleStatusFilter
  keyword: string
  /** 画布规模分桶；'all' 表示不按节点数过滤。 */
  scaleBucket: ScaleBucketId | 'all'
  /** 画布动作维度；'all' 或空表示不过滤。可选字段兼容宿主只传部分筛选。 */
  operation?: string
  /** 注入当前时间，纯函数可测试；默认 Date.now()。 */
  nowMs?: number
}

export const DEFAULT_PERFORMANCE_FILTERS: PerformanceFilters = {
  range: 'all',
  categories: [],
  metrics: [],
  status: 'all',
  keyword: '',
  scaleBucket: 'all',
  operation: 'all',
}

/** 工具条下拉选项，直接由契约里的中文标签派生，新增动作无需改页面。 */
export const CANVAS_OPERATION_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'all', label: '全部动作' },
  ...Object.entries(CANVAS_OPERATION_LABELS).map(([value, label]) => ({ value, label })),
]

const RANGE_MS: Record<TimeRangePreset, number> = {
  all: 0,
  '15m': 15 * 60 * 1000,
  '1h': 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
}

export function timeRangeStartMs(range: TimeRangePreset, nowMs: number): number | null {
  return RANGE_MS[range] === 0 ? null : nowMs - RANGE_MS[range]
}

export function formatSampleContext(sample: PerformanceSample): string {
  const params = sample.params ?? {}
  const keys = ['scaleLabel', 'roomPath', 'nodePath', 'documentPath', 'kbPath', 'sourcePath', 'cardPath', 'queryLength']
  for (const key of keys) {
    const value = params[key]
    if (typeof value === 'string' && value) return value
  }
  // 写盘侧没有 store 句柄，只落了数字字段；这里补一个规模摘要，慢样本仍可复现。
  const nodeCount = params.nodeCount
  if (typeof nodeCount === 'number' && nodeCount > 0) {
    const hiddenCount = params.hiddenCount
    return typeof hiddenCount === 'number' && hiddenCount > 0
      ? `${nodeCount} 节点 · 隐藏 ${hiddenCount}`
      : `${nodeCount} 节点`
  }
  const error = params.error
  if (typeof error === 'string' && error) return `失败：${error}`
  return sample.source || sample.module || '未命名上下文'
}

function matchesKeyword(sample: PerformanceSample, keyword: string): boolean {
  const q = keyword.trim().toLowerCase()
  if (!q) return true
  const haystack = [
    sample.metric,
    sample.label,
    sample.shortLabel,
    sample.source,
    sample.module,
    formatSampleContext(sample),
  ].filter(Boolean).join(' ').toLowerCase()
  return haystack.includes(q)
}

export function filterPerformanceSamples(
  samples: PerformanceSample[],
  input: PerformanceFilters = DEFAULT_PERFORMANCE_FILTERS,
): PerformanceSample[] {
  // 宿主可能只传改动的字段；先与默认筛选合并，避免部分筛选对象直接击穿。
  const filters: PerformanceFilters = { ...DEFAULT_PERFORMANCE_FILTERS, ...input }
  const nowMs = filters.nowMs ?? Date.now()
  const startMs = timeRangeStartMs(filters.range, nowMs)
  const categorySet = filters.categories.length > 0 ? new Set(filters.categories) : null
  const metricSet = filters.metrics.length > 0 ? new Set<string>(filters.metrics) : null

  return samples.filter((sample) => {
    if (startMs !== null && sample.timestampMs < startMs) return false
    if (sample.timestampMs > nowMs + 60_000) return false
    if (categorySet && !categorySet.has(sample.category)) return false
    if (metricSet && !metricSet.has(sample.metric)) return false
    if (filters.status === 'success' && !sample.success) return false
    if (filters.status === 'failed' && sample.success) return false
    if (filters.status === 'slow' && !isSlowSample(sample)) return false
    if (filters.scaleBucket !== 'all') {
      const scale = readSampleScale(sample)
      if (scale.nodeCount <= 0 || scaleBucketOf(scale.nodeCount) !== filters.scaleBucket) return false
    }
    if (filters.operation && filters.operation !== 'all'
      && readSampleScale(sample).operation !== filters.operation) return false
    return matchesKeyword(sample, filters.keyword)
  })
}
