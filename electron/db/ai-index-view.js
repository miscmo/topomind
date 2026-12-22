/**
 * AI 倒排索引的 SQLite 只读视图（v3 纯 ID 模型，虚拟 fs 注入）。
 *
 * `ai-index-service.js` 是纯函数服务，通过 `fs` / `path` 注入 IO。SQLite 唯一真源
 * 之后 `kbs/**\/_graph.json` 与 `_docs/tree.json` 都不再落盘，这里把服务对这些
 * 路径的读操作翻译成 SQL 派生视图：路径串只作外部寻址键，库内一律按 id 查询，
 * 反向由当前层级实时合成逻辑 cardPath，节点 / KB 改名能在下一次查询立刻反映。
 *
 * 性能约定：
 *  - 描述符惰性求值：清单/签名/探测不构造整棵树、不读正文列（content_json）；
 *  - 增量快路 listRoomGraphs / listDocScopes / listDocsDirs / graphFingerprint
 *    让 AI 索引服务单条 SQL 取全量，不必逐目录 readdir（节点数 = 目录数时会放大到秒级）；
 *  - prepared statement 按连接缓存：单次扫描 800+ 次小查询，重复 prepare 是主要开销。
 *
 * 红线：只提供只读派生视图；索引文件本身（.topomind/ai-index/documents.json）
 * 是派生缓存，写入透传真实 fs，绝不产生第二份业务真源。
 */
import nativeFs from 'node:fs'
import nodePath from 'node:path'
import { getActiveDatabase, openDatabase } from './connection.js'
import { readGraphMeta, rowToDocItem, DOC_EXTENSIONS } from './util.js'
import {
  pathSegments, findKbByRef, kbPathSegment, findRootRoomRow,
  logicalRoomPath, docScopeOf, docWhere, docScopeStringOf,
} from './room-ids.js'

// 与 document-id-service DOCUMENT_EXTENSIONS 对齐：旧列表缺 .tsketch.json / .thtmlcard.json /
// .tflow.json，会把它们兜底匹配成 .json 导致虚拟 fs 查不到画板 / HTML 卡片文档。
const DOC_SUFFIXES = [
  '.tdoc.json', '.tmind.json', '.exdraw.json', '.cardspec.json', '.timg.json',
  '.tsketch.json', '.thtmlcard.json', '.tflow.json', '.thtml.json', '.json',
]
/** 与 ai-index-service constants.INDEXABLE_TYPES 对齐；扩展名统一走 util.DOC_EXTENSIONS。 */
const INDEXABLE_TYPES = new Set(['smart', 'mindmap', 'sketch', 'htmlcard', 'cardspec', 'excalidraw'])
/** 清单 / 文件名 / 签名只需要元数据列；content_json 只在真正读正文时单独查。 */
const DOC_META_COLUMNS = 'id, type, title, parent_id, sort_order, icon, color, font_size, font_weight, font_style, version, created_at, updated_at, original_parent_id, original_document_id'

function databaseOf(workDir) {
  const root = String(workDir || '').trim()
  if (!root) return null
  try {
    return (getActiveDatabase(root) || openDatabase(root)).db
  } catch {
    return null
  }
}

/** 预编译语句缓存：按连接（WeakMap）缓存，连接关闭后自动回收。 */
const stmtCache = new WeakMap()
function stmtOf(database, sql) {
  let map = stmtCache.get(database)
  if (!map) {
    map = new Map()
    stmtCache.set(database, map)
  }
  let stmt = map.get(sql)
  if (!stmt) {
    stmt = database.prepare(sql)
    map.set(sql, stmt)
  }
  return stmt
}

const dirent = (name, isDir) => ({
  name,
  isFile: () => !isDir,
  isDirectory: () => isDir,
  isSymbolicLink: () => false,
})
const isFileLike = (name) => name === '_graph.json' || name === 'tree.json'
  || DOC_SUFFIXES.some((ext) => name.endsWith(ext))

/** 逻辑路径 → 该路径对应的房间 id（KB 根房间 / 节点子房间），不存在返回 null。 */
function roomIdOfPath(database, scope) {
  const segments = pathSegments(scope)
  if (!segments.length) return null
  if (segments.length === 1) {
    const kb = findKbByRef(database, segments[0])
    return kb ? findRootRoomRow(database, kb.id)?.id ?? null : null
  }
  return stmtOf(database, 'SELECT id FROM rooms WHERE parent_node_id = ? LIMIT 1').get(segments[segments.length - 1])?.id ?? null
}

