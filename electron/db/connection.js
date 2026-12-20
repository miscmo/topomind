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
import { createSchema, MIN_SCHEMA_VERSION, SCHEMA_VERSION } from './schema.js'

export const DB_FILE_NAME = 'topomind.db'
export const dbFilePath = (workDir) => nodePath.join(workDir, DB_FILE_NAME)

const active = new Map()

/**
 * full integrity_check 是整库同步扫描（81MB 库实测约 300ms），而
 * requireValidWorkDir 会被每一个 db:* IPC 调用。进程内按「库文件 stat + 短 TTL」
 * 缓存探测结果：同一份未被改动的库在 TTL 内只做一次全库校验，避免主进程事件循环
 * 被反复占满、把所有 IPC 与自定义协议响应一起饿死。
 * - stat 变化（size / mtime / ctime）立即失效，外部替换或 schema 变更不会被掩盖；
 * - WAL 写入不必然改主库文件 mtime，因此用 TTL 兜底，最多 60s 重校验一次；
 * - 只缓存有效结果，异常/损坏的库每次都重新探测，绝不把 valid:true 长期钉死。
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

/** 只读探测：库文件存在且 schema 版本可用。 */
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
    const check = database.prepare('PRAGMA integrity_check').get()
    // 旧版本（>= MIN_SCHEMA_VERSION）仍视为有效库：真正打开时由 createSchema 备份 + 迁移。
    const migratable = version >= MIN_SCHEMA_VERSION && version <= SCHEMA_VERSION
    const result = {
      exists: true,
      version,
      valid: check?.integrity_check === 'ok' && migratable,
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
