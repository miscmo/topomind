/**
 * GUI 门禁专用的「只读旧目录视图」适配层（测试辅助，不是运行时代码）。
 *
 * 历史 GUI 夹具按旧目录路径 setup() 并断言落盘结果；底层真源改成 SQLite v3
 * （纯 ID）后 `kbs/**\/_graph.json`、`_docs/tree.json`、`_docs/_files/*`、
 * `.trash/*` 都不再是运行时真源。这里把对它们的「读」翻译成 v3 SQL 派生视图：
 * 路径串只作外部寻址键，库内按 id 查询，反向由当前层级实时合成逻辑 cardPath。
 * 夹具只需把 `import fs from 'node:fs'` 换成 `import fs from './lib/db-gui-fs.mjs'`。
 *
 * 红线：读只产生 SQL 派生视图；少数「直接改盘」夹具写入也翻译成 SQL 更新，
 * 绝不写回目录，绝不产生第二份真源。其余写入一律透传真实 fs（夹具 setup 与
 * 临时探针文件）。
 */
import nativeFs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { readGraphMeta, rowToDocItem, writeGraphMeta } from '../../electron/db/util.js'
import {
  newKbId, normalizePathRef, pathSegments, findKbByRef, kbPathSegment,
  findRootRoomRow, ensureRootRoom, logicalRoomPath,
  docScopeOf, docWhere, docScopeStringOf,
} from '../../electron/db/room-ids.js'

const DOC_EXTENSIONS = [
  '.tdoc.json', '.tmind.json', '.exdraw.json', '.cardspec.json',
  '.timg.json', '.tflow.json', '.thtml.json', '.html', '.json',
]
const MISSING = Symbol('missing-legacy-view')

function locate(target) {
  const abs = path.resolve(String(target ?? ''))
  const parts = abs.split(path.sep)
  const rootOf = (at) => parts.slice(0, at).join(path.sep) || path.parse(abs).root
  const kbsAt = parts.indexOf('kbs')
  const trashAt = parts.indexOf('.trash')
  const originAt = parts.indexOf('canvas-origin-backups')
  if (originAt >= 0) {
    const topomindAt = parts.indexOf('.topomind')
    const root = rootOf(topomindAt >= 0 ? topomindAt : originAt)
    return { kind: 'origin-backup', root, rest: parts.slice(originAt + 1), file: path.join(root, 'topomind.db') }
  }
  if (parts.at(-1) === '_config.json') {
    const root = rootOf(parts.length - 1)
    return { kind: 'config', root, rest: [], file: path.join(root, 'topomind.db') }
  }
  // `.trash/kbs` 同时命中两个关键词：取更靠前的那个作为真源视图的锚点。
  if (trashAt >= 0 && (kbsAt < 0 || trashAt < kbsAt)) {
    const root = rootOf(trashAt)
    return { kind: 'trash', root, rest: parts.slice(trashAt + 1), file: path.join(root, 'topomind.db') }
  }
  if (kbsAt >= 0) {
    const root = rootOf(kbsAt)
    return { kind: 'kbs', root, rest: parts.slice(kbsAt + 1), file: path.join(root, 'topomind.db') }
  }
  return null
}

function withDb(view, fn) {
  if (!view || !nativeFs.existsSync(view.file)) return MISSING
  const database = new DatabaseSync(view.file, { open: true, readOnly: true })
  try { return fn(database) } finally { database.close() }
}

const jsonOf = (value) => JSON.stringify(value)
const docIdFromName = (name) => {
  for (const ext of DOC_EXTENSIONS) if (name.endsWith(ext)) return name.slice(0, -ext.length)
  return ''
}
const dirent = (name, isDir = false) => ({
  name,
  isFile: () => !isDir,
  isDirectory: () => isDir,
  isSymbolicLink: () => false,
})
const asDir = (names, options, isDir = false) => options?.withFileTypes
  ? names.map((name) => dirent(name, isDir)) : names

/** 逻辑路径 → 该路径对应的房间 id（KB 根房间 / 节点子房间），不存在返回 null。 */
function roomIdOfPath(database, scope) {
  const segments = pathSegments(normalizePathRef(scope))
  if (!segments.length) return null
  if (segments.length === 1) {
    const kb = findKbByRef(database, segments[0])
    return kb ? findRootRoomRow(database, kb.id)?.id ?? null : null
  }
  return database.prepare('SELECT id FROM rooms WHERE parent_node_id = ? LIMIT 1')
    .get(segments[segments.length - 1])?.id ?? null
}