/** 当前逻辑 cardPath 列表（含 '__ROOT__'）：文档作用域投影，口径与统一树一致。 */
function listDocScopes(database) {
  if (!database) return null
  const result = new Set()
  for (const row of stmtOf(database, 'SELECT DISTINCT node_id, legacy_scope FROM documents WHERE deleted_at IS NULL').all()) {
    result.add(docScopeStringOf(database, row))
  }
  return [...result].sort()
}

/** 逻辑目录的虚拟子项：节点 / 子房间 / 文档目录 / 房间图。 */
function dirNames(database, parts) {
  const scope = parts.join('/')
  const names = new Set()
  if (!scope) {
    for (const row of stmtOf(database, 'SELECT id, name FROM kbs WHERE deleted_at IS NULL ORDER BY sort_order, name').all()) {
      names.add(kbPathSegment(row))
    }
    return Array.from(names)
  }
  const roomId = roomIdOfPath(database, scope)
  if (roomId) {
    for (const row of stmtOf(database, 'SELECT id FROM nodes WHERE room_id = ? AND deleted_at IS NULL').all(roomId)) {
      names.add(row.id)
    }
  }
  const prefix = `${scope}/`
  for (const scopeStr of listDocScopes(database) || []) {
    if (scopeStr.startsWith(prefix)) names.add(scopeStr.slice(prefix.length).split('/')[0])
  }
  if (scopeHasDocs(database, scope)) names.add('_docs')
  if (roomId) names.add('_graph.json')
  return Array.from(names)
}

/** 逻辑 cardPath → 文档行（元数据列）。 */
const docMetaRows = (database, scope) => {
  const { sql, params } = docWhere(docScopeOf(database, scope))
  return stmtOf(database, `SELECT ${DOC_META_COLUMNS} FROM documents WHERE ${sql} AND deleted_at IS NULL ORDER BY sort_order, created_at`)
    .all(...params)
}
const scopeHasDocs = (database, scope) => {
  const { sql, params } = docWhere(docScopeOf(database, scope))
  return Boolean(stmtOf(database, `SELECT 1 FROM documents WHERE ${sql} AND deleted_at IS NULL LIMIT 1`).get(...params))
}
const treeMtimeOf = (database, scope) => {
  const { sql, params } = docWhere(docScopeOf(database, scope))
  return Number(stmtOf(database, `SELECT MAX(updated_at) AS mtime FROM documents WHERE ${sql} AND deleted_at IS NULL`)
    .get(...params)?.mtime) || 0
}
const docIdFromName = (name) => {
  for (const ext of DOC_SUFFIXES) if (name.endsWith(ext)) return name.slice(0, -ext.length)
  return ''
}

/**
 * 解析虚拟路径；返回 null 表示「不是知识库派生视图」，交给真实 fs。
 * 描述符惰性求值：existsSync / statSync 不构造整份树清单或正文，只有真正读值时才查重列。
 * 形状：{ type: 'dir'|'json'|'text'|'missing', names?, load?, stat?, mtimeMs? }
 */
function viewOf(root, database, target) {
  const abs = nodePath.resolve(String(target ?? ''))
  const rel = nodePath.relative(root, abs)
  if (!rel || rel.startsWith('..') || nodePath.isAbsolute(rel)) return null
  const parts = rel.split(nodePath.sep).filter(Boolean)
  if (parts[0] !== 'kbs' && parts[0] !== '_docs') return null

  const insideKbs = parts[0] === 'kbs'
  const rest = insideKbs ? parts.slice(1) : []
  if (insideKbs && rest.at(-1) === '_graph.json') {
    const room = rest.slice(0, -1).join('/')
    if (!roomIdOfPath(database, room)) return { type: 'missing' }
    return { type: 'json', mtimeMs: Date.now(), load: () => readGraphMeta(database, room) }
  }
  const docsAt = insideKbs ? rest.indexOf('_docs') : 0
  if (docsAt >= 0) {
    const scope = insideKbs ? rest.slice(0, docsAt).join('/') || '__ROOT__' : '__ROOT__'
    const tail = insideKbs ? rest.slice(docsAt + 1) : parts.slice(1)
    if (!tail.length) {
      return {
        type: 'dir',
        names: () => ['tree.json', ...docMetaRows(database, scope).map((row) => rowToDocItem(row).path)],
      }
    }
    if (tail.length === 1 && tail[0] === 'tree.json') {
      if (!scopeHasDocs(database, scope)) return { type: 'missing' }
      return {
        type: 'json',
        // 树清单 stat 与旧实现同口径：size 记 0（签名只随 mtime 变化），避免已有索引签名漂移。
        stat: () => ({ size: 0, mtimeMs: treeMtimeOf(database, scope) }),
        load: () => {
          const entries = docMetaRows(database, scope)
          return {
            version: 2,
            documents: Object.fromEntries(entries.map((row) => [row.id, rowToDocItem(row)])),
          }
        },
      }
    }
    if (tail.length === 1) {
      const id = docIdFromName(tail[0])
      const row = id
        ? stmtOf(database, 'SELECT updated_at, LENGTH(content_json) AS len FROM documents WHERE id = ? AND deleted_at IS NULL').get(id)
        : null
      if (!row || row.len == null) return { type: 'missing' }
      return {
        type: 'text',
        stat: () => ({ size: Number(row.len) || 0, mtimeMs: Number(row.updated_at) || 0 }),
        load: () => String(
          stmtOf(database, 'SELECT content_json FROM documents WHERE id = ? AND deleted_at IS NULL').get(id)?.content_json ?? '',
        ),
      }
    }
    return { type: 'missing' }
  }
  if (!insideKbs) return null
  return { type: 'dir', names: () => dirNames(database, rest) }
}

