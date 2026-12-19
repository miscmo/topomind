import { CANVAS_OPERATION_LABELS } from '../performanceContract'
import { average, percentile, type PerformanceSample } from '../performanceMetrics'
import { isSlowSample } from './sampleBase.ts'
import { computeScaleSensitivity, perUnitMs, readSampleScale } from './scale.ts'

export interface OperationStatistics {
  operation: string
  label: string
  count: number
  slowCount: number
  failCount: number
  p50Ms: number
  p95Ms: number
  avgPerUnitMs: number
  scaleSensitive: boolean
}

export function computeOperationStatistics(samples: PerformanceSample[]): OperationStatistics[] {
  const grouped = new Map<string, PerformanceSample[]>()
  for (const sample of samples) {
    const operation = readSampleScale(sample).operation
    if (!operation) continue
    const group = grouped.get(operation)
    if (group) group.push(sample)
    else grouped.set(operation, [sample])
  }
  const sensitivity = new Map(
    computeScaleSensitivity(samples, 'operation').map((item) => [item.key, item.scaleSensitive]),
  )
  return Array.from(grouped.entries()).map(([operation, group]) => {
    const durations = group.map((sample) => sample.durationMs).sort((a, b) => a - b)
    return {
      operation,
      label: CANVAS_OPERATION_LABELS[operation as keyof typeof CANVAS_OPERATION_LABELS] ?? operation,
      count: group.length,
      slowCount: group.filter(isSlowSample).length,
      failCount: group.filter((sample) => !sample.success).length,
      p50Ms: percentile(durations, 0.5),
      p95Ms: percentile(durations, 0.95),
      avgPerUnitMs: average(group.map(perUnitMs)),
      scaleSensitive: sensitivity.get(operation) ?? false,
    }
  }).sort((a, b) => b.p95Ms - a.p95Ms)
}