/** 当前所有文档的逻辑 cardPath（含 '__ROOT__'），供目录前缀投影。 */
function docScopes(database) {
  const result = new Set()
  for (const row of database.prepare('SELECT DISTINCT node_id, legacy_scope FROM documents WHERE deleted_at IS NULL').all()) {
    result.add(docScopeStringOf(database, row))
  }
  return result
}

/** 逻辑作用域 → 文档行（v3 按 node_id / legacy_scope，无 scope 列）。 */
function docsOf(database, scope) {
  const { sql, params } = docWhere(docScopeOf(database, scope))
  return database.prepare(`SELECT * FROM documents WHERE ${sql} AND deleted_at IS NULL ORDER BY sort_order, created_at`)
    .all(...params)
}

/** 旧目录回收站的目录名形如 `<ISO 时间戳>-<原节点 id>`，供历史 GUI 断言按名字辨认。 */
function trashLegacyName(row) {
  const leaf = String(row.original_path || row.original_name || '').split('/').filter(Boolean).pop() || 'kbs'
  const when = Number(row.deleted_at) > 0 ? new Date(Number(row.deleted_at)) : new Date()
  return `${when.toISOString().replace(/[:.]/g, '-')}-${leaf}`
}

function payloadName(row) {
  try {
    const p = JSON.parse(row.content_json || '{}')?.payload?.path
    return typeof p === 'string' && p.startsWith('_files/') ? p.slice('_files/'.length) : null
  } catch { return null }
}

/** kbs 下任意逻辑目录的虚拟子目录视图，供夹具递归列目录使用。 */
function kbsDirNames(database, rest) {
  const scope = rest.join('/')
  const names = new Set()
  if (!scope) {
    for (const row of database.prepare('SELECT id, name FROM kbs WHERE deleted_at IS NULL ORDER BY sort_order, name').all()) {
      names.add(kbPathSegment(row))
    }
    return Array.from(names)
  }
  const roomId = roomIdOfPath(database, scope)
  if (roomId) {
    for (const row of database.prepare('SELECT id FROM nodes WHERE room_id = ? AND deleted_at IS NULL').all(roomId)) names.add(row.id)
  }
  const prefix = `${scope}/`
  for (const scopeStr of docScopes(database)) {
    if (scopeStr.startsWith(prefix)) names.add(scopeStr.slice(prefix.length).split('/')[0])
  }
  if (docsOf(database, scope).length) names.add('_docs')
  const target = docScopeOf(database, scope)
  const hasAttach = target.nodeId
    ? Boolean(database.prepare('SELECT 1 FROM attachment_refs WHERE node_id = ? AND deleted_at IS NULL LIMIT 1').get(target.nodeId))
    : Boolean(database.prepare("SELECT 1 FROM legacy_orphans WHERE kind = 'attachment_ref' AND legacy_scope = ? LIMIT 1").get(scope))
  if (hasAttach) names.add('_attach')
  return Array.from(names)
}