/** FNV-1a 32 位：给图内容指纹做流式哈希。 */
function mixHash(hash, text) {
  let h = hash
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h
}

/**
 * 作用域解析器结构哈希（P0-5）：只覆盖 kbs / rooms / nodes 结构与时间戳，不读边表。
 * 用途一：作为 createScopeResolver 的缓存键（结构未变时省去 6400+ 节点重复建表）；
 * 用途二：作为 graphRevision 的基础部分。nodes 所有写入路径都会推进 updated_at。
 */
function structureRevisionOf(database) {
  if (!database) return 0x811c9dc5
  let h = 0x811c9dc5
  const feed = (value) => {
    h = mixHash(h, String(value ?? ''))
    h = mixHash(h, '\u0001')
  }
  for (const row of stmtOf(database, 'SELECT id, name, legacy_id, sort_order, created_at, deleted_at FROM kbs ORDER BY id').all()) {
    feed(row.id); feed(row.name); feed(row.legacy_id); feed(row.sort_order); feed(row.created_at); feed(row.deleted_at)
  }
  feed('|r')
  for (const row of stmtOf(database, 'SELECT id, kb_id, parent_node_id, updated_at FROM rooms ORDER BY id').all()) {
    feed(row.id); feed(row.kb_id); feed(row.parent_node_id); feed(row.updated_at)
  }
  feed('|n')
  // SUM(updated_at) 在数千节点时可能超过 JS 安全整数，转 TEXT 精确哈希（Node SQLite 对超大整数会抛错）。
  const nodes = stmtOf(database, `SELECT COUNT(*) AS c, CAST(COALESCE(SUM(updated_at), 0) AS TEXT) AS s,
    COALESCE(MAX(updated_at), 0) AS m,
    COALESCE(SUM(CASE WHEN deleted_at IS NULL THEN 0 ELSE 1 END), 0) AS d FROM nodes`).get()
  feed(nodes?.c); feed(nodes?.s); feed(nodes?.m); feed(nodes?.d)
  return h
}

/**
 * 数据版本戳 → 结构哈希共享缓存（P0-5）：同一次 ensureIndex 里 graphRevision 与
 * cachedResolver 都要用 structureRevisionOf（nodes 聚合），按数据版本戳缓存后
 * 只在版本真正变化时计算一次；PRAGMA 不可用（revision 为 null）时保守重算。
 */
const structureCache = new WeakMap()
function structureRevisionFor(database) {
  const revision = revisionOf(database)
  const cached = structureCache.get(database)
  if (cached && revision !== null && cached.revision === revision) return cached.structure
  const structure = structureRevisionOf(database)
  structureCache.set(database, { revision, structure })
  return structure
}

function graphRevisionOf(database) {
  if (!database) return null
  let h = structureRevisionFor(database)
  const feed = (value) => {
    h = mixHash(h, String(value ?? ''))
    h = mixHash(h, '\u0001')
  }
  feed('|e')
  for (const row of stmtOf(database, 'SELECT room_id, source_id, target_id FROM edges ORDER BY room_id, rowid').all()) {
    feed(row.room_id); feed(row.source_id); feed(row.target_id)
  }
  return h.toString(16)
}

