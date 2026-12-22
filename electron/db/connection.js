/**
 * SQLite 唯一真源：连接生命周期（主进程专用）。
 *
 * - Electron 41 = Node v24.14，node:sqlite 已稳定；同步 DatabaseSync 与本项目
 *   既有的同步 IO 形状一致，不需要 native addon / electron-rebuild / asarUnpack。
 * - 每个工作目录一个库：<workDir>/topomind.db。工作区切换先 checkpoint 再 close。
 * - WAL + synchronous=NORMAL + foreign_keys=ON + busy_timeout，单写者语义。
 * - 预留多设备同步：meta.workspace_id 是稳定的库标识，当前不参与任何同步逻辑。
 */
import nodeFs from 'node:fs'
import nodePath from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { createSchema, MIN_SCHEMA_VERSION, SCHEMA_VERSION } from './schema.js'

export const DB_FILE_NAME = 'topomind.db'
export const dbFilePath = (workDir) => nodePath.join(workDir, DB_FILE_NAME)

const active = new Map()

/**
 * 热路径探测只回答「文件存在 + schema 版本可用」，不做全库 integrity_check。
 * full integrity_check 是 O(库大小) 的整库同步扫描（84MB 实测约 333ms），
 * 放在每个 db:* IPC 的鉴权闸门上会把主进程事件循环占住，所有并发 IPC 一起排队。
 * 完整性校验改为工作区打开后的后台异步任务（Worker，不占主进程事件循环），
 * 见 scheduleDatabaseIntegrityCheck / verifyDatabaseIntegrity。
 * - 轻量探测按库文件 stat 签名 + 60s TTL 缓存；外部替换/schema 变化后重新读取版本；
 * - 只缓存有效结果，打不开或版本不支持的库每次都重新探测。
 */
const INSPECT_CACHE_TTL_MS = 60_000
const inspectCache = new Map()

export function resetInspectDatabaseCache() {
  inspectCache.clear()
}

export function requireWorkDir(workDir) {
  if (typeof workDir !== 'string' || !workDir.trim()) throw new Error('工作目录路径无效')
  const resolved = nodePath.resolve(workDir)
  if (!nodePath.isAbsolute(resolved)) throw new Error('工作目录必须是绝对路径')
  return resolved
}