function viewOf(target) {
  const view = locate(target)
  if (!view) return MISSING
  return withDb(view, (database) => {
    if (view.kind === 'origin-backup') {
      const backupDir = path.join(view.root, 'backups')
      const files = nativeFs.existsSync(backupDir)
        ? nativeFs.readdirSync(backupDir).filter((name) => name.endsWith('-topomind.db')) : []
      const names = files.map((name) => name.slice(0, -'-topomind.db'.length))
      if (!view.rest.length) return { type: 'dir', names, isDir: true }
      const [dirName, fileName] = view.rest
      if (!names.includes(dirName)) return { type: 'missing' }
      // v3：备份房间记 last_backup_room_id（+ last_backup_node_id），逻辑路径由当前层级合成。
      const metaOf = (key) => database.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value || ''
      const roomId = metaOf('last_backup_room_id')
      const backup = new DatabaseSync(path.join(backupDir, `${dirName}-topomind.db`), { open: true, readOnly: true })
      try {
        const room = roomId ? logicalRoomPath(backup, roomId) : metaOf('last_backup_room')
        if (fileName === '_backup.json') {
          return { type: 'json', value: { reason: 'canvas-origin-migration', roomPath: room, createdAt: Date.now() } }
        }
        if (fileName === '_graph.json') return { type: 'json', value: readGraphMeta(backup, room) }
        return { type: 'exists' }
      } finally { backup.close() }
    }
    if (view.kind === 'config') {
      if (!nativeFs.existsSync(path.join(view.root, '_config.json'))) return { type: 'missing' }
      const config = JSON.parse(nativeFs.readFileSync(path.join(view.root, '_config.json'), 'utf8'))
      for (const row of database.prepare('SELECT key, value_json FROM app_config').all()) {
        try { config[row.key] = JSON.parse(row.value_json) } catch { /* 跳过坏值 */ }
      }
      return { type: 'json', value: config }
    }
    if (view.kind === 'trash') {
      const category = view.rest[0] || ''
      if (!category) return { type: 'dir', names: ['topo-documents', 'topo-document-payloads', 'kbs'] }
      if (category === 'kbs' && view.rest.length === 1) {
        const names = []
        for (const row of database.prepare("SELECT * FROM trash_items WHERE category = 'kbs' AND restored_at IS NULL").all()) {
          const legacy = trashLegacyName(row)
          names.push(legacy, `${legacy}.trash.json`)
        }
        return { type: 'dir', names }
      }
      const rows = database.prepare('SELECT * FROM trash_items WHERE restored_at IS NULL').all()
        .filter((row) => category === 'topo-document-payloads' ? row.category === 'topo-documents' : row.category === category)
      if (view.rest.length > 1) {
        const name = view.rest[1]
        const row = rows.find((candidate) => `${candidate.trash_name}.trash.json` === name
          || `${trashLegacyName(candidate)}.trash.json` === name)
        if (row) {
          const meta = JSON.parse(row.meta_json || '{}')
          return { type: 'json', value: {
            category, originalPath: category === 'kbs' ? `kbs/${row.original_path}` : row.original_path,
            originalName: row.original_name, deletedAt: row.deleted_at, trashName: row.trash_name, ...meta,
          } }
        }
        return { type: 'exists' }
      }
      if (category === 'topo-document-payloads') {
        const names = []
        for (const row of rows) {
          const doc = database.prepare('SELECT content_json FROM documents WHERE id = ?')
            .get(JSON.parse(row.payload_json || '{}').documentId)
          const name = doc ? payloadName(doc) : null
          if (name) names.push(name)
        }
        return { type: 'dir', names }
      }
      if (category === 'topo-documents') {
        return { type: 'dir', names: rows.map((row) => {
          const type = JSON.parse(row.meta_json || '{}').type
          return `${row.trash_name}.${type === 'html' ? 'thtml.json' : 'tdoc.json'}`
        }) }
      }
      return { type: 'dir', names: rows.map((row) => row.trash_name) }
    }

    const rest = view.rest
    if (rest.at(-1) === '_graph.json') {
      const room = rest.slice(0, -1).join('/')
      return roomIdOfPath(database, room) ? { type: 'json', value: readGraphMeta(database, room) } : { type: 'missing' }
    }
    const docsAt = rest.indexOf('_docs')
    if (docsAt >= 0) {
      const scope = rest.slice(0, docsAt).join('/') || '__ROOT__'
      const tail = rest.slice(docsAt + 1)
      const rows = () => docsOf(database, scope)
      if (tail.length === 0) {
        return { type: 'dir', names: ['tree.json', ...rows().map((row) => rowToDocItem(row).path)] }
      }
      if (tail[0] === 'tree.json' && tail.length === 1) {
        const entries = rows()
        if (!entries.length && !nativeFs.existsSync(path.resolve(target))) return { type: 'missing' }
        return { type: 'json', value: { version: 2, documents: Object.fromEntries(entries.map((row) => [row.id, rowToDocItem(row)])) } }
      }
      if (tail[0] === '_files') {
        const payloads = rows().filter((row) => row.content_bytes && payloadName(row)).map((row) => payloadName(row))
        if (tail.length === 1) {
          return payloads.length ? { type: 'dir', names: payloads } : { type: 'missing' }
        }
        const row = rows().find((candidate) => payloadName(candidate) === tail[1])
        return row ? { type: 'bytes', value: Buffer.from(row.content_bytes) } : { type: 'missing' }
      }
      if (tail[0] === '_attach' && tail.length === 1) {
        const target = docScopeOf(database, scope)
        const refs = target.nodeId
          ? database.prepare('SELECT ref FROM attachment_refs WHERE node_id = ? AND deleted_at IS NULL').all(target.nodeId)
          : database.prepare("SELECT ref_id AS ref FROM legacy_orphans WHERE kind = 'attachment_ref' AND legacy_scope = ?").all(scope)
        const names = refs.map((row) => String(row.ref).split('/').pop())
        return names.length ? { type: 'dir', names } : { type: 'missing' }
      }
      if (tail.length === 1) {
        const id = docIdFromName(tail[0])
        const row = id ? database.prepare('SELECT content_json FROM documents WHERE id = ? AND deleted_at IS NULL').get(id) : null
        return row?.content_json != null ? { type: 'text', value: row.content_json } : { type: 'missing' }
      }
      return { type: 'exists' }
    }
    // 其余 kbs 路径（节点目录等）：由 SQL 投影出虚拟子目录，供夹具递归列目录。
    return { type: 'dir', names: kbsDirNames(database, rest), isDir: true }
  })
}

