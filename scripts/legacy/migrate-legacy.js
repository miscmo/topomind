/**
 * 旧目录 → SQLite 一次性导入器（离线迁移工具 / GUI 夹具专用）。
 *
 * 已归档到 scripts/legacy/：electron/ 运行时**不再 import 本文件**，也不再有
 * 任何「旧档自动迁移」「导入旧格式 KB」的运行时入口。仅 scripts/migrate-to-sqlite.mjs
 * 等离线工具与历史 GUI 夹具可调用；一般用户不再需要它。
 *
 * 这是全项目**唯一**允许按旧目录语义读知识库数据的地方：迁移完成后
 * `_config.json` 只保留 storage / windowState 等主进程独占段，`kbs/` 目录树
 * 保留为只读归档，任何 db:* 能力都不再读它。
 *
 * v3：写入的是纯 ID 模型（kbs.id / rooms.id+parent_node_id / nodes.id /
 * documents.node_id / attachment_refs.node_id / doc_fts.node_id），
 * 旧路径串只作为过渡期外部寻址键与 `legacy_*` 审计值，不落任何路径键列。
 * 红线：旧 COS key（path-v1，由 keyFor 生成）逐字节不变，零搬迁。
 */
import nodeFs from 'node:fs'
import nodePath from 'node:path'
import { createGraphMetaService, graphMetaComparisonKey } from '../../electron/services/graph-meta-service.js'
import { readAppConfigFile } from '../../electron/services/workspace-config-io.js'
import { openDatabase } from '../../electron/db/connection.js'
import { indexDocumentContent, readGraphMeta, now, NODE_UPSERT_SQL } from '../../electron/db/util.js'
import {
  newKbId, normalizePathRef, findKbByRef, findRootRoomRow, ensureRootRoom,
  ensureChildRoom, docScopeOf, docWhere,
} from '../../electron/db/room-ids.js'

const CONFIG_WHITELIST = [
  'edgeDefaultsVersion', 'defaultEdgeStyle', 'defaultNodeStyle', 'defaultNodeSize',
  'nodeStyleTemplates', 'defaultEditorStyle', 'edgeRelations', 'showEdgeRelationLabels',
  'nodeConnectHandlesEnabled', 'roomProfiles', 'roomZoomModes', 'roomCanvasRulers',
  'roomNewNodeSizes', 'pasteImportNodeSize', 'kbCovers', 'kbCoverOffsets', 'kbOrder',
]

const readJson = (file, fallback = {}) => {
  if (!nodeFs.existsSync(file)) return fallback
  try { return JSON.parse(nodeFs.readFileSync(file, 'utf8')) } catch { return fallback }
}

function legacyGraphService(kbsDir) {
  const graphFile = (dir) => nodePath.join(dir, '_graph.json')
  return createGraphMetaService({
    ensureDir: (dir) => nodeFs.mkdirSync(dir, { recursive: true }),
    graphFilePath: graphFile,
    joinPath: (...parts) => nodePath.join(...parts),
    readJsonFile: readJson,
    requireValidWorkDir: (root) => nodePath.resolve(root),
    resolveKbsPath: (root, rel) => nodePath.resolve(kbsDir, String(rel || '').replace(/\\/g, '/')),
    writeJsonFile: () => { throw new Error('迁移器只读旧档') },
  })
}

/** 收集所有房间逻辑键（含根）：有 _graph.json / _graph/ 的目录。 */
function collectRooms(kbsDir) {
  const rooms = []
  const walk = (dir, rel) => {
    let entries = []
    try { entries = nodeFs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    if (nodeFs.existsSync(nodePath.join(dir, '_graph.json'))) rooms.push(rel)
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name.startsWith('.') || ['_graph', '_docs', '_attach', '_files', 'assets', 'node_modules'].includes(entry.name)) continue
      walk(nodePath.join(dir, entry.name), rel ? `${rel}/${entry.name}` : entry.name)
    }
  }
  walk(kbsDir, '')
  return rooms
}

