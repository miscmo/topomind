/**
 * 统一文档树 / 文档检索：让纯函数服务 `unified-document-tree-service.js`
 * 以 SQLite（v3 纯 ID）为唯一真源运行，零目录读、零派生索引文件。
 *
 * 旧服务通过 deps 注入 IO；这里把 fs / readJsonFile / readGraphMeta / statSync
 * 全部实现为 SQL 视图，并把节点 / 文档按当前层级投影回过渡期的逻辑 cardPath，
 * 从而保留「房间 vs 从属连线」「只列有文档的节点」「离散节点分组」
 * 「节点内文档树路径」等全部既有语义，不需要另写一套树逻辑。
 */
import nodePath from 'node:path'
import { createUnifiedDocumentTreeService, UNIFIED_TREE_INDEX } from '../services/unified-document-tree-service.js'
import { readGraphMeta, rowToDocItem } from './util.js'
import {
  pathSegments, findKbByRef, kbPathSegment, findRootRoomRow,
  docScopeOf as scopeTargetOf, docWhere, docScopeStringOf,
} from './room-ids.js'

const DOCS_DIR = '_docs'
const MANIFEST = 'tree.json'
const INDEX_KEY = 'unified_tree_index'
const INDEX_AT_KEY = 'unified_tree_index_at'
const DOC_META_COLUMNS = 'id, node_id, legacy_scope, type, title, parent_id, sort_order, icon, color, font_size, font_weight, font_style, version, created_at, updated_at, original_parent_id, original_document_id'