/** 结构未变时复用作用域解析器（kbs/rooms/nodes 全表读取 + Map 构建约 10ms）。 */
const resolverCache = new WeakMap()
function cachedResolver(database, structure = null) {
  const revision = structure ?? structureRevisionFor(database)
  const cached = resolverCache.get(database)
  if (cached && cached.revision === revision) return cached.resolver
  const resolver = createScopeResolver(database)
  resolverCache.set(database, { revision, resolver })
  return resolver
}

/**
 * 作用域路径布局缓存：`kbs/<cardPath>/_docs` 的绝对路径 / 相对路径 / 展示路径
 * 只随结构（KB 改名、节点移动）与工作目录变化，按结构哈希 + 工作目录隔离复用，
 * 省去每次扫描对数百个作用域重复做 path.join / resolve / relative。
 */
const layoutCache = new WeakMap()
function layoutMapOf(database, structure, root) {
  const key = `${structure}:${root}`
  const cached = layoutCache.get(database)
  if (cached && cached.key === key) return cached.map
  const map = new Map()
  layoutCache.set(database, { key, map })
  return map
}

/**
 * P0-5：把「文档节点 → 当前逻辑 cardPath」的逐行 SQL 查询批量化为内存解析。
 * 一次读 kbs / rooms / nodes 三张轻表，房间路径按 roomId 记忆化；口径与
 * room-ids.js 的 logicalCardPath / logicalRoomPath / findKbByRef 完全一致（含 128 层环保护）。
 */
function createScopeResolver(database) {
  const kbRows = stmtOf(database, 'SELECT id, name, legacy_id, deleted_at, sort_order, created_at FROM kbs').all()
  const kbNameById = new Map()
  for (const row of kbRows) kbNameById.set(row.id, kbPathSegment(row))
  const rooms = new Map()
  for (const row of stmtOf(database, 'SELECT id, kb_id, parent_node_id FROM rooms').all()) {
    rooms.set(row.id, row)
  }
  const nodes = new Map()
  for (const row of stmtOf(database, 'SELECT id, room_id, kb_id FROM nodes').all()) {
    nodes.set(row.id, row)
  }
  const roomPaths = new Map()
  const roomPathOf = (roomId) => {
    if (!roomId) return ''
    if (roomPaths.has(roomId)) return roomPaths.get(roomId)
    const start = rooms.get(roomId)
    if (!start) {
      roomPaths.set(roomId, '')
      return ''
    }
    const segments = []
    let room = start
    let kbId = room.kb_id || null
    let guard = 0
    while (room && room.parent_node_id && guard < 128) {
      guard += 1
      const node = nodes.get(room.parent_node_id)
      if (!node) break
      segments.unshift(node.id)
      if (!kbId) kbId = node.kb_id || null
      room = node.room_id ? rooms.get(node.room_id) : null
    }
    if (!kbId && room?.kb_id) kbId = room.kb_id
    const head = kbId ? (kbNameById.get(kbId) ?? '') : ''
    const value = [head, ...segments].filter(Boolean).join('/')
    roomPaths.set(roomId, value)
    return value
  }
  const cardPathCache = new Map()
  const nodeCardPath = (nodeId) => {
    if (!nodeId) return ''
    if (cardPathCache.has(nodeId)) return cardPathCache.get(nodeId)
    const node = nodes.get(nodeId)
    const value = node ? (() => {
      const roomPath = roomPathOf(node.room_id)
      return roomPath ? `${roomPath}/${node.id}` : String(node.id)
    })() : ''
    cardPathCache.set(nodeId, value)
    return value
  }
  // 复刻 room-ids.findKbByRef 的排序：未删优先 → id 命中优先 → legacy_id 命中优先 → sort_order → created_at。
  const compareRank = (left, right) => {
    for (let i = 0; i < left.length; i += 1) {
      if (left[i] < right[i]) return -1
      if (left[i] > right[i]) return 1
    }
    return 0
  }
  const findKbByRefJs = (ref) => {
    const key = String(ref ?? '').trim()
    if (!key) return null
    let best = null
    let bestRank = null
    for (const row of kbRows) {
      const matchId = row.id === key
      const matchLegacy = row.legacy_id === key
      const matchName = row.name === key
      if (!matchId && !matchLegacy && !matchName) continue
      const rank = [
        row.deleted_at != null ? 1 : 0,
        matchId ? 0 : 1,
        matchLegacy ? 0 : 1,
        row.sort_order == null ? Number.NEGATIVE_INFINITY : Number(row.sort_order),
        row.created_at == null ? Number.NEGATIVE_INFINITY : Number(row.created_at),
      ]
      if (!bestRank || compareRank(rank, bestRank) < 0) {
        best = row
        bestRank = rank
      }
    }
    return best
  }
  return { nodes, kbNameById, findKbByRef: findKbByRefJs, nodeCardPath }
}

