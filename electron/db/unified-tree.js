/**
 * 统一文档树 / 文档检索：让纯函数服务 `unified-document-tree-service.js`
 * 以 SQLite 为唯一真源运行，零目录读、零派生索引文件。
 *
 * 旧服务通过 deps 注入 IO；这里把 fs / readJsonFile / readGraphMeta / statSync
 * 全部实现为 SQL 视图，从而保留「房间 vs 从属连线」「只列有文档的节点」
 * 「离散节点分组」「节点内文档树路径」等全部既有语义，不需要另写一套树逻辑。
 */
import nodePath from 'node:path'
import { createUnifiedDocumentTreeService, UNIFIED_TREE_INDEX } from '../services/unified-document-tree-service.js'
import { readGraphMeta, rowToDocItem } from './util.js'

const DOCS_DIR = '_docs'
const MANIFEST = 'tree.json'
const INDEX_KEY = 'unified_tree_index'
const INDEX_AT_KEY = 'unified_tree_index_at'

export function createUnifiedTreeRepository(database, root) {
  const kbsRoot = nodePath.join(root, 'kbs')

  const docsOf = (scope) => database
    .prepare('SELECT * FROM documents WHERE scope = ? AND deleted_at IS NULL ORDER BY sort_order, created_at')
    .all(scope)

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

  /** 虚拟目录树：kbs 表 / nodes 表 / rooms 表 / documents.scope 共同投影。 */
  const virtualFs = {
    readdirSync(dir) {
      const rel = nodePath.relative(kbsRoot, String(dir))
      if (rel.startsWith('..') || nodePath.isAbsolute(rel)) return []
      const scope = rel.split(nodePath.sep).join('/')
      const names = new Set()
      const add = (name) => { if (name) names.add(name) }
      if (!scope) {
        for (const row of database.prepare('SELECT id FROM kbs WHERE deleted_at IS NULL ORDER BY sort_order, name').all()) add(row.id)
      } else {
        for (const row of database.prepare('SELECT node_id FROM nodes WHERE room_id = ? AND deleted_at IS NULL').all(scope)) add(row.node_id)
        const prefix = `${scope}/`
        const like = (column, table) => database.prepare(
          `SELECT DISTINCT ${column} AS value FROM ${table} WHERE substr(${column}, 1, ?) = ?`
        ).all(prefix.length, prefix)
        for (const row of like('scope', 'documents')) add(String(row.value).slice(prefix.length).split('/')[0])
        for (const row of like('room_key', 'rooms')) add(String(row.value).slice(prefix.length).split('/')[0])
        if (docsOf(scope).length) add(DOCS_DIR)
      }
      return Array.from(names).map(entry)
    },
    existsSync(file) {
      if (nodePath.basename(String(file)) !== MANIFEST) return false
      const scope = scopeOfManifest(file)
      return scope !== null && docsOf(scope).length > 0
    },
    statSync(file) {
      if (nodePath.basename(String(file)) === UNIFIED_TREE_INDEX) {
        const row = database.prepare('SELECT value FROM meta WHERE key = ?').get(INDEX_AT_KEY)
        return { mtimeMs: Number(row?.value ?? 0), size: 0, ctimeMs: 0 }
      }
      const scope = scopeOfManifest(file)
      const rows = scope === null ? [] : docsOf(scope)
      return {
        mtimeMs: rows.reduce((max, row) => Math.max(max, Number(row.updated_at) || 0), 0),
        size: rows.length,
        ctimeMs: 0,
      }
    },
  }

  const readJsonFile = (file) => {
    if (nodePath.basename(String(file)) === UNIFIED_TREE_INDEX) {
      const row = database.prepare('SELECT value FROM meta WHERE key = ?').get(INDEX_KEY)
      try { return row?.value ? JSON.parse(row.value) : null } catch { return null }
    }
    const scope = scopeOfManifest(file)
    return scope === null ? null : manifestOf(scope)
  }

  const writeJsonFile = (file, value) => {
    if (nodePath.basename(String(file)) !== UNIFIED_TREE_INDEX) return
    database.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run(INDEX_KEY, JSON.stringify(value))
    database.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run(INDEX_AT_KEY, String(Date.now()))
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
