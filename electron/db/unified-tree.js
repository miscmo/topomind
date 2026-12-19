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
const DOC_META_COLUMNS = 'id, scope, type, title, parent_id, sort_order, icon, color, font_size, font_weight, font_style, version, created_at, updated_at, original_parent_id, original_document_id'

/** 前缀区间上界：让 scope / room_key 前缀查询走索引，替代 substr 全表扫描。 */
function prefixUpper(prefix) {
  for (let i = prefix.length - 1; i >= 0; i -= 1) {
    const code = prefix.charCodeAt(i)
    if (code < 0xffff) return prefix.slice(0, i) + String.fromCharCode(code + 1)
  }
  return `${prefix}\uffff`
}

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

  const docsOf = (scope) => stmt(`SELECT ${DOC_META_COLUMNS} FROM documents WHERE scope = ? AND deleted_at IS NULL ORDER BY sort_order, created_at`)
    .all(scope)
  const hasDocs = (scope) => Boolean(
    stmt('SELECT 1 FROM documents WHERE scope = ? AND deleted_at IS NULL LIMIT 1').get(scope),
  )
  const treeStatOf = (scope) => stmt('SELECT COUNT(*) AS size, MAX(updated_at) AS mtime FROM documents WHERE scope = ? AND deleted_at IS NULL')
    .get(scope) || { size: 0, mtime: 0 }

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
        for (const row of stmt('SELECT id FROM kbs WHERE deleted_at IS NULL ORDER BY sort_order, name').all()) add(row.id)
      } else {
        for (const row of stmt('SELECT node_id FROM nodes WHERE room_id = ? AND deleted_at IS NULL').all(scope)) add(row.node_id)
        const prefix = `${scope}/`
        const upper = prefixUpper(prefix)
        for (const row of stmt('SELECT DISTINCT scope AS value FROM documents WHERE scope >= ? AND scope < ?').all(prefix, upper)) {
          add(String(row.value).slice(prefix.length).split('/')[0])
        }
        for (const row of stmt('SELECT DISTINCT room_key AS value FROM rooms WHERE room_key >= ? AND room_key < ?').all(prefix, upper)) {
          add(String(row.value).slice(prefix.length).split('/')[0])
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
    /** 增量快路：一条 SQL 枚举所有含文档的作用域 / 目录，替代逐节点目录 readdir 遍历。 */
    listDocScopes() {
      return stmt('SELECT DISTINCT scope FROM documents WHERE deleted_at IS NULL ORDER BY scope').all()
        .map((row) => String(row.scope))
    },
    listDocsDirs(kbsDir) {
      return virtualFs.listDocScopes()
        .filter((scope) => scope && scope !== '__ROOT__')
        .map((scope) => nodePath.join(String(kbsDir), ...scope.split('/'), DOCS_DIR))
    },
    /**
     * 增量快路：一条 GROUP BY 给出全部含文档作用域的树清单签名，口径与 statSync(tree.json) 一致
     * （mtimeMs = MAX(updated_at)、size = 文档数、ctimeMs = 0）；refreshIndex 免逐目录 stat。
     */
    listDocTreeStats() {
      return stmt('SELECT scope, COUNT(*) AS size, MAX(updated_at) AS mtime FROM documents WHERE deleted_at IS NULL GROUP BY scope')
        .all()
        .map((row) => ({ scope: String(row.scope), size: Number(row.size) || 0, mtime: Number(row.mtime) || 0 }))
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