/** 逻辑路径规范化分段（等价 room-ids.pathSegments，遇到非法段时降级为空，不抛错）。 */
function refSegments(value) {
  const raw = String(value ?? '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!raw || raw === '__ROOT__') return []
  return raw.split('/').filter((part) => part && part !== '.' && part !== '..')
}

function scopeStringOfLegacy(legacy, resolver) {
  if (!legacy || legacy === '__ROOT__') return '__ROOT__'
  const segments = refSegments(legacy)
  if (segments.length > 1) {
    const node = resolver.nodes.get(segments[segments.length - 1])
    if (node) {
      const cardPath = resolver.nodeCardPath(node.id)
      if (cardPath) return cardPath
    }
  }
  const kb = segments.length ? resolver.findKbByRef(segments[0]) : null
  if (!kb) return legacy
  const head = resolver.kbNameById.get(kb.id) ?? ''
  return segments.length > 1 ? `${head}/${segments.slice(1).join('/')}` : head
}

/** 作用域字符串 → 与 docWhere(docScopeOf(scope)) 一致的桶键。 */
function scopeBucketOf(scope, resolver) {
  const segments = refSegments(scope)
  if (!segments.length) return { kind: 'root' }
  if (segments.length === 1) {
    const kb = resolver.findKbByRef(segments[0])
    if (kb) return { kind: 'kbroot', key: String(kb.legacy_id ?? kb.name) }
    return { kind: 'legacy', key: segments[0] }
  }
  const node = resolver.nodes.get(segments[segments.length - 1])
  if (node) return { kind: 'node', id: node.id }
  return { kind: 'legacy', key: segments.join('/') }
}

function bucketKeyOf(bucket) {
  if (bucket.kind === 'root') return 'root'
  if (bucket.kind === 'node') return `node:${bucket.id}`
  if (bucket.kind === 'kbroot') return `kb:${bucket.key}`
  return `legacy:${bucket.key}`
}

function hasControlChar(value) {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) <= 0x1f) return true
  }
  return false
}

/**
 * P0-5 快速枚举（SQLite 真源）：一次轻量主查询（~10ms）产出与虚拟 fs 目录扫描
 * 同序、同签名的可索引文档列表，替代逐作用域多条 SQL + 逐文档 stat。
 *
 * 口径与 scanSourceFiles + 虚拟视图保持一致：
 *  - 列 `id, type, title, node_id, updated_at, version, sort_order, created_at`；
 *    legacy_scope 只对 node_id IS NULL 的行单独走 idx_docs_orphan 查询（避免全表读大列）；
 *  - 作用域顺序：docScopeStringOf 结果去 '__ROOT__' 后默认字典序，根文档最后追加；
 *  - 排序：作用域内 sort_order, created_at；treeMtime = 作用域内 live 文档 MAX(updated_at)；
 *  - 签名由调用方（graphScan.scanSourceFilesFast）按
 *    `<updated_at>:<LENGTH(content_json)>:0:0:<title>` 合成（树 mtime 不参与快速
 *    签名，避免同作用域任意文档改动触发整间房重建）；
 *    withLengths=false 时省略 len，由服务端仅对脏行按主键补查。
 */
