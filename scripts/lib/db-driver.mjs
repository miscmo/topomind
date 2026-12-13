/**
 * 能力驱动抽象 · Rust 宿主化黄金对拍。
 *
 * js   —— 直接调用 SQLite 仓储（与 verify-db-core.mjs 同源组装），行为基线。
 * rust —— spawn `tm-cli <channel> '<json args>'`，输出单行 JSON。
 *
 * 两条路径对同一份 fixture 执行相同操作序列，比对结果 JSON 与全表终态快照。
 */
import { spawnSync } from 'node:child_process'

/** db:* 通道 → 仓储方法名；与 electron/db-service.js 的别名口径一致。 */
const ALIASES = {
  'db:readGraphMeta': 'getGraphMeta',
  'db:writeGraphMeta': 'setGraphMeta',
}

export function methodName(channel) {
  if (ALIASES[channel]) return ALIASES[channel]
  const tail = channel.split(':')[1] || channel
  return tail.charAt(0).toLowerCase() + tail.slice(1)
}

/** 归一化 JSON：去掉时间戳噪声、排序对象键，保证 JS/Rust 可逐字段比较。 */
const VOLATILE_KEYS = new Set(['createdAt', 'updatedAt', 'importedAt', 'deletedAt', 'mtime', 'lastModified', 'size'])
export function normalizeValue(value) {
  if (Array.isArray(value)) return value.map(normalizeValue)
  if (value && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) {
      if (VOLATILE_KEYS.has(key)) continue
      const v = value[key]
      if (v === undefined || v === null) continue
      out[key] = normalizeValue(v)
    }
    return out
  }
  return value
}

/** 全表终态快照：与 rust/tm-db/src/lib.rs#snapshot 的排除口径逐条对齐。 */
const VOLATILE_COLUMNS = new Set(['created_at', 'updated_at', 'deleted_at', 'restored_at', 'mtime', 'size'])
// unified_tree_index 是可重建的派生搜索索引，不参与真源终态对拍。
const META_VOLATILE = new Set(['workspace_id', 'unified_tree_index_at', 'unified_tree_index', 'legacy_migrated_at'])
export function snapshotTables(database) {
  const tables = database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
    // FTS5 主表与影子表都是可由 content_json 重建的派生索引；rowid 顺序取决于
    // 随机 doc id 的写入次序，跨驱动不可复现。内容正确性由 searchUnifiedDocuments 对拍。
    .filter((row) => row.name !== 'doc_fts' && !row.name.startsWith('doc_fts_'))
  const out = {}
  for (const { name } of tables) {
    const rows = database.prepare(`SELECT * FROM \`${name}\``).all()
    out[name] = rows.flatMap((row) => {
      if (name === 'meta' && META_VOLATILE.has(row.key)) return []
      const clean = {}
      for (const key of Object.keys(row).sort()) {
        if (VOLATILE_COLUMNS.has(key)) continue
        const v = row[key]
        if (v === null || v === undefined) continue
        // node:sqlite 把 BLOB 返成 Uint8Array（不是 Buffer），rusqlite 侧统一投影为 blob:<len>。
        if (Buffer.isBuffer(v) || ArrayBuffer.isView(v)) { clean[key] = `blob:${v.byteLength}`; continue }
        if (typeof v === 'string' && (v.startsWith('{') || v.startsWith('['))) {
          try { clean[key] = normalizeValue(JSON.parse(v)); continue } catch { /* 普通字符串 */ }
        }
        clean[key] = v
      }
      return [clean]
    })
  }
  return out
}

function spawnRust(cliPath, cliCwd, channel, args) {
  const result = spawnSync(cliPath, [channel, JSON.stringify(args)], {
    cwd: cliCwd,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    timeout: 60000,
  })
  if (result.error) throw new Error(`tm-cli 启动失败: ${result.error.message}`)
  if (result.status !== 0) throw new Error(`tm-cli ${channel} 退出 ${result.status}: ${String(result.stderr || '').slice(0, 500)}`)
  const text = String(result.stdout || '').trim()
  const line = text.split('\n').filter(Boolean).at(-1) || ''
  let parsed
  try { parsed = JSON.parse(line) } catch { throw new Error(`tm-cli ${channel} 未输出单行 JSON: ${line.slice(0, 300)}`) }
  if (parsed && parsed.__tm_error) throw new Error(`tm-cli ${channel}: ${parsed.__tm_error}`)
  return parsed
}

/**
 * @param {'js'|'rust'} kind
 * @param {{service?: object, cliPath?: string, cliCwd?: string}} options
 */
export function createDriver(kind, options = {}) {
  if (kind === 'js') {
    const service = options.service
    if (!service) throw new Error('js driver 需要注入 service')
    return {
      kind,
      async call(channel, ...args) {
        const method = methodName(channel)
        if (typeof service[method] !== 'function') throw new Error(`js driver 未实现 ${channel} (${method})`)
        return service[method](...args)
      },
    }
  }
  if (kind === 'rust') {
    const cliPath = options.cliPath
    if (!cliPath) throw new Error('rust driver 需要 cliPath')
    return {
      kind,
      async call(channel, ...args) {
        return spawnRust(cliPath, options.cliCwd || process.cwd(), channel, args)
      },
    }
  }
  throw new Error(`未知 driver: ${kind}`)
}
