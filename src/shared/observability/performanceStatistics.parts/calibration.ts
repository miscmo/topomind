import {
  CANVAS_OPERATION_LABELS,
  CANVAS_OPERATION_THRESHOLDS,
  type CanvasOperationId,
} from '../performanceContract'
import { percentile, type PerformanceSample } from '../performanceMetrics'
import { isSlowSample, rate } from './sampleBase.ts'
import {
  SCALE_BUCKETS,
  SCALE_BUCKET_LABELS,
  readSampleScale,
  scaleBucketOf,
  type ScaleBucketId,
} from './scale.ts'

// ===== 规模阈值标定 =====
// 动态阈值 thresholdForScale 只在埋点时写进 params.thresholdMs，统计层不需要知道
// 它怎么算的；这里反过来用「样本里实际生效的阈值」评估标定效果：按动作 × 规模桶
// 看慢率与 P95/阈值比，指出哪些组合过紧（全标红）或过松（永远抓不到慢操作），
// 并给出建议放宽倍数。纯函数，可被回归脚本 esbuild 真跑，也是标定脚本的算法核心。

export type CalibrationVerdict = 'insufficient' | 'too_tight' | 'healthy' | 'too_loose'

/** 少于该样本数的分组不下结论，避免用一两条样本去改阈值。 */
export const CALIBRATION_MIN_SAMPLES = 5
/** 慢率高于此值且 P95 已越线 → 阈值过紧，慢样本失去区分度。 */
export const CALIBRATION_TIGHT_SLOW_RATE = 30
/** 零慢样本且 P95 不到阈值这个比例 → 阈值过松，抓不到慢操作。 */
export const CALIBRATION_LOOSE_RATIO = 0.5

export const CALIBRATION_VERDICT_LABELS: Record<CalibrationVerdict, string> = {
  insufficient: '样本不足',
  too_tight: '阈值过紧',
  healthy: '标定合理',
  too_loose: '阈值过松',
}

export interface ScaleCalibrationRow {
  operation: string
  label: string
  bucket: ScaleBucketId
  bucketLabel: string
  count: number
  /** 成功样本数；失败样本单独计，不参与分位数与慢率分母。 */
  successCount: number
  p50Ms: number
  p95Ms: number
  /** 契约里的静态阈值（未做规模放宽）。 */
  baseThresholdMs: number
  /** 该组样本实际生效阈值的中位数（埋点已按规模放宽）。 */
  effectiveThresholdMs: number
  /** effective / base，即当前实际放宽倍数。 */
  appliedFactor: number
  slowCount: number
  slowRate: number
  /** P95 / 生效阈值；> 1 表示尾部已越过阈值。 */
  p95ToThresholdRatio: number
  verdict: CalibrationVerdict
  /** 建议把 appliedFactor 调整到多少；仅作为调参参考，不自动改契约。 */
  suggestedFactor: number
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export function computeScaleCalibration(
  samples: PerformanceSample[],
  minSamples = CALIBRATION_MIN_SAMPLES,
): ScaleCalibrationRow[] {
  const groups = new Map<string, PerformanceSample[]>()
  for (const sample of samples) {
    const scale = readSampleScale(sample)
    if (scale.nodeCount <= 0 || !scale.operation) continue
    const key = `${scale.operation}|${scaleBucketOf(scale.nodeCount)}`
    const group = groups.get(key)
    if (group) group.push(sample)
    else groups.set(key, [sample])
  }

  const bucketOrder = new Map<ScaleBucketId, number>(SCALE_BUCKETS.map((bucket, index) => [bucket.id, index]))
  const rows: ScaleCalibrationRow[] = []
  for (const [key, group] of groups) {
    const [operation, bucketId] = key.split('|') as [string, ScaleBucketId]
    // 失败样本的耗时是异常栈/超时值，混进 P95 会把阈值误判成「过紧」。
    const successful = group.filter((sample) => sample.success)
    const durations = successful.map((sample) => sample.durationMs).sort((a, b) => a - b)
    const thresholds = group.map((sample) => sample.thresholdMs).sort((a, b) => a - b)
    const effectiveThresholdMs = percentile(thresholds, 0.5)
    const contractBase = CANVAS_OPERATION_THRESHOLDS[operation as CanvasOperationId]
    const baseThresholdMs = typeof contractBase === 'number' && contractBase > 0
      ? contractBase
      : (effectiveThresholdMs > 0 ? effectiveThresholdMs : 1)
    const appliedFactor = round2(effectiveThresholdMs / baseThresholdMs)
    const p95Ms = percentile(durations, 0.95)
    const p95ToThresholdRatio = effectiveThresholdMs > 0 ? round2(p95Ms / effectiveThresholdMs) : 0
    const slowCount = group.filter(isSlowSample).length
    const slowRate = rate(slowCount, successful.length)

    let verdict: CalibrationVerdict
    let suggestedFactor = appliedFactor
    if (successful.length < minSamples) {
      verdict = 'insufficient'
    } else if (slowRate > CALIBRATION_TIGHT_SLOW_RATE && p95ToThresholdRatio > 1) {
      verdict = 'too_tight'
      suggestedFactor = round2(appliedFactor * clamp(p95ToThresholdRatio, 1, 2.5))
    } else if (slowCount === 0 && p95ToThresholdRatio < CALIBRATION_LOOSE_RATIO) {
      verdict = 'too_loose'
      suggestedFactor = round2(appliedFactor * clamp(p95ToThresholdRatio, 0.5, 1))
    } else {
      verdict = 'healthy'
    }

    rows.push({
      operation,
      label: CANVAS_OPERATION_LABELS[operation as CanvasOperationId] ?? operation,
      bucket: bucketId,
      bucketLabel: SCALE_BUCKET_LABELS[bucketId],
      count: group.length,
      successCount: successful.length,
      p50Ms: percentile(durations, 0.5),
      p95Ms,
      baseThresholdMs,
      effectiveThresholdMs,
      appliedFactor,
      slowCount,
      slowRate: round2(slowRate),
      p95ToThresholdRatio,
      verdict,
      suggestedFactor,
    })
  }

  return rows.sort((a, b) =>
    (bucketOrder.get(a.bucket) ?? 0) - (bucketOrder.get(b.bucket) ?? 0)
    || b.slowRate - a.slowRate
    || a.operation.localeCompare(b.operation))
}

export interface CalibrationSummary {
  totalRows: number
  sampleCount: number
  healthy: number
  tooTight: number
  tooLoose: number
  insufficient: number
  /** 慢率最高的过紧组合，报告里作为首选调参对象。 */
  worst: ScaleCalibrationRow | null
}

export function computeCalibrationSummary(rows: ScaleCalibrationRow[]): CalibrationSummary {
  const tight = rows.filter((row) => row.verdict === 'too_tight')
  return {
    totalRows: rows.length,
    sampleCount: rows.reduce((sum, row) => sum + row.count, 0),
    healthy: rows.filter((row) => row.verdict === 'healthy').length,
    tooTight: tight.length,
    tooLoose: rows.filter((row) => row.verdict === 'too_loose').length,
    insufficient: rows.filter((row) => row.verdict === 'insufficient').length,
    worst: tight.reduce<ScaleCalibrationRow | null>((current, row) =>
      !current || row.slowRate > current.slowRate ? row : current, null),
  }
}