/** 打开（或复用）工作目录的库；不存在时建库并初始化 schema。 */
export function openDatabase(workDir, options = {}) {
  const root = requireWorkDir(workDir)
  const file = dbFilePath(root)
  const existing = active.get(root)
  if (existing && !existing.closed) return existing
  if (!nodeFs.existsSync(root)) nodeFs.mkdirSync(root, { recursive: true })
  const database = new DatabaseSync(file, { open: true })
  database.exec('PRAGMA journal_mode = WAL')
  database.exec('PRAGMA synchronous = NORMAL')
  database.exec('PRAGMA foreign_keys = ON')
  database.exec('PRAGMA busy_timeout = 5000')
  try {
    createSchema(database, { workspaceId: options.workspaceId, backupDir: nodePath.join(root, 'backups') })
  } catch (error) {
    // 迁移失败 / 版本过高：必须关掉刚打开的句柄，否则 Windows 下文件被锁死无法清理或替换。
    try { database.close() } catch { /* 关闭失败保留原异常 */ }
    throw error
  }
  // schema 迁移会改 meta.schema_version，但同毫秒内文件 stat 未必变化：主动失效探测缓存。
  inspectCache.delete(root)
  const info = {
    workDir: root,
    file,
    db: database,
    closed: false,
    close() {
      if (this.closed) return
      try { database.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch { /* 关闭时尽力 checkpoint */ }
      database.close()
      this.closed = true
      if (active.get(root) === this) active.delete(root)
    },
    checkpoint() {
      if (this.closed) return
      database.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    },
    /** 事务包装：任一语句失败整体回滚，绝不半写。 */
    transaction(fn) {
      database.exec('BEGIN IMMEDIATE')
      try {
        const result = fn()
        database.exec('COMMIT')
        return result
      } catch (error) {
        try { database.exec('ROLLBACK') } catch { /* 回滚失败保留原异常 */ }
        throw error
      }
    },
  }
  active.set(root, info)
  return info
}

/** 轻量只读探测：库文件存在、可读且 schema 版本可用；不做全库完整性扫描。 */
export function inspectDatabase(workDir) {
  const root = requireWorkDir(workDir)
  const file = dbFilePath(root)
  let stat
  try { stat = nodeFs.statSync(file) } catch {
    inspectCache.delete(root)
    return { exists: false, version: 0, valid: false }
  }
  const stamp = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
  const cached = inspectCache.get(root)
  if (cached && cached.stamp === stamp && cached.result.valid
    && Date.now() - cached.at < INSPECT_CACHE_TTL_MS) {
    return { ...cached.result }
  }
  let database = null
  try {
    database = new DatabaseSync(file, { open: true, readOnly: true })
    const row = database.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()
    const version = Number(row?.value ?? 0)
    // 旧版本（>= MIN_SCHEMA_VERSION）仍视为有效库：真正打开时由 createSchema 备份 + 迁移。
    const migratable = version >= MIN_SCHEMA_VERSION && version <= SCHEMA_VERSION
    const result = {
      exists: true,
      version,
      valid: migratable,
      ...(migratable && version < SCHEMA_VERSION ? { needsMigration: true } : {}),
    }
    if (result.valid) inspectCache.set(root, { stamp, at: Date.now(), result })
    else inspectCache.delete(root)
    return result
  } catch (error) {
    inspectCache.delete(root)
    return { exists: true, version: 0, valid: false, error: error?.message }
  } finally {
    try { database?.close() } catch { /* 忽略 */ }
  }
}

/** 完整性校验结果（只读离线副本或后台工作线程共用形状）。 */
/**
 * @typedef {{
 *   ok: boolean,
 *   integrity: string | null,
 *   schemaVersion: number | null,
 *   durationMs: number,
 *   checkedAt?: number,
 *   error?: string,
 * }} IntegrityResult
 */

/**
 * @typedef {{
 *   status: 'scheduled' | 'running' | 'ok' | 'failed',
 *   checkedAt: number,
 *   result: IntegrityResult | null,
 *   promise: Promise<IntegrityResult> | null,
 *   timer: ReturnType<typeof setTimeout> | null,
 *   worker: Worker | null,
 * }} IntegrityState
 */

/** @type {Map<string, IntegrityState>} */
const integrityChecks = new Map()

const INTEGRITY_CHECK_DELAY_MS = 5_000
const INTEGRITY_RECHECK_TTL_MS = 10 * 60_000

/**
 * 同步完整性校验：用于显式检修/测试，不要在 IPC 热路径调用。
 * 会同步扫描整库（84MB 约 333ms）。
 * @param {string} workDir
 * @returns {IntegrityResult}
 */
export function verifyDatabaseIntegrity(workDir) {
  const root = requireWorkDir(workDir)
  const startedAt = Date.now()
  /** @type {DatabaseSync | null} */
  let database = null
  try {
    database = new DatabaseSync(dbFilePath(root), { open: true, readOnly: true })
    database.exec('PRAGMA busy_timeout = 5000')
    const versionRow = database.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()
    const schemaVersion = Number(versionRow?.value ?? 0)
    const check = database.prepare('PRAGMA integrity_check').get()
    const integrity = typeof check?.integrity_check === 'string'
      ? check.integrity_check
      : String(check?.integrity_check ?? '')
    return {
      ok: integrity === 'ok' && schemaVersion === SCHEMA_VERSION,
      integrity,
      schemaVersion,
      durationMs: Date.now() - startedAt,
      checkedAt: Date.now(),
      ...(integrity !== 'ok' ? { error: `完整性校验失败: ${integrity || 'unknown'}` } : {}),
      ...(integrity === 'ok' && schemaVersion !== SCHEMA_VERSION
        ? { error: `schema 版本不匹配（当前 ${schemaVersion}，期望 ${SCHEMA_VERSION}）` } : {}),
    }
  } catch (error) {
    return {
      ok: false,
      integrity: null,
      schemaVersion: null,
      durationMs: Date.now() - startedAt,
      checkedAt: Date.now(),
      error: error instanceof Error ? error.message : String(error),
    }
  } finally {
    try { database?.close() } catch { /* 忽略 */ }
  }
}

/**
 * @param {unknown} message
 * @returns {IntegrityResult}
 */
function normalizeIntegrityResult(message) {
  const raw = message && typeof message === 'object' ? /** @type {Record<string, any>} */ (message) : {}
  const integrity = typeof raw.integrity === 'string' ? raw.integrity : null
  const schemaVersion = raw.schemaVersion === null || raw.schemaVersion === undefined
    ? null
    : (Number.isFinite(Number(raw.schemaVersion)) ? Number(raw.schemaVersion) : null)
  const durationMs = Number.isFinite(Number(raw.durationMs)) ? Number(raw.durationMs) : 0
  const schemaMatches = schemaVersion === SCHEMA_VERSION
  const error = typeof raw.error === 'string' && raw.error
    ? raw.error
    : (integrity !== 'ok'
      ? `完整性校验失败: ${integrity || 'unknown'}`
      : (!schemaMatches ? `schema 版本不匹配（当前 ${schemaVersion}，期望 ${SCHEMA_VERSION}）` : undefined))
  return {
    ok: Boolean(raw.ok) && integrity === 'ok' && schemaMatches,
    integrity,
    schemaVersion,
    durationMs,
    checkedAt: Date.now(),
    ...(error ? { error } : {}),
  }
}

/**
 * 在独立工作线程执行全库 integrity_check，绝不占用主进程事件循环。
 * @param {string} root
 * @returns {Promise<IntegrityResult>}
 */
function runIntegrityCheckWorker(root) {
  return new Promise((resolve) => {
    let settled = false
    /** @param {IntegrityResult} result */
    const finish = (result) => {
      if (settled) return
      settled = true
      resolve(result)
    }
    /** @type {Worker} */
    let worker
    try {
      worker = new Worker(new URL('./integrity-worker.js', import.meta.url), {
        // 不继承父进程的 --input-type 等 argv，避免脚本/测试环境以 stdin 运行时工作线程启动失败。
        execArgv: [],
        workerData: { file: dbFilePath(root), expectedSchemaVersion: SCHEMA_VERSION },
      })
    } catch (error) {
      finish(normalizeIntegrityResult({ error: error instanceof Error ? error.message : String(error) }))
      return
    }
    const state = integrityChecks.get(root)
    if (state) state.worker = worker
    worker.once('message', (message) => finish(normalizeIntegrityResult(message)))
    worker.once('error', (error) => finish(normalizeIntegrityResult({ error: error?.message || String(error) })))
    worker.once('exit', (code) => {
      if (!settled) finish(normalizeIntegrityResult({ error: `完整性校验工作线程异常退出（code ${code}）` }))
    })
  })
}

/**
 * 工作区打开后延迟在后台工作线程做一次完整性校验；同目录并发请求复用同一 Promise。
 * 仅缓存 ok 结果 10 分钟，失败结果下次进入工作区会重新检查。
 * @param {string} workDir
 * @param {{ delayMs?: number, force?: boolean }} [options]
 * @returns {Promise<IntegrityResult>}
 */
export function scheduleDatabaseIntegrityCheck(workDir, options = {}) {
  const root = requireWorkDir(workDir)
  const existing = integrityChecks.get(root)
  if (existing && existing.promise && (existing.status === 'scheduled' || existing.status === 'running')) {
    return existing.promise
  }
  if (existing && existing.result && existing.status === 'ok'
    && Date.now() - existing.checkedAt < INTEGRITY_RECHECK_TTL_MS && !options.force) {
    return Promise.resolve(existing.result)
  }
  const requestedDelay = Number(options.delayMs)
  const delayMs = Number.isFinite(requestedDelay) ? Math.max(0, requestedDelay) : INTEGRITY_CHECK_DELAY_MS
  /** @type {IntegrityState} */
  const state = {
    status: 'scheduled',
    checkedAt: 0,
    result: null,
    promise: null,
    timer: null,
    worker: null,
  }
  const promise = new Promise((resolve) => {
    state.timer = setTimeout(() => {
      state.status = 'running'
      state.timer = null
      runIntegrityCheckWorker(root).then((result) => {
        state.status = result.ok ? 'ok' : 'failed'
        state.result = result
        state.checkedAt = Date.now()
        state.worker = null
        resolve(result)
      })
    }, delayMs)
  })
  state.promise = promise
  integrityChecks.set(root, state)
  return promise
}

/**
 * 最近一次后台完整性校验状态（供设置页/诊断读取，不触发任何扫描）。
 * @param {string} workDir
 */
export function getDatabaseIntegrityState(workDir) {
  const root = requireWorkDir(workDir)
  const state = integrityChecks.get(root)
  if (!state) return { status: 'idle', checkedAt: 0, result: null }
  return {
    status: state.status,
    checkedAt: state.checkedAt,
    result: state.result ? { ...state.result } : null,
  }
}

export function getActiveDatabase(workDir) {
  return active.get(requireWorkDir(workDir)) || null
}

export function closeAllDatabases() {
  for (const info of Array.from(active.values())) info.close()
}

/** 备份库（VACUUM INTO），返回备份文件路径；绝不覆盖既有备份。 */
export function backupDatabase(workDir, options = {}) {
  const root = requireWorkDir(workDir)
  const conn = getActiveDatabase(root) || openDatabase(root)
  conn.checkpoint()
  const dir = options.dir ? nodePath.resolve(options.dir) : nodePath.join(root, 'backups')
  nodeFs.mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  let target = nodePath.join(dir, `${stamp}-${DB_FILE_NAME}`)
  let seq = 0
  while (nodeFs.existsSync(target)) {
    seq += 1
    target = nodePath.join(dir, `${stamp}-${seq}-${DB_FILE_NAME}`)
  }
  conn.db.exec(`VACUUM INTO '${String(target).replace(/'/g, "''")}'`)
  return target
}
