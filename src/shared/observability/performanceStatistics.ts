/**
 * 性能指标计算与统计 —— 纯函数层，零 DOM / 零 React / 零 IPC 依赖。
 *
 * 这里只做「样本 → 指标」的推导，不负责取数（取数在宿主 PerformanceApi），
 * 也不负责渲染（渲染在 builtin/monitor/performance/）。因此可以被回归脚本用
 * esbuild 打包后真跑，而不是只检查源码里有没有某几个字符串。
 *
 * 实现位于 ./performanceStatistics.parts/（样本基础 / 规模桶 / 筛选 / 指标聚合 /
 * 操作与链路 / 标定），本入口只做聚合再导出，调用方与门禁的 import 路径保持不变。
 */
export type { TimeRangePreset, SampleStatusFilter, PerformanceFilters } from './performanceStatistics.parts/filters.ts'
export {
  TIME_RANGE_LABELS,
  STATUS_LABELS,
  DEFAULT_PERFORMANCE_FILTERS,
  CANVAS_OPERATION_OPTIONS,
  timeRangeStartMs,
  formatSampleContext,
  filterPerformanceSamples,
} from './performanceStatistics.parts/filters.ts'
export { isSlowSample } from './performanceStatistics.parts/sampleBase.ts'
export type {
  StatisticsMetricDefinition,
  MetricStatistics,
  CategoryStatistics,
  PerformanceOverview,
  TimeBucket,
  TrendComparison,
} from './performanceStatistics.parts/metrics.ts'
export {
  computeMetricStatistics,
  computeCategoryStatistics,
  computePerformanceOverview,
  bucketPerformanceSamples,
  computeTrend,
  rankSlowSamples,
} from './performanceStatistics.parts/metrics.ts'
export type {
  ScaleBucketId,
  SampleScale,
  ScaleBucketStatistics,
  ScaleSensitivity,
} from './performanceStatistics.parts/scale.ts'
export {
  SCALE_BUCKETS,
  SCALE_BUCKET_LABELS,
  scaleBucketOf,
  readSampleScale,
  perUnitMs,
  computeScaleStatistics,
  computeScaleSensitivity,
} from './performanceStatistics.parts/scale.ts'
export type { OperationStatistics } from './performanceStatistics.parts/operations.ts'
export { computeOperationStatistics } from './performanceStatistics.parts/operations.ts'
export type { TraceSpan, TraceGroup } from './performanceStatistics.parts/trace.ts'
export { groupByTrace } from './performanceStatistics.parts/trace.ts'
export type {
  CalibrationVerdict,
  ScaleCalibrationRow,
  CalibrationSummary,
} from './performanceStatistics.parts/calibration.ts'
export {
  CALIBRATION_MIN_SAMPLES,
  CALIBRATION_TIGHT_SLOW_RATE,
  CALIBRATION_LOOSE_RATIO,
  CALIBRATION_VERDICT_LABELS,
  computeScaleCalibration,
  computeCalibrationSummary,
} from './performanceStatistics.parts/calibration.ts'