const viewState = (target) => {
  const view = viewOf(target)
  return view === MISSING ? null : view
}

/**
 * 夹具「直接改盘」场景：把 `_docs/<id>.<ext>` 的写入翻译成 SQL 更新。
 * 只有库已存在且能定位到文档行时才接管；setup 阶段的真实目录写入仍走原生 fs。
 */
function writeLegacyJson(target, data) {
  const view = locate(target)
  if (!view || view.kind !== 'kbs' || !nativeFs.existsSync(view.file)) return false
  const database = new DatabaseSync(view.file, { open: true })
  try {
    // 「直接改盘」伪造房间：写进 kbs / rooms / nodes / edges，绝不写回旧目录真源。
    if (view.rest.at(-1) === '_graph.json') {
      // 顶层 `_graph.json` 在旧目录语义下等价于「新建知识库」，一并在 kbs 表登记。
      if (view.rest.length === 2) {
        const name = view.rest[0]
        const existing = findKbByRef(database, name)
        if (!existing) {
          const kbId = newKbId()
          database.prepare('INSERT INTO kbs(id, name, sort_order, created_at, legacy_id) VALUES (?, ?, ?, ?, ?)')
            .run(kbId, name, database.prepare('SELECT COUNT(*) n FROM kbs').get().n, Date.now(), name)
          ensureRootRoom(database, kbId, Date.now())
        }
      }
      writeGraphMeta(database, view.rest.slice(0, -1).join('/'), JSON.parse(String(data)))
      return true
    }
    const docsAt = view.rest.indexOf('_docs')
    if (docsAt >= 0 && view.rest.length === docsAt + 2 && view.rest.at(-1) === 'tree.json') {
      const scope = view.rest.slice(0, docsAt).join('/') || '__ROOT__'
      const documents = JSON.parse(String(data))?.documents || {}
      const { sql, params } = docWhere(docScopeOf(database, scope))
      database.prepare(`UPDATE documents SET deleted_at = ? WHERE ${sql} AND deleted_at IS NULL`).run(Date.now(), ...params)
      const restore = database.prepare('UPDATE documents SET deleted_at = NULL, title = ?, sort_order = ?, parent_id = ?, updated_at = ? WHERE id = ?')
      for (const [id, item] of Object.entries(documents)) {
        restore.run(String(item?.title ?? id), Number(item?.sortOrder) || 0, item?.parentId ?? null, Date.now(), id)
      }
      return true
    }
    if (docsAt >= 0 && view.rest.length === docsAt + 2) {
      const id = docIdFromName(view.rest.at(-1))
      if (!id) return false
      return database.prepare('UPDATE documents SET content_json = ? WHERE id = ?').run(String(data), id).changes > 0
    }
    return false
  } finally { database.close() }
}

const fs = {
  ...nativeFs,
  writeFileSync(target, data, options) {
    if (writeLegacyJson(target, data)) return undefined
    return nativeFs.writeFileSync(target, data, options)
  },
  readFileSync(target, options) {
    const encoding = typeof options === 'string' ? options : options?.encoding
    const asEncoded = (value) => encoding ? String(value) : Buffer.from(value)
    const state = viewState(target)
    if (state?.type === 'json') return asEncoded(jsonOf(state.value))
    if (state?.type === 'text') return asEncoded(state.value)
    if (state?.type === 'bytes') return encoding ? state.value.toString(encoding) : state.value
    if (state?.type === 'missing') throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' })
    return nativeFs.readFileSync(target, options)
  },
  readdirSync(target, options) {
    const state = viewState(target)
    if (state?.type === 'dir') return asDir(state.names, options, state.isDir)
    return nativeFs.readdirSync(target, options)
  },
  existsSync(target) {
    const state = viewState(target)
    if (state) return state.type !== 'missing'
    return nativeFs.existsSync(target)
  },
  statSync(target, options) {
    const state = viewState(target)
    if (state && state.type !== 'missing') {
      if (state.type === 'dir') return { isDirectory: () => true, isFile: () => false, size: 0 }
      return { isDirectory: () => false, isFile: () => true, size: 0 }
    }
    return nativeFs.statSync(target, options)
  },
}

export default fs