export function createUnifiedTreeRepository(database, root) {
  const kbsRoot = nodePath.join(root, 'kbs')
  // 预编译语句缓存：统一树检索每次要跑数百至数千次小查询，重复 prepare 是主要开销。
  const stmtCache = new Map()
  const stmt = (sql) => {
    let prepared = stmtCache.get(sql)
    if (!prepared) {
      prepared = database.prepare(sql)
      stmtCache.set(sql, prepared)
    }
    return prepared
  }

  /** 逻辑 cardPath → 文档作用域（node_id / legacy_scope），与 repository 同口径。 */
  const whereOf = (scopeStr) => docWhere(scopeTargetOf(database, scopeStr))
  /** 文档行 → 当前逻辑 cardPath（孤儿文档按末段 node id / kb 名回推）。 */
  const scopeStringOf = (row) => docScopeStringOf(database, row)

  const docsOf = (scope) => {
    const { sql, params } = whereOf(scope)
    return stmt(`SELECT ${DOC_META_COLUMNS} FROM documents WHERE ${sql} AND deleted_at IS NULL ORDER BY sort_order, created_at`)
      .all(...params)
  }
  const hasDocs = (scope) => {
    const { sql, params } = whereOf(scope)
    return Boolean(stmt(`SELECT 1 FROM documents WHERE ${sql} AND deleted_at IS NULL LIMIT 1`).get(...params))
  }
  const treeStatOf = (scope) => {
    const { sql, params } = whereOf(scope)
    return stmt(`SELECT COUNT(*) AS size, MAX(updated_at) AS mtime FROM documents WHERE ${sql} AND deleted_at IS NULL`)
      .get(...params) || { size: 0, mtime: 0 }
  }

  const scopeOfManifest = (file) => {
    const dir = nodePath.dirname(String(file))
    if (nodePath.basename(file) !== MANIFEST || nodePath.basename(dir) !== DOCS_DIR) return null
    const parent = nodePath.dirname(dir)
    if (parent === root) return '__ROOT__'
    const rel = nodePath.relative(kbsRoot, parent)
    if (!rel || rel.startsWith('..') || nodePath.isAbsolute(rel)) return null
    return rel.split(nodePath.sep).join('/')
  }

  const manifestOf = (scope) => ({
    version: 2,
    documents: Object.fromEntries(docsOf(scope).map((row) => [row.id, rowToDocItem(row)])),
  })

  const entry = (name) => ({
    name,
    isDirectory: () => true,
    isFile: () => false,
    isSymbolicLink: () => false,
  })

  /** 逻辑目录树：kbs / nodes / rooms / documents 共同投影为过渡期路径视图。 */
  const virtualFs = {
    readdirSync(dir) {
      const rel = nodePath.relative(kbsRoot, String(dir))
      if (rel.startsWith('..') || nodePath.isAbsolute(rel)) return []
      const scope = rel.split(nodePath.sep).join('/')
      const names = new Set()
      const add = (name) => { if (name) names.add(name) }
      if (!scope) {
        for (const row of stmt('SELECT id, name FROM kbs WHERE deleted_at IS NULL ORDER BY sort_order, name').all()) add(kbPathSegment(row))
      } else {
        const target = scopeTargetOf(database, scope)
        const segments = pathSegments(scope)
        let roomId = null
        if (target.kind === 'node') {
          roomId = stmt('SELECT id FROM rooms WHERE parent_node_id = ? LIMIT 1').get(target.nodeId)?.id ?? null
        } else if (segments.length === 1) {
          const kb = findKbByRef(database, segments[0])
          roomId = kb ? findRootRoomRow(database, kb.id)?.id ?? null : null
        }
        if (roomId) {
          for (const row of stmt('SELECT id FROM nodes WHERE room_id = ? AND deleted_at IS NULL').all(roomId)) add(row.id)
        }
        const prefix = `${scope}/`
        for (const scopeStr of virtualFs.listDocScopes()) {
          if (scopeStr.startsWith(prefix)) add(scopeStr.slice(prefix.length).split('/')[0])
        }
        if (hasDocs(scope)) add(DOCS_DIR)
      }
      return Array.from(names).map(entry)
    },
    existsSync(file) {
      if (nodePath.basename(String(file)) !== MANIFEST) return false
      const scope = scopeOfManifest(file)
      return scope !== null && hasDocs(scope)
    },
    statSync(file) {
      if (nodePath.basename(String(file)) === UNIFIED_TREE_INDEX) {
        const row = stmt('SELECT value FROM meta WHERE key = ?').get(INDEX_AT_KEY)
        return { mtimeMs: Number(row?.value ?? 0), size: 0, ctimeMs: 0 }
      }
      const scope = scopeOfManifest(file)
      if (scope === null) return { mtimeMs: 0, size: 0, ctimeMs: 0 }
      const stat = treeStatOf(scope)
      return {
        mtimeMs: Number(stat.mtime) || 0,
        size: Number(stat.size) || 0,
        ctimeMs: 0,
      }
    },
    /** 增量快路：一条 SQL 枚举所有含文档的节点，投影成当前逻辑 cardPath。 */
    listDocScopes() {
      const rows = stmt('SELECT DISTINCT node_id, legacy_scope FROM documents WHERE deleted_at IS NULL').all()
      const result = new Set()
      for (const row of rows) result.add(scopeStringOf(row))
      return [...result].sort()
    },
    listDocsDirs(kbsDir) {
      return virtualFs.listDocScopes()
        .filter((scope) => scope && scope !== '__ROOT__')
        .map((scope) => nodePath.join(String(kbsDir), ...scope.split('/'), DOCS_DIR))
    },
    /**
     * 增量快路：给出全部含文档作用域的树清单签名，口径与 statSync(tree.json) 一致
     * （mtimeMs = MAX(updated_at)、size = 文档数、ctimeMs = 0）；refreshIndex 免逐目录 stat。
     */
    listDocTreeStats() {
      const stats = new Map()
      for (const row of stmt('SELECT node_id, legacy_scope, updated_at FROM documents WHERE deleted_at IS NULL').all()) {
        const scope = scopeStringOf(row)
        const current = stats.get(scope) || { scope, size: 0, mtime: 0 }
        current.size += 1
        current.mtime = Math.max(current.mtime, Number(row.updated_at) || 0)
        stats.set(scope, current)
      }
      return [...stats.values()]
    },
  }

  const readJsonFile = (file) => {
    if (nodePath.basename(String(file)) === UNIFIED_TREE_INDEX) {
      const row = stmt('SELECT value FROM meta WHERE key = ?').get(INDEX_KEY)
      try { return row?.value ? JSON.parse(row.value) : null } catch { return null }
    }
    const scope = scopeOfManifest(file)
    return scope === null ? null : manifestOf(scope)
  }

  const writeJsonFile = (file, value) => {
    if (nodePath.basename(String(file)) !== UNIFIED_TREE_INDEX) return
    stmt('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run(INDEX_KEY, JSON.stringify(value))
    stmt('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run(INDEX_AT_KEY, String(Date.now()))
  }

  return createUnifiedDocumentTreeService({
    fs: virtualFs,
    path: nodePath,
    requireValidWorkDir: () => root,
    resolveKbsPath: (_rootDir, rel) => nodePath.join(kbsRoot, String(rel || '')),
    readGraphMeta: (_rootDir, roomPath) => readGraphMeta(database, String(roomPath || '')),
    readJsonFile,
    writeJsonFile,
  })
}