function readIndexDocs(database, workDir, options = {}) {
  const root = String(workDir || '').trim()
  if (!database || !root) return null
  const withLengths = options.withLengths === true
  const limit = Number(options.limit) > 0 ? Number(options.limit) : 0
  const structure = structureRevisionFor(database)
  const resolver = cachedResolver(database, structure)
  const layout = layoutMapOf(database, structure, root)
  const scopes = new Set()
  // 作用域 → 桶键：枚举时直接记录，构建阶段不必再对每个作用域重跑 scopeBucketOf。
  const scopeBuckets = new Map()
  const buckets = new Map()
  const bucketOf = (key) => {
    let list = buckets.get(key)
    if (!list) {
      list = []
      buckets.set(key, list)
    }
    return list
  }
  const assignNullRow = (row, legacy, scopeString) => {
    const bucket = scopeBucketOf(scopeString, resolver)
    let include = false
    if (bucket.kind === 'root') include = legacy == null || legacy === '__ROOT__'
    else if (bucket.kind === 'kbroot') include = legacy === bucket.key
    else if (bucket.kind === 'legacy') include = legacy === bucket.key
    if (include) {
      const bucketKey = bucketKeyOf(bucket)
      bucketOf(bucketKey).push(row)
      if (!scopeBuckets.has(scopeString)) scopeBuckets.set(scopeString, bucketKey)
    }
  }
  const nodeRows = stmtOf(database,
    'SELECT id, type, title, node_id, updated_at, version, sort_order, created_at FROM documents WHERE deleted_at IS NULL AND node_id IS NOT NULL ORDER BY sort_order, created_at').all()
  for (const row of nodeRows) {
    const node = resolver.nodes.get(row.node_id)
    const cardPath = node ? resolver.nodeCardPath(node.id) : ''
    if (node && cardPath) {
      scopes.add(cardPath)
      const bucketKey = `node:${node.id}`
      bucketOf(bucketKey).push(row)
      if (!scopeBuckets.has(cardPath)) scopeBuckets.set(cardPath, bucketKey)
      continue
    }
    // 孤儿文档（节点已不存在）：仅其 legacy_scope 回推出的作用域会进入旧目录列表，
    // 但 docWhere 均为 node_id IS NULL / node_id = node.id，故不会落入任何桶。
    const legacyRow = stmtOf(database, 'SELECT legacy_scope FROM documents WHERE id = ?').get(row.id)
    scopes.add(scopeStringOfLegacy(legacyRow?.legacy_scope ?? null, resolver))
  }
  const nullRows = stmtOf(database,
    'SELECT id, type, title, legacy_scope, updated_at, version, sort_order, created_at FROM documents WHERE deleted_at IS NULL AND node_id IS NULL ORDER BY sort_order, created_at').all()
  for (const row of nullRows) {
    const legacy = row.legacy_scope
    const scopeString = scopeStringOfLegacy(legacy, resolver)
    scopes.add(scopeString)
    assignNullRow(row, legacy, scopeString)
  }
  // 全量 live 文档元数据摘要（含非索引类型）：版本戳变化但摘要与图指纹都没变时，
  // 唯一可能是绕过 updated_at 的正文直改，服务端据此走一次带 LENGTH 的精确复核。
  let digest = 0x811c9dc5
  let liveCount = 0
  const feedRow = (row, extra) => {
    liveCount += 1
    const text = `${row.id}\u0001${row.type}\u0001${row.title ?? ''}\u0001${row.updated_at ?? ''}\u0001${extra ?? ''}`
    for (let i = 0; i < text.length; i += 1) {
      digest = Math.imul(digest ^ text.charCodeAt(i), 0x01000193) >>> 0
    }
    digest = Math.imul(digest ^ 2, 0x01000193) >>> 0
  }
  for (const row of nodeRows) feedRow(row, row.node_id)
  for (const row of nullRows) feedRow(row, row.legacy_scope)
  const metaDigest = `${liveCount}:${digest.toString(16)}`
  const ordered = [...scopes].filter((scope) => scope && scope !== '__ROOT__').sort()
  const rootBucket = buckets.get('root')
  if (rootBucket && rootBucket.length) ordered.push('__ROOT__')
  const lengths = withLengths
    ? new Map(stmtOf(database, 'SELECT id, LENGTH(content_json) AS len FROM documents WHERE deleted_at IS NULL').all()
      .map((row) => [row.id, row.len]))
    : null
  const docs = []
  for (const scope of ordered) {
    let bucketKey = scopeBuckets.get(scope)
    if (bucketKey === undefined) {
      bucketKey = bucketKeyOf(scopeBucketOf(scope, resolver))
      scopeBuckets.set(scope, bucketKey)
    }
    const rows = buckets.get(bucketKey)
    if (!rows || !rows.length) continue
    let entry = layout.get(scope)
    if (entry === undefined) {
      const cardPath = scope === '__ROOT__' ? '__ROOT__' : scope
      const docsDir = scope === '__ROOT__'
        ? nodePath.join(root, '_docs')
        : nodePath.join(root, 'kbs', ...scope.split('/'), '_docs')
      const dirAbs = nodePath.resolve(docsDir)
      const baseRel = String(nodePath.relative(root, docsDir)).split(nodePath.sep).join('/').replace(/\\/g, '/')
      entry = { cardPath, dirAbs, baseRel }
      layout.set(scope, entry)
    }
    let treeMtime = 0
    for (const row of rows) {
      const stamp = Number(row.updated_at) || 0
      if (stamp > treeMtime) treeMtime = stamp
    }
    const { cardPath, dirAbs, baseRel } = entry
    for (const row of rows) {
      if (!INDEXABLE_TYPES.has(row.type)) continue
      const suffix = DOC_EXTENSIONS[row.type] || 'json'
      const id = String(row.id ?? '')
      if (!id || id.includes('/') || id.includes('\\') || id.includes('..')) continue
      const fileName = `${id}.${suffix}`
      if (!fileName.endsWith(`.${suffix}`) || hasControlChar(fileName)) continue
      let len
      if (withLengths) {
        len = lengths?.get(row.id)
        if (typeof len !== 'number') continue
      }
      const title = String(row.title || row.id).trim().slice(0, 200) || row.id
      docs.push({
        sourceKey: `${baseRel}/${fileName}`,
        filePath: `${dirAbs}${nodePath.sep}${fileName}`,
        docId: row.id,
        cardPath,
        title,
        type: row.type,
        updatedAt: Number(row.updated_at) || 0,
        version: Number(row.version) || 0,
        treeMtime,
        ...(withLengths ? { len } : {}),
      })
      if (limit && docs.length >= limit) return { docs, digest: metaDigest }
    }
  }
  return { docs, digest: metaDigest }
}

