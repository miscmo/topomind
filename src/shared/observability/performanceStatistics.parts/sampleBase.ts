import type { PerformanceSample } from '../performanceMetrics'

/** 慢操作 = 成功但超过该指标阈值；失败样本单独统计，不混进慢操作。 */
export function isSlowSample(sample: PerformanceSample): boolean {
  return sample.success && sample.durationMs > sample.thresholdMs
}

export function rate(part: number, total: number): number {
  return total === 0 ? 0 : (part / total) * 100
}
