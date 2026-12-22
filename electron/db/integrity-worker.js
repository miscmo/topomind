/**
 * 数据库完整性校验工作线程。
 *
 * 只做只读 `PRAGMA integrity_check` + schema 版本读取；由 connection.js 在
 * 工作区打开后延迟调度，避免 84MB 级整库扫描占用主进程事件循环。
 * 只允许读取 workerData.file，不接触其他文件、不写库。
 */
import { parentPort, workerData } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'

const startedAt = Date.now()
const input = workerData && typeof workerData === 'object' ? workerData : {}
let database = null
let result
try {
  database = new DatabaseSync(String(input.file || ''), { open: true, readOnly: true })
  database.exec('PRAGMA busy_timeout = 5000')
  const versionRow = database.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()
  const schemaVersion = Number(versionRow?.value ?? 0)
  const check = database.prepare('PRAGMA integrity_check').get()
  const integrity = typeof check?.integrity_check === 'string'
    ? check.integrity_check
    : String(check?.integrity_check ?? '')
  result = { ok: integrity === 'ok', integrity, schemaVersion, durationMs: Date.now() - startedAt }
} catch (error) {
  result = {
    ok: false,
    integrity: null,
    schemaVersion: null,
    durationMs: Date.now() - startedAt,
    error: error instanceof Error ? error.message : String(error),
  }
} finally {
  try { database?.close() } catch { /* 关闭失败不影响校验结果 */ }
}

parentPort?.postMessage(result)
