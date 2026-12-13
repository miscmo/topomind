/**
 * SQLite 唯一真源：知识库相关能力的仓储实现。
 *
 * 所有能力都是 SQL + 事务；没有任何「目录 / 路径遍历 / JSON 文件真源」。
 * 对外方法形状与旧 fileService 保持一致，让 main.js 的 69 个 db:* handler
 * 只需换数据源；参数里的 cardPath / roomPath 在 DB 语义下是**逻辑作用域键**，
 * 不是文件系统路径（见 util.scopeOf / normalizeRoomKey）。
 */
import nodeFs from 'node:fs'
import nodePath from 'node:path'
import { randomUUID } from 'node:crypto'
import { openDatabase, inspectDatabase, backupDatabase, requireWorkDir } from './connection.js'
import {
  now, jsonParse, requireObject, requireArray,
  normalizeRoomKey, nodeIdFromScope, roomIdFromScope, safeSegment,
  readGraphMeta, writeGraphMeta, edgeToRow, rowToEdge, ROOT_ASSET_SCOPE,
} from './util.js'
import { formatDocumentSource, formatDocumentInNodePath, countDocumentLinks, normalizeLinkedDocuments } from '../services/document-id-service.js'
import { createUnifiedTreeRepository } from './unified-tree.js'
import { storageKeyFromAttachmentRef, cardAssetStorageKey } from '../services/storage/storage-key.js'

const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
const MAX_IMPORT_FILES = 20
const MAX_IMPORT_BYTES = 20 * 1024 * 1024
const IMPORTABLE = {
  html: { exts: ['html', 'htm'], mime: 'text/html', kind: 'html' },
  markdown: { exts: ['md', 'markdown'], mime: 'text/markdown', kind: 'markdown' },
  pdf: { exts: ['pdf'], mime: 'application/pdf', kind: 'pdf' },
}