/** 数据版本戳（PRAGMA data_version + 本连接 total_changes）：0.01ms 级变更探测。 */
const revisionCache = new WeakMap()
function revisionOf(database) {
  let holder = revisionCache.get(database)
  if (holder === undefined) {
    try {
      holder = {
        dataVersion: database.prepare('PRAGMA data_version'),
        totalChanges: database.prepare('SELECT total_changes() AS n'),
      }
    } catch {
      holder = null
    }
    revisionCache.set(database, holder)
  }
  if (!holder) return null
  try {
    const version = holder.dataVersion.get()?.data_version ?? 0
    const changes = holder.totalChanges.get()?.n ?? 0
    return `${version}:${changes}`
  } catch {
    return null
  }
}

/** 注入 ai-index-service 的虚拟 fs：业务路径读 SQL，派生缓存路径透传真实 fs。 */
export function createAiIndexVirtualFs(getWorkDir) {
  const rootOf = () => String(getWorkDir() || '').trim()
  const databaseOrNull = () => {
    const root = rootOf()
    return root ? databaseOf(root) : null
  }
  const resolve = (target) => {
    const root = rootOf()
    const database = root ? databaseOf(root) : null
    return database ? viewOf(root, database, target) : null
  }
  return {
    ...nativeFs,
    existsSync(target) {
      const view = resolve(target)
      return view ? view.type !== 'missing' : nativeFs.existsSync(target)
    },
    readdirSync(target, options) {
      const view = resolve(target)
      if (view?.type === 'dir') {
        const names = typeof view.names === 'function' ? view.names() : (view.names || [])
        return options?.withFileTypes ? names.map((name) => dirent(name, !isFileLike(name))) : names
      }
      if (view?.type === 'missing') return []
      return nativeFs.readdirSync(target, options)
    },
    readFileSync(target, options) {
      const view = resolve(target)
      if (view?.type === 'missing') {
        throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' })
      }
      if ((view?.type === 'json' || view?.type === 'text') && typeof view.load === 'function') {
        const load = view.load
        const value = view.type === 'json' ? JSON.stringify(load()) : String(load())
        const encoding = typeof options === 'string' ? options : options?.encoding
        return encoding ? value : Buffer.from(value)
      }
      return nativeFs.readFileSync(target, options)
    },
    statSync(target, options) {
      const view = resolve(target)
      if (view && view.type !== 'missing') {
        const isDir = view.type === 'dir'
        const stat = view.type === 'dir'
          ? { size: 0, mtimeMs: 0 }
          : (typeof view.stat === 'function' ? view.stat() : { size: view.size ?? 0, mtimeMs: view.mtimeMs ?? 0 })
        return { isDirectory: () => isDir, isFile: () => !isDir, size: stat.size ?? 0, mtimeMs: stat.mtimeMs ?? 0 }
      }
      return nativeFs.statSync(target, options)
    },
    /**
     * 增量快路（供 ai-index-service 扫描用）：按 SQL 直接枚举房间图 / 文档目录 / 文档作用域，
     * 替代逐目录虚拟 readdir 遍历（节点目录量 = 节点数，逐目录多条 SQL 曾把单次查询放大到秒级）。
     */
    listRoomGraphs() {
      const database = databaseOrNull()
      if (!database) return null
      return stmtOf(database, 'SELECT id FROM rooms ORDER BY id').all()
        .map((row) => ({ roomPath: logicalRoomPath(database, row.id), meta: readGraphMeta(database, row.id) }))
    },
    listDocScopes() {
      return listDocScopes(databaseOrNull())
    },
    listDocsDirs(kbsDir) {
      const scopes = listDocScopes(databaseOrNull())
      if (!Array.isArray(scopes)) return null
      return scopes
        .filter((scope) => scope && scope !== '__ROOT__')
        .map((scope) => nodePath.join(String(kbsDir), ...scope.split('/'), '_docs'))
    },
    /**
     * 图内容指纹：覆盖影响图元信息（卡片路径 / 节点名 / 一跳邻居名）的数据
     * （kbs / rooms / nodes / edges），与视口缩放平移、文档正文写入无关。
     * 指纹变化才重新采集图信息（collectGraphInfo 在万级节点约 200ms）。
     */
    graphFingerprint() {
      const database = databaseOrNull()
      if (!database) return null
      let h1 = 0x811c9dc5
      let h2 = 0x9e3779b9
      const feed = (value) => {
        const text = String(value ?? '')
        h1 = mixHash(h1, text)
        h1 = mixHash(h1, '\u0001')
        h2 = mixHash(h2, text)
        h2 = mixHash(h2, '\u0002')
      }
      for (const row of stmtOf(database, 'SELECT id, name FROM kbs ORDER BY id').all()) {
        feed(row.id); feed(row.name)
      }
      for (const row of stmtOf(database, 'SELECT id, kb_id, parent_node_id FROM rooms ORDER BY id').all()) {
        feed(row.id); feed(row.kb_id); feed(row.parent_node_id)
      }
      for (const row of stmtOf(database, 'SELECT id, room_id, kb_id, name, deleted_at FROM nodes ORDER BY id').all()) {
        feed(row.id); feed(row.room_id); feed(row.kb_id); feed(row.name)
        feed(row.deleted_at == null ? '0' : '1')
      }
      for (const row of stmtOf(database, 'SELECT room_id, source_id, target_id FROM edges ORDER BY room_id, rowid').all()) {
        feed(row.room_id); feed(row.source_id); feed(row.target_id)
      }
      return `${h1.toString(16)}:${h2.toString(16)}`
    },
    /**
     * P0-5 便宜图修订戳：覆盖影响图元信息的表结构变化，不走全量节点名/边名流式哈希。
     *  - kbs / rooms 行数很少，整行关键列直接参与哈希（含 KB 改名 / 删除 / 房间层级）；
     *  - nodes 所有写入路径（NODE_UPSERT 与各直接 UPDATE）都会推进 updated_at，用
     *    COUNT + SUM/MAX(updated_at) + 软删计数做摘要，省去 6400+ 行节点名往返；
     *  - edges 行数小且无时间戳，直接整表哈希 source/target/room。
     * 结果变化才触发完整 graphFingerprint / collectGraphInfo 重算。
     */
    graphRevision() {
      const database = databaseOrNull()
      if (!database) return null
      return graphRevisionOf(database)
    },
    /**
     * P0-5 增量快路：数据版本戳（任何同连接写入 / 其他连接提交都会变化），
     * 供索引服务在无变更时直接复用常驻索引，跳过扫描与图指纹。
     */
    dataRevision() {
      const database = databaseOrNull()
      if (!database) return null
      return revisionOf(database)
    },
    /** P0-5 快速枚举：返回与 scanSourceFiles 同序的可索引文档原始元数据 + 全部 live 文档元数据摘要。 */
    listIndexDocs(workDir, options) {
      const database = databaseOrNull()
      if (!database) return null
      return readIndexDocs(database, workDir ?? rootOf(), options)
    },
    /** 单个文档的 LENGTH(content_json)（按主键查询，仅脏行补查用；无行 / NULL 返回 null）。 */
    contentLength(docId) {
      const database = databaseOrNull()
      if (!database) return null
      const row = stmtOf(database, 'SELECT LENGTH(content_json) AS len FROM documents WHERE id = ? AND deleted_at IS NULL')
        .get(String(docId ?? ''))
      return row && typeof row.len === 'number' ? row.len : null
    },
  }
}