/** 收集所有带 `_docs` 的逻辑作用域：旧档文档挂在节点目录，未必有 `_graph.json`。 */
function collectDocScopes(kbsDir) {
  const scopes = []
  const walk = (dir, rel) => {
    let entries = []
    try { entries = nodeFs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    if (nodeFs.existsSync(nodePath.join(dir, '_docs', 'tree.json'))) scopes.push(rel)
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name.startsWith('.') || ['_graph', '_docs', '_attach', '_files', 'assets', 'node_modules'].includes(entry.name)) continue
      walk(nodePath.join(dir, entry.name), rel ? `${rel}/${entry.name}` : entry.name)
    }
  }
  walk(kbsDir, '')
  return scopes
}

/** 物理 `_attach` 目录里的附件也要登记引用；COS 字节零搬迁。 */
function collectAttachmentScopes(kbsDir) {
  const scopes = []
  const walk = (dir, rel) => {
    let entries = []
    try { entries = nodeFs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    const attachDir = nodePath.join(dir, '_attach')
    if (nodeFs.existsSync(attachDir)) {
      const files = []
      for (const entry of nodeFs.readdirSync(attachDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue
        const stat = nodeFs.statSync(nodePath.join(attachDir, entry.name))
        files.push({ name: entry.name, size: stat.size, mtime: stat.mtimeMs })
      }
      scopes.push({ rel, files })
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name.startsWith('.') || ['_graph', '_docs', '_attach', '_files', 'assets', 'node_modules'].includes(entry.name)) continue
      walk(nodePath.join(dir, entry.name), rel ? `${rel}/${entry.name}` : entry.name)
    }
  }
  walk(kbsDir, '')
  return scopes
}

/** 旧档读法（与运行时迁移前一致），用于 golden 比对。 */
function legacyMeta(kbsDir, roomKey) {
  return legacyGraphService(kbsDir).readGraphMeta(kbsDir, roomKey)
}

/** 节点 DTO → v3 nodes 行（与 util.childToRowInRoom 同口径，含 cardRef→refNodeId）。 */
function nodeRowOf(roomId, kbId, id, child) {
  const source = child && typeof child === 'object' ? child : {}
  const stamp = now()
  const scalar = (value) => {
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (value == null) return null
    if (typeof value === 'string' || typeof value === 'boolean') return value
    return JSON.stringify(value)
  }
  const str = (value) => value === undefined ? null : JSON.stringify(value)
  const linked = Array.isArray(source.linkedDocuments)
    ? source.linkedDocuments.map((item) => {
      if (!item || typeof item !== 'object') return item
      const { cardRef, refNodeId, ...rest } = item
      const nodeId = refNodeId || (typeof cardRef === 'string' ? cardRef.replace(/\\/g, '/').split('/').pop() : '')
      return nodeId ? { ...rest, refNodeId: nodeId } : rest
    })
    : source.linkedDocuments
  const row = {
    id: String(id), room_id: roomId, kb_id: kbId,
    name: String(source.name ?? id), kind: scalar(source.kind),
    position_x: scalar(source.x), position_y: scalar(source.y),
    width: scalar(source.width), height: scalar(source.height),
    width_mode: scalar(source.widthMode), height_mode: scalar(source.heightMode),
    style_json: str(source.style), template_id: scalar(source.templateId),
    emojis_json: str(source.emojis), tree_order: scalar(source.treeOrder),
    primary_document_id: scalar(source.primaryDocumentId), group_id: scalar(source.groupId),
    container_json: str(source.container), linked_documents_json: linked === undefined ? null : JSON.stringify(linked),
    extra_json: null, created_at: stamp, updated_at: stamp, deleted_at: null,
  }
  const columns = new Set(['name', 'kind', 'x', 'y', 'width', 'height', 'widthMode', 'heightMode',
    'style', 'templateId', 'emojis', 'treeOrder', 'primaryDocumentId', 'groupId', 'container', 'linkedDocuments'])
  const extra = {}
  for (const [key, value] of Object.entries(source)) {
    if (columns.has(key) || value === undefined) continue
    extra[key] = value
  }
  if (Object.keys(extra).length) row.extra_json = JSON.stringify(extra)
  return row
}

function edgeRowOf(roomId, edge) {
  const source = edge && typeof edge === 'object' ? edge : {}
  const core = new Set(['id', 'source', 'target', 'relation', 'relationLabel', 'weight'])
  let styles = null
  for (const [key, value] of Object.entries(source)) {
    if (core.has(key) || value === undefined) continue
    styles ??= {}
    styles[key] = value
  }
  return {
    id: String(source.id ?? ''), room_id: roomId,
    source_id: String(source.source ?? ''), target_id: String(source.target ?? ''),
    relation: source.relation == null ? null : String(source.relation),
    relation_label: source.relationLabel == null ? null : String(source.relationLabel),
    weight: source.weight == null ? null : String(source.weight),
    styles_json: styles ? JSON.stringify(styles) : null, created_at: now(),
  }
}

function importDocuments(database, kbsDir, relKey, target) {
  const docsDir = nodePath.join(kbsDir, relKey, '_docs')
  const manifest = readJson(nodePath.join(docsDir, 'tree.json'), {})
  const documents = manifest?.version === 2 && manifest.documents && !Array.isArray(manifest.documents)
    ? manifest.documents
    : Object.fromEntries((Array.isArray(manifest?.documents) ? manifest.documents : []).map((item, index) => [item.id || `doc_${index}`, item]))
  let count = 0
  for (const [id, item] of Object.entries(documents)) {
    if (!item || typeof item !== 'object') continue
    const path = nodePath.basename(String(item.path || ''))
    const file = path ? nodePath.join(docsDir, path) : null
    const contentJson = file && nodeFs.existsSync(file) && nodeFs.statSync(file).isFile()
      ? nodeFs.readFileSync(file, 'utf8') : null
    let contentBytes = null
    let sourceName = null
    let mime = null
    try {
      const descriptor = JSON.parse(contentJson || '{}')
      const payloadPath = descriptor?.payload?.path
      if (payloadPath && String(payloadPath).startsWith('_files/')) {
        const payloadFile = nodePath.join(docsDir, String(payloadPath).replace(/\\/g, '/'))
        if (nodeFs.existsSync(payloadFile)) {
          contentBytes = nodeFs.readFileSync(payloadFile)
          sourceName = descriptor.payload.name || nodePath.basename(payloadFile)
          mime = descriptor.mimeType || null
        }
      }
    } catch { /* 非导入型文档按普通正文处理 */ }
    const timestamp = Number.isFinite(item.updatedAt) ? item.updatedAt : now()
    const row = {
      id: String(id), node_id: target.nodeId ?? null,
      legacy_scope: target.nodeId ? null : (target.kind === 'root' ? '__ROOT__' : target.legacyScope),
      type: String(item.type || 'smart'), title: String(item.title || '未命名文档'),
      parent_id: item.parentId ?? null, sort_order: Number.isFinite(item.sortOrder) ? item.sortOrder : 0,
      icon: item.icon ?? null, color: item.color ?? null, font_size: item.fontSize ?? null,
      font_weight: item.fontWeight ?? null, font_style: item.fontStyle ?? null,
      version: Number.isFinite(item.version) ? item.version : 1,
      created_at: Number.isFinite(item.createdAt) ? item.createdAt : timestamp,
      updated_at: timestamp, content_json: contentJson, content_bytes: contentBytes,
      mime, source_name: sourceName, original_parent_id: item.originalParentId ?? null,
      original_document_id: item.originalDocumentId ?? null,
    }
    database.prepare(`INSERT OR REPLACE INTO documents (
      id, node_id, legacy_scope, type, title, parent_id, sort_order, icon, color, font_size, font_weight, font_style,
      version, created_at, updated_at, content_json, content_bytes, mime, source_name,
      original_parent_id, original_document_id, deleted_at
    ) VALUES (
      @id, @node_id, @legacy_scope, @type, @title, @parent_id, @sort_order, @icon, @color, @font_size, @font_weight, @font_style,
      @version, @created_at, @updated_at, @content_json, @content_bytes, @mime, @source_name,
      @original_parent_id, @original_document_id, NULL
    )`).run(row)
    indexDocumentContent(database, row)
    count += 1
  }
  return count
}

/** 从正文提取 `_attach/<name>` 引用，登记到 v3 引用真源；COS 字节零搬迁。 */
function importAttachmentRefs(database, target, scope, keyFor) {
  const { sql, params } = docWhere(target)
  let count = 0
  for (const row of database.prepare(`SELECT * FROM documents WHERE ${sql} AND deleted_at IS NULL`).all(...params)) {
    let parsed = null
    try { parsed = JSON.parse(row.content_json || 'null') } catch { /* 忽略坏档 */ }
    const refs = new Set()
    const scan = (item, depth) => {
      if (depth > 24 || item == null) return
      if (Array.isArray(item)) { item.forEach((v) => scan(v, depth + 1)); return }
      if (typeof item !== 'object') return
      if (typeof item.url === 'string' && item.url.startsWith('_attach/')) refs.add(item.url)
      for (const v of Object.values(item)) if (typeof v === 'object') scan(v, depth + 1)
    }
    scan(parsed, 0)
    for (const ref of refs) {
      const blobKey = keyFor(scope, ref)
      if (target.nodeId) {
        database.prepare(`INSERT OR IGNORE INTO attachment_refs(node_id, ref, blob_key, size, mtime, deleted_at, legacy_scope)
          VALUES (?, ?, ?, 0, ?, NULL, ?)`).run(target.nodeId, ref, blobKey, now(), target.legacyScope)
      } else {
        database.prepare(`INSERT INTO legacy_orphans(kind, legacy_scope, ref_id, blob_key, note, src_json, created_at)
          VALUES ('attachment_ref', ?, ?, ?, ?, ?, ?)`).run(scope, ref, blobKey, 'body attachment ref', JSON.stringify({ scope, ref }), now())
      }
      count += 1
    }
  }
  return count
}

/** 导入整库；返回统计与 golden 比对结果。 */
export function importLegacyWorkspace(workDir, options = {}) {
  const root = nodePath.resolve(workDir)
  const kbsDir = options.kbsDir ? nodePath.resolve(options.kbsDir) : nodePath.join(root, 'kbs')
  if (!nodeFs.existsSync(kbsDir)) throw new Error(`旧知识库目录不存在: ${kbsDir}`)
  const targetRoot = options.targetWorkDir ? nodePath.resolve(options.targetWorkDir) : root
  const prefix = normalizePathRef(options.roomPrefix || '')
  const conn = openDatabase(targetRoot, { workspaceId: options.workspaceId })
  const database = conn.db
  const keyFor = options.keyFor || ((scope, ref) => `${scope}/${ref}`)
  const stats = { kbs: 0, rooms: 0, nodes: 0, edges: 0, documents: 0, attachments: 0, mismatches: [] }
  const tasks = []
  const upsertNode = database.prepare(NODE_UPSERT_SQL)
  const insertEdge = database.prepare(`INSERT OR REPLACE INTO edges (
    id, room_id, source_id, target_id, relation, relation_label, weight, styles_json, created_at
  ) VALUES (@id, @room_id, @source_id, @target_id, @relation, @relation_label, @weight, @styles_json, @created_at)`)
  const kbByLegacy = new Map()
  const roomByKey = new Map()

  conn.transaction(() => {
    // 知识库（根层目录 = kbs 表）：id 为 uuid，legacy_id 记旧名供名字解析。
    const kbNames = nodeFs.readdirSync(kbsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'images')
      .map((entry) => entry.name).sort((a, b) => a.localeCompare(b, 'zh-CN'))
    const config = readAppConfigFile(root) || {}
    const order = Array.isArray(config.kbOrder) ? config.kbOrder : []
    for (const [index, name] of kbNames.entries()) {
      const existing = findKbByRef(database, name)
      const kbId = existing?.id ?? newKbId()
      if (!existing) {
        database.prepare('INSERT INTO kbs(id, name, sort_order, created_at, legacy_id) VALUES (?, ?, ?, ?, ?)')
          .run(kbId, name, order.indexOf(name) >= 0 ? order.indexOf(name) : index, now(), name)
        stats.kbs += 1
      }
      kbByLegacy.set(name, kbId)
      const roomId = findRootRoomRow(database, kbId)?.id ?? ensureRootRoom(database, kbId, now())
      roomByKey.set(name, roomId)
    }
    for (const key of CONFIG_WHITELIST) {
      if (config[key] === undefined) continue
      database.prepare('INSERT OR REPLACE INTO app_config(key, value_json, updated_at) VALUES (?, ?, ?)')
        .run(key, JSON.stringify(config[key]), now())
    }
    // 房间 / 节点 / 边：按目录遍历顺序（父先于子），子房间由 owner 节点派生。
    for (const relKey of collectRooms(kbsDir)) {
      const roomKey = [prefix, relKey].filter(Boolean).join('/')
      const segments = roomKey.split('/').filter(Boolean)
      const kbId = kbByLegacy.get(segments[0]) || findKbByRef(database, segments[0])?.id || null
      let roomId = roomByKey.get(roomKey) || null
      if (!roomId && kbId) {
        roomId = segments.length === 1
          ? findRootRoomRow(database, kbId)?.id ?? null
          : ensureChildRoom(database, segments[segments.length - 1], now())
        if (roomId) roomByKey.set(roomKey, roomId)
      }
      const meta = legacyMeta(kbsDir, relKey)
      const children = meta.children && typeof meta.children === 'object' ? meta.children : {}
      const edges = Array.isArray(meta.edges) ? meta.edges : []
      if (!roomId) { stats.mismatches.push(roomKey); continue }
      for (const [id, child] of Object.entries(children)) {
        upsertNode.run(nodeRowOf(roomId, kbId, id, child))
        stats.nodes += 1
      }
      for (const edge of edges) {
        insertEdge.run(edgeRowOf(roomId, edge))
        stats.edges += 1
      }
      const extra = {}
      for (const [key, value] of Object.entries(meta)) {
        if (!['children', 'edges', 'zoom', 'pan', 'grid', 'groups', 'version', 'tmSummary'].includes(key) && value !== undefined) extra[key] = value
      }
      database.prepare(`UPDATE rooms SET zoom = ?, pan_x = ?, pan_y = ?, grid_json = ?, groups_json = ?, extra_json = ?, updated_at = ? WHERE id = ?`)
        .run(meta.zoom ?? null, meta.pan?.x ?? null, meta.pan?.y ?? null,
          JSON.stringify(meta.grid ?? null), JSON.stringify(meta.groups ?? null),
          Object.keys(extra).length ? JSON.stringify(extra) : null, now(), roomId)
      stats.rooms += 1
      // golden：旧读法 vs v3 SQL 组装，任何字段丢失/丢边立刻记录（--verify 时抛错）。
      const roundTrip = readGraphMeta(database, roomKey)
      if (graphMetaComparisonKey(meta) !== graphMetaComparisonKey(roundTrip)) {
        stats.mismatches.push(roomKey)
      }
      tasks.push(roomKey)
    }
    // 文档作用域与房间不是一一对应：节点目录下的 `_docs` 未必伴随 `_graph.json`。
    for (const relKey of collectDocScopes(kbsDir)) {
      const scope = [prefix, relKey].filter(Boolean).join('/') || '__ROOT__'
      const target = docScopeOf(database, scope)
      stats.documents += importDocuments(database, kbsDir, relKey, target)
      stats.attachments += importAttachmentRefs(database, target, scope, keyFor)
    }
    for (const { rel, files } of collectAttachmentScopes(kbsDir)) {
      const scope = [prefix, rel].filter(Boolean).join('/') || '__ROOT__'
      const target = docScopeOf(database, scope)
      for (const file of files) {
        const ref = `_attach/${file.name}`
        const blobKey = keyFor(scope, ref)
        if (target.nodeId) {
          database.prepare(`INSERT OR IGNORE INTO attachment_refs(node_id, ref, blob_key, size, mtime, deleted_at, legacy_scope)
            VALUES (?, ?, ?, ?, ?, NULL, ?)`).run(target.nodeId, ref, blobKey, file.size, Math.round(file.mtime), target.legacyScope)
        } else {
          database.prepare(`INSERT INTO legacy_orphans(kind, legacy_scope, ref_id, blob_key, note, src_json, created_at)
            VALUES ('attachment_ref', ?, ?, ?, ?, ?, ?)`).run(scope, ref, blobKey, 'physical _attach file',
            JSON.stringify({ scope, ref, size: file.size, mtime: Math.round(file.mtime) }), now())
        }
        stats.attachments += 1
      }
    }
    database.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('legacy_rooms', ?)").run(String(tasks.length))
    database.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('legacy_migrated_at', ?)").run(new Date().toISOString())
  })
  if (options.verify && stats.mismatches.length) {
    throw new Error(`SQLite 迁移往返校验失败: ${stats.mismatches.join(', ')}`)
  }
  conn.checkpoint()
  return { ...stats, rooms: tasks.length }
}
