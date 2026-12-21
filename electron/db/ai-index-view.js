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
import { readGraphMeta, rowToDocItem } from './util.js'
import {
  pathSegments, findKbByRef, kbPathSegment, findRootRoomRow,
  logicalRoomPath, docScopeOf, docWhere, docScopeStringOf,
} from './room-ids.js'

const DOC_EXTENSIONS = ['.tdoc.json', '.tmind.json', '.exdraw.json', '.cardspec.json', '.timg.json', '.thtml.json', '.json']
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
  || DOC_EXTENSIONS.some((ext) => name.endsWith(ext))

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
  for (const ext of DOC_EXTENSIONS) if (name.endsWith(ext)) return name.slice(0, -ext.length)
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
  }
}
