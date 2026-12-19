/**
 * 日志契约 · 01 版本 / 等级 / 模块域与本地日键
 * 伴生模块约定见 logContract.ts 头部与 scripts/lib/source-galaxy.mjs。
 */

// ============================================================
// 1. 版本、等级、模块域
// ============================================================

export const LOG_SCHEMA_VERSION = 3
export type LogSchemaVersion = 1 | 2 | 3

export const LOG_LEVELS = ['DEBUG', 'INFO', 'WARN', 'ERROR'] as const
export type LogLevel = (typeof LOG_LEVELS)[number]

export const LOG_LEVEL_ORDER: Record<LogLevel, number> = {
  DEBUG: 0,
  INFO: 1,
  WARN: 2,
  ERROR: 3,
}

export const DEFAULT_LOG_LEVEL: LogLevel = 'INFO'
export const DEV_LOG_LEVEL: LogLevel = 'DEBUG'

// ============================================================
// 1.1 日期口径：日志分片一律按「用户本地日」（D12）
// ============================================================

/**
 * 日志分片名 / 查询条件用的日期键（YYYY-MM-DD），按**用户本地时区**计算。
 *
 * 主进程 electron/log-service.js 的 _dateStr 用 getFullYear/getMonth/getDate，
 * 渲染侧日期筛选、导出文件名也必须用同一口径。若改用
 * `new Date().toISOString().slice(0, 10)`（UTC），UTC+8 的 00:00–08:00 会指向
 * 前一天，表现为「当天的日志一条都查不到、回放是空的」——P4.5 实测命中。
 * 无效输入返回空串，供 UI 过滤时安全跳过。
 */
export function logDayKey(value: Date | string | number = new Date()): string {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const yyyy = date.getFullYear()
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd}`
}
