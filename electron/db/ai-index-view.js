/**
 * AI 倒排索引的 SQLite 只读视图（虚拟 fs 注入）。
 *
 * `ai-index-service.js` 是纯函数服务，通过 `fs` / `path` 注入 IO。SQLite 唯一真源
 * 之后 `kbs/**\/_graph.json` 与 `_docs/tree.json` 都不再落盘，这里把服务对这些
 * 路径的读操作翻译成 SQL 派生视图，让 RAG 的「可索引源文件枚举 / 图元信息 /
 * 正文读取」全部以 SQLite 为真源，且节点改名能在下一次查询立刻反映到引用名。
 *
 * 红线：只提供只读派生视图；索引文件本身（.topomind/ai-index/documents.json）
 * 是派生缓存，写入透传真实 fs，绝不产生第二份业务真源。
 */
import nativeFs from 'node:fs'
import nodePath from 'node:path'
import { getActiveDatabase, openDatabase } from './connection.js'
import { readGraphMeta, rowToDocItem } from './util.js'

const DOC_EXTENSIONS = ['.tdoc.json', '.tmind.json', '.exdraw.json', '.cardspec.json', '.timg.json', '.thtml.json', '.json']

function databaseOf(workDir) {
  const root = String(workDir || '').trim()
  if (!root) return null
  try {
    return (getActiveDatabase(root) || openDatabase(root)).db
  } catch {
    return null
  }
}

const dirent = (name, isDir) => ({
  name,
  isFile: () => !isDir,
  isDirectory: () => isDir,
  isSymbolicLink: () => false,
})
const isFileLike = (name) => name === '_graph.json' || name === 'tree.json'
  || DOC_EXTENSIONS.some((ext) => name.endsWith(ext))

/** 逻辑目录的虚拟子项：节点 / 子房间 / 文档目录 / 房间图。 */
function dirNames(database, parts) {
  const scope = parts.join('/')
  const names = new Set()
  if (!scope) {
    for (const row of database.prepare('SELECT id FROM kbs WHERE deleted_at IS NULL').all()) names.add(row.id)
    // 顶层房间兜底：图先于知识库行落盘时（旧档导入 / 分片房间）仍可被扫描到。
    for (const row of database.prepare("SELECT room_key FROM rooms WHERE instr(room_key, '/') = 0").all()) names.add(row.room_key)
    return Array.from(names)
  }
  for (const row of database.prepare('SELECT node_id FROM nodes WHERE room_id = ? AND deleted_at IS NULL').all(scope)) {
    names.add(row.node_id)
  }
  const prefix = `${scope}/`
  for (const [column, table] of [['scope', 'documents'], ['room_key', 'rooms']]) {
    for (const row of database.prepare(
      `SELECT DISTINCT ${column} AS value FROM ${table} WHERE substr(${column}, 1, ?) = ?`
    ).all(prefix.length, prefix)) names.add(String(row.value).slice(prefix.length).split('/')[0])
  }
  if (database.prepare('SELECT 1 FROM documents WHERE scope = ? AND deleted_at IS NULL LIMIT 1').get(scope)) names.add('_docs')
  if (database.prepare('SELECT 1 FROM rooms WHERE room_key = ?').get(scope)) names.add('_graph.json')
  return Array.from(names)
}

const docRows = (database, scope) => database
  .prepare('SELECT * FROM documents WHERE scope = ? AND deleted_at IS NULL ORDER BY sort_order, created_at').all(scope)
const docIdFromName = (name) => {
  for (const ext of DOC_EXTENSIONS) if (name.endsWith(ext)) return name.slice(0, -ext.length)
  return ''
}

/**
 * 解析虚拟路径；返回 null 表示「不是知识库派生视图」，交给真实 fs。
 * 形状：{ type: 'dir'|'json'|'text'|'missing', names?, value?, size?, mtimeMs? }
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
    if (!database.prepare('SELECT 1 FROM rooms WHERE room_key = ?').get(room)) return { type: 'missing' }
    return { type: 'json', value: readGraphMeta(database, room), mtimeMs: Date.now() }
  }
  const docsAt = insideKbs ? rest.indexOf('_docs') : 0
  if (docsAt >= 0) {
    const scope = insideKbs ? rest.slice(0, docsAt).join('/') || '__ROOT__' : '__ROOT__'
    const tail = insideKbs ? rest.slice(docsAt + 1) : parts.slice(1)
    const rows = () => docRows(database, scope)
    if (!tail.length) {
      return { type: 'dir', names: ['tree.json', ...rows().map((row) => rowToDocItem(row).path)] }
    }
    if (tail.length === 1 && tail[0] === 'tree.json') {
      const entries = rows()
      if (!entries.length) return { type: 'missing' }
      return {
        type: 'json',
        value: { version: 2, documents: Object.fromEntries(entries.map((row) => [row.id, rowToDocItem(row)])) },
        mtimeMs: Math.max(...entries.map((row) => Number(row.updated_at) || 0)),
      }
    }
    if (tail.length === 1) {
      const id = docIdFromName(tail[0])
      const row = id ? database.prepare('SELECT * FROM documents WHERE id = ? AND deleted_at IS NULL').get(id) : null
      if (!row || row.content_json == null) return { type: 'missing' }
      return { type: 'text', value: row.content_json, size: row.content_json.length, mtimeMs: Number(row.updated_at) || 0 }
    }
    return { type: 'missing' }
  }
  if (!insideKbs) return null
  return { type: 'dir', names: dirNames(database, rest) }
}

/** 注入 ai-index-service 的虚拟 fs：业务路径读 SQL，派生缓存路径透传真实 fs。 */
export function createAiIndexVirtualFs(getWorkDir) {
  const resolve = (target) => {
    const root = String(getWorkDir() || '').trim()
    const database = databaseOf(root)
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
        const names = view.names || []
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
      if (view?.type === 'json' || view?.type === 'text') {
        const value = view.type === 'json' ? JSON.stringify(view.value) : view.value
        const encoding = typeof options === 'string' ? options : options?.encoding
        return encoding ? String(value) : Buffer.from(value)
      }
      return nativeFs.readFileSync(target, options)
    },
    statSync(target, options) {
      const view = resolve(target)
      if (view && view.type !== 'missing') {
        const isDir = view.type === 'dir'
        return { isDirectory: () => isDir, isFile: () => !isDir, size: view.size ?? 0, mtimeMs: view.mtimeMs ?? 0 }
      }
      return nativeFs.statSync(target, options)
    },
  }
}