export function createRepository(options = {}) {
  const conn = (workDir) => openDatabase(workDir)
  const db = (workDir) => conn(workDir).db
  const getStorage = options.getStorage
  const readLegacyConfig = options.readLegacyConfig || (() => ({}))
  const writeLegacyConfig = options.writeLegacyConfig || (() => {})
  // 升级兼容钩子：由门面注入，只在 isValidWorkDir 时做一次性旧档导入。
  const ensureLegacy = options.ensureLegacy || (() => {})

  const requireStorage = (workDir) => {
    if (typeof getStorage !== 'function') throw new Error('未装配附件字节仓（COS）')
    return getStorage(workDir)
  }
  const storageKeyFor = (scope, ref) => storageKeyFromAttachmentRef(scope, ref)
  const cardKeyFor = (scope, rel) => cardAssetStorageKey(scope, rel)

  // ---------- 配置（知识库相关字段进 app_config；storage / windowState 仍归 _config.json） ----------

  function readAppConfig(workDir) {
    const database = db(workDir)
    const result = {}
    for (const row of database.prepare('SELECT key, value_json FROM app_config').all()) {
      result[row.key] = jsonParse(row.value_json, null)
    }
    return { ...readLegacyConfig(workDir), ...result, version: 1 }
  }

  function writeAppConfig(workDir, content) {
    const data = requireObject(content, '配置内容')
    const c = conn(workDir)
    return c.transaction(() => {
      c.db.prepare('DELETE FROM app_config').run()
      const insert = c.db.prepare('INSERT INTO app_config(key, value_json, updated_at) VALUES (?, ?, ?)')
      for (const [key, value] of Object.entries(data)) {
        if (key === 'storage' || key === 'windowState' || key === 'version') continue
        insert.run(key, JSON.stringify(value), now())
      }
      // 主进程独占的 storage / windowState 段继续由 _config.json 持有。
      const legacy = { ...readLegacyConfig(workDir) }
      for (const [key, value] of Object.entries(data)) {
        if (key === 'storage' || key === 'windowState') legacy[key] = value
      }
      writeLegacyConfig(workDir, legacy)
      return readAppConfig(workDir)
    })
  }

  function patchAppConfig(workDir, patch) {
    const fields = requireObject(patch, '配置补丁')
    const c = conn(workDir)
    return c.transaction(() => {
      const upsert = c.db.prepare(`INSERT INTO app_config(key, value_json, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
      for (const [key, value] of Object.entries(fields)) {
        if (key === 'storage' || key === 'windowState' || key === 'version') continue
        if (value === undefined) c.db.prepare('DELETE FROM app_config WHERE key = ?').run(key)
        else upsert.run(key, JSON.stringify(value), now())
      }
      return readAppConfig(workDir)
    })
  }

  // ---------- 学习统计（数据类，随知识库一起入库） ----------

  function readLearningStatsData(workDir, dateStr) {
    const key = dateStr ? String(dateStr).replace(/[^0-9-]/g, '').slice(0, 10) : 'meta'
    const row = db(workDir).prepare('SELECT payload_json FROM learning_stats WHERE date_key = ?').get(key)
    return row ? jsonParse(row.payload_json, {}) : {}
  }
  function readAllLearningStatsData(workDir) {
    const result = {}
    for (const row of db(workDir).prepare("SELECT date_key, payload_json FROM learning_stats WHERE date_key GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'").all()) {
      result[row.date_key] = jsonParse(row.payload_json, {})
    }
    return result
  }
  function readLearningStatsSummary(workDir, days) {
    const result = {}
    const today = new Date()
    for (let i = 0; i < Math.max(0, Number(days) || 0); i += 1) {
      const date = new Date(today)
      date.setDate(today.getDate() - i)
      const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
      const value = jsonParse(db(workDir).prepare('SELECT payload_json FROM learning_stats WHERE date_key = ?').get(key)?.payload_json, null)
      if (value && typeof value.totalDuration === 'number') result[key] = value.totalDuration
    }
    return result
  }
  function writeLearningStatsData(workDir, dateStr, content) {
    const key = dateStr ? String(dateStr).replace(/[^0-9-]/g, '').slice(0, 10) : 'meta'
    const value = typeof content === 'string' ? JSON.parse(content) : content
    requireObject(value, '学习统计数据')
    db(workDir).prepare(`INSERT INTO learning_stats(date_key, payload_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(date_key) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at`)
      .run(key, JSON.stringify(value), now())
  }

  // ---------- 工作区引导（目录只用于放 _config.json / 日志；知识库数据全在 DB） ----------

  function isValidWorkDir(workDir) {
    try {
      const root = requireWorkDir(workDir)
      if (!nodeFs.existsSync(root) || !nodeFs.statSync(root).isDirectory()) {
        return { valid: false, error: '工作目录不存在' }
      }
      if (!nodeFs.existsSync(nodePath.join(root, '_config.json'))) {
        return { valid: false, error: '缺少工作目录配置文件 _config.json' }
      }
      ensureLegacy(root)
      const info = inspectDatabase(root)
      if (!info.exists) return { valid: false, error: '缺少 SQLite 知识库 topomind.db' }
      if (!info.valid) return { valid: false, error: 'SQLite 知识库版本或完整性校验失败' }
      return { valid: true, nodePath: root }
    } catch (error) {
      return { valid: false, error: error?.message || '工作目录校验失败' }
    }
  }

  function createWorkDir(workDir) {
    const root = requireWorkDir(workDir)
    if (!nodeFs.existsSync(root)) nodeFs.mkdirSync(root, { recursive: true })
    nodeFs.mkdirSync(nodePath.join(root, 'logs'), { recursive: true })
    const configPath = nodePath.join(root, '_config.json')
    if (!nodeFs.existsSync(configPath)) nodeFs.writeFileSync(configPath, JSON.stringify({ version: 1 }, null, 2), 'utf8')
    conn(root)
    return { valid: true, nodePath: root }
  }

  // ---------- 知识库 ----------

  function listKBs(workDir) {
    return db(workDir).prepare('SELECT id, name FROM kbs WHERE deleted_at IS NULL ORDER BY sort_order, name').all()
      .map((row) => ({ name: row.name }))
  }

  function createKbsDir(workDir, kbName) {
    const name = safeSegment(kbName)
    const database = db(workDir)
    if (database.prepare('SELECT 1 FROM kbs WHERE id = ?').get(name)) throw new Error(`知识库已存在: ${name}`)
    const c = conn(workDir)
    c.transaction(() => {
      c.db.prepare('INSERT INTO kbs(id, name, sort_order, created_at) VALUES (?, ?, ?, ?)')
        .run(name, name, c.db.prepare('SELECT COUNT(*) n FROM kbs').get().n, now())
      c.db.prepare('INSERT OR IGNORE INTO rooms(room_key, tm_child_count, updated_at) VALUES (?, 0, ?)').run(name, now())
    })
  }

  function deleteKbsDir(workDir, scope, options = {}) {
    const key = normalizeScope(scope)
    if (!key) throw new Error('不能删除知识库根目录')
    const c = conn(workDir)
    c.transaction(() => {
      const isKb = !key.includes('/')
      const parentRoom = isKb ? '' : key.slice(0, key.lastIndexOf('/'))
      const leaf = nodeIdFromScope(key)
      // 父房间里指向被删节点的连线也要裁掉；连同子房间连线一起存进回收站载荷，
      // 恢复时原样插回（旧档是把整份图元数据塞进回收站）。
      const cutEdges = parentRoom
        ? c.db.prepare('SELECT * FROM edges WHERE room_id = ? AND (source_id = ? OR target_id = ?)')
          .all(parentRoom, leaf, leaf).map(rowToEdge)
        : []
      const nestEdges = c.db.prepare('SELECT * FROM edges WHERE room_id = ? OR room_id LIKE ?')
        .all(key, `${key}/%`).map((row) => ({ room: row.room_id, edge: rowToEdge(row) }))
      if (isKb) {
        c.db.prepare('UPDATE kbs SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL').run(now(), key)
      } else {
        c.db.prepare('UPDATE nodes SET deleted_at = ?, updated_at = ? WHERE scope = ?').run(now(), now(), key)
      }
      c.db.prepare(`INSERT INTO trash_items(id, category, trash_name, original_name, original_path, deleted_at, size, is_directory, meta_json, payload_json)
        VALUES (?, 'kbs', ?, ?, ?, ?, 0, 1, ?, ?)`)
        .run(randomUUID(), trashName('kbs'), nodeIdFromScope(key), key, now(),
          JSON.stringify({ kind: isKb ? 'kb' : 'card', kbsPath: key, label: options?.label }),
          JSON.stringify({ scope: key, kind: isKb ? 'kb' : 'card', parentRoom, cutEdges, nestEdges }))
      // 子树一并软删，层级关系靠 SQL 前缀而不是目录递归。
      c.db.prepare('UPDATE nodes SET deleted_at = ?, updated_at = ? WHERE (scope = ? OR scope LIKE ?) AND deleted_at IS NULL')
        .run(now(), now(), key, `${key}/%`)
      c.db.prepare('UPDATE documents SET deleted_at = ?, updated_at = ? WHERE (scope = ? OR scope LIKE ?) AND deleted_at IS NULL')
        .run(now(), now(), key, `${key}/%`)
      if (parentRoom && cutEdges.length) {
        c.db.prepare('DELETE FROM edges WHERE room_id = ? AND (source_id = ? OR target_id = ?)').run(parentRoom, leaf, leaf)
      }
      c.db.prepare('DELETE FROM edges WHERE room_id = ? OR room_id LIKE ?').run(key, `${key}/%`)
    })
  }

  function renameKB(workDir, kbPath, newName) {
    const id = normalizeScope(kbPath).split('/')[0]
    const database = db(workDir)
    const row = database.prepare('SELECT * FROM kbs WHERE id = ? AND deleted_at IS NULL').get(id)
    if (!row) return null
    const name = safeSegment(newName)
    // 冻结 assetScope：改名只改显示名，绝不改 nodes.scope / rooms.room_key。
    database.prepare('UPDATE kbs SET name = ? WHERE id = ?').run(name, id)
    return id
  }

  function listTrashKBs(workDir) {
    return trashItems(workDir, 'kbs')
  }
  function restoreTrashKB(workDir, trashNameValue) {
    const c = conn(workDir)
    return c.transaction(() => {
      const item = c.db.prepare("SELECT * FROM trash_items WHERE category = 'kbs' AND trash_name = ? AND restored_at IS NULL").get(String(trashNameValue))
      if (!item) throw new Error('回收站知识库不存在')
      const payload = jsonParse(item.payload_json, {})
      const scope = payload.scope || item.original_path
      if (payload.kind === 'kb') c.db.prepare('UPDATE kbs SET deleted_at = NULL WHERE id = ?').run(scope)
      else c.db.prepare('UPDATE nodes SET deleted_at = NULL WHERE scope = ?').run(scope)
      c.db.prepare('UPDATE nodes SET deleted_at = NULL, updated_at = ? WHERE scope LIKE ?').run(now(), `${scope}/%`)
      c.db.prepare('UPDATE documents SET deleted_at = NULL, updated_at = ? WHERE scope LIKE ?').run(now(), `${scope}/%`)
      const restoreEdge = c.db.prepare(`INSERT OR IGNORE INTO edges (
        id, room_id, source_id, target_id, relation, relation_label, weight, styles_json, created_at
      ) VALUES (@id, @room_id, @source_id, @target_id, @relation, @relation_label, @weight, @styles_json, @created_at)`)
      for (const edge of Array.isArray(payload.cutEdges) ? payload.cutEdges : []) {
        if (payload.parentRoom) restoreEdge.run(edgeToRow(payload.parentRoom, edge))
      }
      for (const entry of Array.isArray(payload.nestEdges) ? payload.nestEdges : []) {
        if (entry?.room && entry?.edge) restoreEdge.run(edgeToRow(entry.room, entry.edge))
      }
      c.db.prepare('UPDATE trash_items SET restored_at = ? WHERE id = ?').run(now(), item.id)
      return scope
    })
  }
  function clearTrashKBs(workDir) {
    db(workDir).prepare("DELETE FROM trash_items WHERE category = 'kbs'").run()
  }

  // ---------- 图 / 节点 ----------

  function readCardChildren(workDir, roomPath) {
    return readGraphMeta(db(workDir), roomPath).children || {}
  }
  function getGraphMeta(workDir, roomPath) {
    return readGraphMeta(db(workDir), roomPath)
  }
  function setGraphMeta(workDir, roomPath, meta) {
    return writeGraphMeta(db(workDir), roomPath, meta, conn(workDir))
  }
  function backupRoomGraph(workDir, roomPath) {
    const room = normalizeRoomKey(roomPath)
    const database = db(workDir)
    if (!database.prepare('SELECT 1 FROM rooms WHERE room_key = ?').get(room) &&
        !database.prepare('SELECT 1 FROM nodes WHERE room_id = ?').get(room)) {
      throw new Error(`备份失败：房间不存在: ${room}`)
    }
    const target = backupDatabase(workDir, { dir: nodePath.join(requireWorkDir(workDir), 'backups') })
    database.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('last_backup_room', ?)").run(room)
    return target
  }

  function readRoomNodeSummaries(workDir, roomPaths) {
    requireArray(roomPaths, '房间键列表')
    if (roomPaths.length > 20000) throw new Error('单次读取的房间数量过多')
    const database = db(workDir)
    const nodeStmt = database.prepare('SELECT * FROM nodes WHERE room_id = ? AND deleted_at IS NULL')
    const docStmt = database.prepare('SELECT 1 FROM documents WHERE scope = ? AND deleted_at IS NULL LIMIT 1')
    const result = {}
    for (const raw of roomPaths) {
      const room = normalizeRoomKey(raw)
      const rows = nodeStmt.all(room)
      const summary = { childCount: rows.length, hasDetail: false }
      const pos = rows.length === 1 ? rows[0] : null
      if (pos && pos.position_x != null && pos.position_y != null) summary.position = { x: pos.position_x, y: pos.position_y }
      summary.hasDetail = Boolean(docStmt.get(room))
      result[String(raw)] = summary
    }
    return result
  }

  function listRoomNodeTargets(workDir) {
    const database = db(workDir)
    const rows = database.prepare(`SELECT n.scope, n.name, k.name AS kb_name
      FROM nodes n LEFT JOIN kbs k ON k.id = n.kb_id
      WHERE n.deleted_at IS NULL ORDER BY n.scope`).all()
    const roots = database.prepare('SELECT id, name FROM kbs WHERE deleted_at IS NULL').all()
      .map((row) => ({ path: row.id, name: row.name, breadcrumb: row.name, isRoot: true }))
    const byScope = new Map(rows.map((row) => [row.scope, row]))
    for (const row of rows) {
      const parent = byScope.get(roomIdFromScope(row.scope))
      row.breadcrumb = parent ? `${parent.breadcrumb || parent.name} / ${row.name}` : `${row.kb_name || ''} / ${row.name}`.replace(/^ \/ /, '')
      row.isRoot = false
    }
    return [...roots, ...rows.map((row) => ({ path: row.scope, name: row.name, breadcrumb: row.breadcrumb, isRoot: false }))]
  }

  function updateNodeLinkedDocuments(workDir, nodePath, links) {
    const scope = normalizeScope(nodePath)
    // 与旧写入器共用纯函数：关联记录只允许 { docId, cardRef, title } 三项。
    // cardRef 是 O(1) 定位缓存，丢了会让跨节点打开退化成每次全库扫描。
    const normalized = normalizeLinkedDocuments(links, 8)
    const database = db(workDir)
    const row = database.prepare('SELECT * FROM nodes WHERE scope = ?').get(scope)
    if (!row) return normalized
    // 空关联必须写 NULL：旧档语义里「没有关联」= 字段不存在，读回来才是 undefined。
    database.prepare('UPDATE nodes SET linked_documents_json = ?, updated_at = ? WHERE scope = ?')
      .run(normalized.length ? JSON.stringify(normalized) : null, now(), scope)
    return normalized
  }

  // ---------- 查询层：候选 / 统一树 / 双链（SQL + FTS5，无 .topomind 索引文件） ----------

  /** 统一文档树服务以 SQLite 为 IO 真源；按连接缓存，切库自动失效。 */
  const treeCache = new Map()
  function unifiedTree(workDir) {
    const database = db(workDir)
    const root = requireWorkDir(workDir)
    const cached = treeCache.get(root)
    if (cached?.database === database) return cached.service
    const service = createUnifiedTreeRepository(database, root)
    treeCache.set(root, { database, service })
    return service
  }

  function docCandidates(workDir, options = {}) {
    const database = db(workDir)
    const rows = database.prepare(`SELECT d.*, n.name AS node_name FROM documents d
      LEFT JOIN nodes n ON n.scope = d.scope WHERE d.deleted_at IS NULL ORDER BY d.scope, d.sort_order`).all()
    const byId = new Map(rows.map((row) => [row.id, row]))
    const result = rows.map((row) => {
      const docs = rows.filter((item) => item.scope === row.scope)
      const byDocId = new Map(docs.map((item) => [item.id, item]))
      return {
        docId: row.id,
        title: row.title,
        type: row.type,
        cardPath: row.scope,
        nodeName: row.node_name || nodeIdFromScope(row.scope),
        breadcrumb: formatDocumentSource(row.scope, row.node_name || nodeIdFromScope(row.scope)),
        documentPathLabel: formatDocumentInNodePath(
          Object.fromEntries(Array.from(byDocId, ([id, item]) => [id, { title: item.title, parentId: item.parent_id }])), row.id
        ),
      }
    })
    void byId
    if (options.query) {
      const q = String(options.query).trim()
      if (!q) return []
      const matched = database.prepare(`SELECT doc_id FROM doc_fts WHERE doc_fts MATCH ? LIMIT ?`).all(q, options.limit ?? 50)
      const ids = new Set(matched.map((row) => row.doc_id))
      return result.filter((item) => ids.has(item.docId) || item.title.toLowerCase().includes(q.toLowerCase())
        || item.breadcrumb.toLowerCase().includes(q.toLowerCase())).slice(0, options.limit ?? 50)
        .concat([])
    }
    return options.limit ? result.slice(0, options.limit) : result
  }
  function listDocumentCandidates(workDir) { return docCandidates(workDir) }
  function searchUnifiedDocuments(workDir, query, options = {}) {
    const q = String(query ?? '').trim()
    if (!q) return []
    const limit = options?.limit ?? 50
    // 清单 / 面包屑 / 节点内文档路径走统一树服务，正文命中由 FTS5 补齐。
    const byId = new Map(unifiedTree(workDir)
      .searchDocuments(workDir, q, { limit, force: options?.force })
      .map((candidate) => [candidate.docId, candidate]))
    try {
      const all = docCandidates(workDir)
      for (const row of db(workDir).prepare('SELECT doc_id FROM doc_fts WHERE doc_fts MATCH ? LIMIT ?').all(q, limit)) {
        const item = all.find((candidate) => candidate.docId === row.doc_id)
        if (item && !byId.has(item.docId)) byId.set(item.docId, item)
      }
    } catch { /* FTS 查询串非法时退化为清单检索，绝不连带失败 */ }
    return Array.from(byId.values()).slice(0, limit)
  }
  function resolveDocumentById(workDir, docId, cardRef) {
    void cardRef
    const id = String(docId ?? '').trim()
    const database = db(workDir)
    const missing = () => ({ status: 'missing', docId: id, cardPath: '', title: '', type: 'smart', nodeName: '', sourceLabel: '未知位置' })
    if (!id) return missing()
    const row = database.prepare(`SELECT d.*, n.name AS node_name FROM documents d
      LEFT JOIN nodes n ON n.scope = d.scope WHERE d.id = ? AND d.deleted_at IS NULL`).get(id)
    if (row) {
      const place = documentPlace(database, row)
      return {
        status: 'ok', docId: row.id, title: row.title, type: row.type,
        cardPath: place.cardPath, nodeName: place.nodeName, sourceLabel: place.breadcrumb,
      }
    }
    const trashed = database.prepare('SELECT * FROM documents WHERE id = ? AND deleted_at IS NOT NULL').get(id)
    if (trashed) {
      const place = documentPlace(database, trashed)
      return {
        status: 'trashed', docId: trashed.id, title: trashed.title, type: trashed.type,
        cardPath: place.cardPath, nodeName: place.nodeName, sourceLabel: place.breadcrumb,
        trashName: database.prepare('SELECT trash_name FROM trash_items WHERE category = ? AND restored_at IS NULL AND payload_json LIKE ?')
          .get('topo-documents', `%${id}%`)?.trash_name || '',
      }
    }
    return missing()
  }
  function resolveUnifiedDocumentPath(workDir, docId) {
    return unifiedTree(workDir).resolveDocumentPath(workDir, docId)
  }
  /** 文档显示归属：节点名取 nodes 表，缺失回落作用域末段。 */
  function documentPlace(database, row) {
    const nodeName = database.prepare('SELECT name FROM nodes WHERE scope = ?').get(row.scope)?.name
      || nodeIdFromScope(row.scope)
    return { cardPath: row.scope, nodeName, breadcrumb: formatDocumentSource(row.scope, nodeName) }
  }
  function referencesIn(row, docId) {
    try { return countDocumentLinks(JSON.parse(row.content_json || 'null'), docId) || 1 } catch { return 1 }
  }
  function listDocumentBacklinks(workDir, docId) {
    const database = db(workDir)
    const target = String(docId)
    const rows = database.prepare(`SELECT l.src_doc_id, d.* FROM doc_links l
      LEFT JOIN documents d ON d.id = l.src_doc_id
      WHERE l.dst_doc_id = ? AND d.deleted_at IS NULL`).all(target)
    return rows.map((row) => ({
      docId: row.src_doc_id,
      title: row.title,
      type: row.type,
      ...documentPlace(database, row),
      references: referencesIn(row, target),
      status: 'ok',
    }))
  }
  function listDocumentRelations(workDir, docId, force = false) {
    const database = db(workDir)
    const target = String(docId)
    const incoming = listDocumentBacklinks(workDir, target)
    const current = database.prepare('SELECT * FROM documents WHERE id = ? AND deleted_at IS NULL').get(target)
    const outgoing = database.prepare('SELECT dst_doc_id FROM doc_links WHERE src_doc_id = ?').all(target)
      .map((link) => {
        const row = database.prepare('SELECT * FROM documents WHERE id = ? AND deleted_at IS NULL').get(link.dst_doc_id)
        if (!row) return { docId: link.dst_doc_id, title: link.dst_doc_id, type: '', cardPath: '',
          nodeName: '', breadcrumb: '', references: current ? referencesIn(current, link.dst_doc_id) : 1, status: 'missing' }
        return { docId: row.id, title: row.title, type: row.type, ...documentPlace(database, row),
          references: current ? referencesIn(current, row.id) : 1, status: 'ok' }
      })
    return {
      incoming, outgoing,
      // SQL 即活索引：只有显式 force 才等价「重新解析全库正文」，常规查询零解析。
      parsed: force ? database.prepare('SELECT COUNT(*) n FROM documents WHERE deleted_at IS NULL AND content_json IS NOT NULL').get().n : 0,
      indexed: database.prepare('SELECT COUNT(*) n FROM doc_links').get().n,
    }
  }

  function listUnifiedTreeLevel(workDir, parentKey) {
    return unifiedTree(workDir).listTreeLevel(workDir, parentKey)
  }

  // ---------- 通用回收站 ----------

  function trashItems(workDir, category) {
    const rows = db(workDir).prepare('SELECT * FROM trash_items WHERE category = ? AND restored_at IS NULL ORDER BY deleted_at DESC').all(category)
    return rows.map((row) => {
      const meta = jsonParse(row.meta_json, {})
      return {
        trashName: row.trash_name, originalName: row.original_name, originalPath: row.original_path,
        deletedAt: row.deleted_at, size: row.size, isDirectory: Boolean(row.is_directory),
        category: row.category, meta, businessName: meta?.label || row.original_name,
        isImage: /\.(png|jpe?g|gif|webp|svg|bmp)$/i.test(String(row.original_name || '')),
        previewUrl: meta?.previewUrl || null,
        ...(meta?.documentId ? { documentId: meta.documentId, title: meta.title, type: meta.type } : {}),
      }
    })
  }
  function listAllTrashItems(workDir) {
    const rows = db(workDir).prepare('SELECT * FROM trash_items WHERE restored_at IS NULL ORDER BY deleted_at DESC').all()
    return rows.map((row) => ({
      trashName: row.trash_name, originalName: row.original_name, originalPath: row.original_path,
      deletedAt: row.deleted_at, size: row.size, isDirectory: Boolean(row.is_directory),
      category: row.category, meta: jsonParse(row.meta_json, {}),
      businessName: jsonParse(row.meta_json, {})?.label || row.original_name,
      isImage: /\.(png|jpe?g|gif|webp|svg|bmp)$/i.test(String(row.original_name || '')),
      previewUrl: null,
    }))
  }
  function clearAllTrashItems(workDir) {
    db(workDir).prepare('DELETE FROM trash_items').run()
  }
  function restoreGlobalTrashItem(workDir, category, trashNameValue) {
    const database = db(workDir)
    const item = database.prepare('SELECT * FROM trash_items WHERE category = ? AND trash_name = ? AND restored_at IS NULL').get(String(category), String(trashNameValue))
    if (!item) throw new Error('回收站条目不存在')
    switch (category) {
      case 'kbs': return restoreTrashKB(workDir, trashNameValue)
      case 'topo-documents': return self.restoreTrashDocumentById(workDir, item)
      case 'attachments': return self.restoreTrashAttachmentById(workDir, item)
      default: {
        database.prepare('UPDATE trash_items SET restored_at = ? WHERE id = ?').run(now(), item.id)
        return { restored: true }
      }
    }
  }

  // ---------- 工具 ----------

  function normalizeScope(value) {
    const raw = String(value ?? '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (raw === ROOT_ASSET_SCOPE || raw === '__ROOT__') return ''
    if (!raw) return ''
    const parts = raw.split('/')
    if (parts.some((part) => !part || part === '.' || part === '..' || /[\u0000-\u001f\u007f]/.test(part))) {
      throw new Error(`节点作用域非法: ${raw}`)
    }
    return parts.join('/')
  }
  function trashName(category) {
    return `${Date.now()}-${category}-${randomUUID().slice(0, 8)}`
  }
  function getDocRow(workDir, docId) {
    const row = db(workDir).prepare('SELECT * FROM documents WHERE id = ? AND deleted_at IS NULL').get(String(docId))
    if (!row) throw new Error(`文档不存在: ${docId}`)
    return row
  }

  const self = {
    // 文档 / 附件仓储由 db-service 注入（避免循环依赖）
    conn, db, normalizeScope, trashName, getDocRow, trashItems, docCandidates,
    requireStorage, storageKeyFor, cardKeyFor, requireWorkDir,
    readAppConfig, writeAppConfig, patchAppConfig,
    readLearningStatsData, readAllLearningStatsData, readLearningStatsSummary, writeLearningStatsData,
    isValidWorkDir, createWorkDir,
    listKBs, createKbsDir, deleteKbsDir, renameKB, listTrashKBs, restoreTrashKB, clearTrashKBs,
    readCardChildren, getGraphMeta, setGraphMeta, backupRoomGraph, readRoomNodeSummaries,
    listRoomNodeTargets, updateNodeLinkedDocuments,
    listDocumentCandidates, searchUnifiedDocuments, resolveDocumentById, resolveUnifiedDocumentPath,
    listDocumentBacklinks, listDocumentRelations, listUnifiedTreeLevel,
    listAllTrashItems, clearAllTrashItems, restoreGlobalTrashItem,
    MAX_ATTACHMENT_BYTES, MAX_IMPORT_FILES, MAX_IMPORT_BYTES, IMPORTABLE,
  }
  self.restoreTrashDocumentById = (workDir, item) => self.restoreDocument?.(workDir, item)
  self.restoreTrashAttachmentById = (workDir, item) => self.restoreAttachment?.(workDir, item)
  return self
}
