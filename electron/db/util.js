/**
 * SQLite 仓储层通用工具：行 ↔ 业务 DTO 的唯一转换口径。
 *
 * 业务 DTO（FSBGraphMeta 形状）刻意保持与旧渲染层一致：这样 69 个 db:* 能力
 * 换的是数据源与能力语义，不是让 44 个业务文件重写。字段白名单集中在这里，
 * 未知字段进 extra_json / styles_json，保证往返无损（历史上「缺一即刷新丢」）。
 */
import { randomUUID } from 'node:crypto'
import { extractPlainText, reindexDocument } from './schema.js'

export const ROOT_ROOM_KEY = ''
export const ROOT_ASSET_SCOPE = '__ROOT__'

export const now = () => Date.now()
export const newDocId = () => `doc_${randomUUID().replace(/-/g, '')}`
export const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)

export function jsonParse(value, fallback = undefined) {
  if (value == null || value === '') return fallback
  try { return JSON.parse(value) } catch { return fallback }
}
export const jsonString = (value) => value === undefined ? null : JSON.stringify(value)

export function requireObject(value, label = '内容') {
  if (!isPlainObject(value)) throw new Error(`${label}必须是普通对象`)
  return value
}
export function requireArray(value, label = '内容') {
  if (!Array.isArray(value)) throw new Error(`${label}必须是数组`)
  return value
}

/** 逻辑房间键：不是文件系统路径，只作不可变层级标识；空串代表根房间。 */
export function normalizeRoomKey(value) {
  const raw = String(value ?? '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (raw === '__ROOT__') return ROOT_ROOM_KEY
  if (!raw) return ROOT_ROOM_KEY
  const parts = raw.split('/')
  if (parts.some((part) => !part || part === '.' || part === '..' || /[\u0000-\u001f\u007f]/.test(part))) {
    throw new Error(`房间逻辑键非法: ${raw}`)
  }
  return parts.join('/')
}

/** 节点作用域（= 冻结的旧 cardPath，COS key 的命名空间），永不重算。 */
export function scopeOf(roomKey, nodeId) {
  const room = normalizeRoomKey(roomKey)
  const id = String(nodeId ?? '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!id || id.includes('/') || id === '.' || id === '..') throw new Error(`节点标识非法: ${nodeId}`)
  return room ? `${room}/${id}` : id
}
export function nodeIdFromScope(scope) {
  const parts = String(scope ?? '').split('/')
  return parts[parts.length - 1] || ''
}
export function roomIdFromScope(scope) {
  const parts = String(scope ?? '').split('/')
  return parts.slice(0, -1).join('/')
}

export function safeSegment(name) {
  // eslint-disable-next-line no-control-regex -- 安全校验：有意过滤控制字符
  const s = String(name || '').trim().replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').replace(/[. ]+$/g, '')
  return (!s || s === '.' || s === '..') ? 'untitled' : s.slice(0, 80)
}
export function safeFileName(name) {
  const s = safeSegment(String(name ?? '').replace(/[/\\]/g, '_'))
  return s.length > 180 ? s.slice(0, 180) : s
}

const NODE_COLUMNS = {
  name: 'name', kind: 'kind', x: 'position_x', y: 'position_y',
  width: 'width', height: 'height', widthMode: 'width_mode', heightMode: 'height_mode',
  style: 'style_json', templateId: 'template_id', emojis: 'emojis_json',
  linkedDocuments: 'linked_documents_json', treeOrder: 'tree_order',
  primaryDocumentId: 'primary_document_id', groupId: 'group_id', container: 'container_json',
}
const NODE_JSON_COLUMNS = new Set([
  'style_json', 'emojis_json', 'linked_documents_json', 'container_json', 'extra_json',
])

export function childToRow(roomKey, nodeId, child) {
  const room = normalizeRoomKey(roomKey)
  const source = isPlainObject(child) ? child : {}
  const row = {
    scope: scopeOf(room, nodeId),
    node_id: String(nodeId),
    room_id: room,
    kb_id: room ? room.split('/')[0] : String(nodeId),
    name: String(source.name ?? nodeId),
    kind: null, position_x: null, position_y: null, width: null, height: null,
    width_mode: null, height_mode: null, style_json: null, template_id: null,
    emojis_json: null, tree_order: null, primary_document_id: null, group_id: null,
    container_json: null, linked_documents_json: null, extra_json: null,
    created_at: now(), updated_at: now(), deleted_at: null,
  }
  const extra = {}
  for (const [key, value] of Object.entries(source)) {
    if (key === 'name') { row.name = String(value ?? nodeId); continue }
    const column = NODE_COLUMNS[key]
    if (!column) { if (value !== undefined) extra[key] = value; continue }
    row[column] = NODE_JSON_COLUMNS.has(column) ? jsonString(value)
      : (typeof value === 'number' && Number.isFinite(value) ? value
        : (value == null ? null : (typeof value === 'string' || typeof value === 'boolean' ? value : jsonString(value))))
  }
  row.extra_json = Object.keys(extra).length ? JSON.stringify(extra) : null
  return row
}

export function rowToChild(row) {
  if (!row) return undefined
  const child = { name: row.name ?? row.node_id }
  for (const [key, column] of Object.entries(NODE_COLUMNS)) {
    if (key === 'name') continue
    const value = row[column]
    if (value == null) continue
    const decoded = NODE_JSON_COLUMNS.has(column) ? jsonParse(value, undefined)
      : (typeof value === 'string' && (value.startsWith('[') || value.startsWith('{')) ? jsonParse(value, value) : value)
    // 旧档语义：没有关联时字段不存在，而不是空数组（右栏/GUI 都按 undefined 判定）。
    if (key === 'linkedDocuments' && Array.isArray(decoded) && !decoded.length) continue
    child[key] = decoded
  }
  const extra = jsonParse(row.extra_json, {})
  if (isPlainObject(extra)) Object.assign(child, extra)
  return child
}

const EDGE_CORE = new Set(['id', 'source', 'target', 'relation', 'relationLabel', 'weight'])
export function edgeToRow(roomKey, edge) {
  const room = normalizeRoomKey(roomKey)
  const styles = {}
  for (const [key, value] of Object.entries(isPlainObject(edge) ? edge : {})) {
    if (!EDGE_CORE.has(key) && value !== undefined) styles[key] = value
  }
  return {
    id: String(edge?.id ?? ''),
    room_id: room,
    source_id: String(edge?.source ?? ''),
    target_id: String(edge?.target ?? ''),
    relation: edge?.relation == null ? null : String(edge.relation),
    relation_label: edge?.relationLabel == null ? null : String(edge.relationLabel),
    weight: edge?.weight == null ? null : String(edge.weight),
    styles_json: Object.keys(styles).length ? JSON.stringify(styles) : null,
    created_at: now(),
  }
}
export function rowToEdge(row) {
  const edge = {
    id: row.id,
    source: row.source_id,
    target: row.target_id,
    relation: row.relation ?? undefined,
    relationLabel: row.relation_label ?? undefined,
    weight: row.weight ?? undefined,
  }
  const styles = jsonParse(row.styles_json, {})
  if (isPlainObject(styles)) Object.assign(edge, styles)
  return edge
}

export const NODE_UPSERT_SQL = `INSERT INTO nodes (
  scope, node_id, room_id, kb_id, name, kind, position_x, position_y, width, height,
  width_mode, height_mode, style_json, template_id, emojis_json, tree_order,
  primary_document_id, group_id, container_json, linked_documents_json, extra_json,
  created_at, updated_at, deleted_at
) VALUES (
  @scope, @node_id, @room_id, @kb_id, @name, @kind, @position_x, @position_y, @width, @height,
  @width_mode, @height_mode, @style_json, @template_id, @emojis_json, @tree_order,
  @primary_document_id, @group_id, @container_json, @linked_documents_json, @extra_json,
  @created_at, @updated_at, @deleted_at
) ON CONFLICT(scope) DO UPDATE SET
  node_id=excluded.node_id, room_id=excluded.room_id, kb_id=excluded.kb_id,
  name=excluded.name, kind=excluded.kind, position_x=excluded.position_x, position_y=excluded.position_y,
  width=excluded.width, height=excluded.height, width_mode=excluded.width_mode, height_mode=excluded.height_mode,
  style_json=excluded.style_json, template_id=excluded.template_id, emojis_json=excluded.emojis_json,
  tree_order=excluded.tree_order, primary_document_id=excluded.primary_document_id,
  group_id=excluded.group_id, container_json=excluded.container_json,
  linked_documents_json=excluded.linked_documents_json, extra_json=excluded.extra_json,
  updated_at=excluded.updated_at, deleted_at=NULL`

/** 读房间逻辑图：一次 SQL 组装，替代 v1/v2 分片与 16 次 IO。 */
export function readGraphMeta(database, roomKey) {
  const room = normalizeRoomKey(roomKey)
  const roomRow = database.prepare('SELECT * FROM rooms WHERE room_key = ?').get(room)
  const children = {}
  for (const row of database.prepare('SELECT * FROM nodes WHERE room_id = ? AND deleted_at IS NULL').all(room)) {
    children[row.node_id] = rowToChild(row)
  }
  const edges = database.prepare('SELECT * FROM edges WHERE room_id = ? ORDER BY rowid').all(room).map(rowToEdge)
  const extra = jsonParse(roomRow?.extra_json, {})
  // 只输出真实存在的顶层字段：多余的 null 键会让 graphMetaComparisonKey
  // 把「空房间」误判为字段漂移（旧档读法里根本没有 groups / grid 这些键）。
  const meta = { children, edges }
  if (roomRow?.zoom != null) meta.zoom = roomRow.zoom
  if (roomRow?.pan_x != null && roomRow?.pan_y != null) meta.pan = { x: roomRow.pan_x, y: roomRow.pan_y }
  const grid = jsonParse(roomRow?.grid_json, null)
  const groups = jsonParse(roomRow?.groups_json, null)
  if (grid != null) meta.grid = grid
  if (groups != null) meta.groups = groups
  if (isPlainObject(extra)) Object.assign(meta, extra)
  return meta
}

/** 写房间逻辑图：单事务差异 upsert，替代全量 JSON 覆写。 */
export function writeGraphMeta(database, roomKey, meta, conn) {
  const room = normalizeRoomKey(roomKey)
  requireObject(meta, '图元数据')
  const children = isPlainObject(meta.children) ? meta.children : {}
  const edges = Array.isArray(meta.edges) ? meta.edges : []
  const run = () => {
    const upsertNode = database.prepare(NODE_UPSERT_SQL)
    // assetScope 冻结：房间内已有同 id 的节点（例如从别的房间移入）必须复用旧 scope，
    // 绝不按新房间键重算，否则已上云的 COS 对象全部失配。
    const findScope = database.prepare('SELECT scope FROM nodes WHERE room_id = ? AND node_id = ? LIMIT 1')
    const wantedScopes = new Set()
    for (const [id, child] of Object.entries(children)) {
      const row = childToRow(room, id, child)
      const existing = findScope.get(room, String(id))
      if (existing?.scope) row.scope = existing.scope
      upsertNode.run(row)
      wantedScopes.add(row.scope)
    }
    const existing = database.prepare('SELECT scope FROM nodes WHERE room_id = ? AND deleted_at IS NULL').all(room)
    const drop = database.prepare('UPDATE nodes SET deleted_at = ?, updated_at = ? WHERE scope = ?')
    for (const row of existing) {
      if (!wantedScopes.has(row.scope)) drop.run(now(), now(), row.scope)
    }
    database.prepare('DELETE FROM edges WHERE room_id = ?').run(room)
    const insertEdge = database.prepare(`INSERT OR REPLACE INTO edges (
      id, room_id, source_id, target_id, relation, relation_label, weight, styles_json, created_at
    ) VALUES (@id, @room_id, @source_id, @target_id, @relation, @relation_label, @weight, @styles_json, @created_at)`)
    for (const edge of edges) {
      const row = edgeToRow(room, edge)
      if (!row.id) continue
      insertEdge.run(row)
    }
    const extra = {}
    const known = new Set(['children', 'edges', 'zoom', 'pan', 'grid', 'groups', 'version', 'tmSummary'])
    for (const [key, value] of Object.entries(meta)) {
      if (!known.has(key) && value !== undefined) extra[key] = value
    }
    database.prepare(`INSERT INTO rooms (room_key, zoom, pan_x, pan_y, grid_json, groups_json, extra_json, tm_child_count, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(room_key) DO UPDATE SET zoom=excluded.zoom, pan_x=excluded.pan_x, pan_y=excluded.pan_y,
        grid_json=excluded.grid_json, groups_json=excluded.groups_json, extra_json=excluded.extra_json,
        tm_child_count=excluded.tm_child_count, updated_at=excluded.updated_at`)
      .run(room, meta.zoom ?? null, meta.pan?.x ?? null, meta.pan?.y ?? null,
        jsonString(meta.grid), jsonString(meta.groups), Object.keys(extra).length ? JSON.stringify(extra) : null,
        Object.keys(children).length, now())
  }
  return conn?.transaction ? conn.transaction(run) : run()
}

/** 文档行 → 清单项（与 TopoDocumentManifestItem 同形）。 */
export function rowToDocItem(row) {
  const item = {
    id: row.id,
    type: row.type,
    title: row.title,
    path: `${row.id}.${DOC_EXTENSIONS[row.type] || 'json'}`,
    parentId: row.parent_id ?? null,
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
  }
  for (const [column, key] of Object.entries({ icon: 'icon', color: 'color', font_size: 'fontSize', font_weight: 'fontWeight', font_style: 'fontStyle' })) {
    if (row[column] != null) item[key] = row[column]
  }
  if (row.original_parent_id) item.originalParentId = row.original_parent_id
  if (row.original_document_id) item.originalDocumentId = row.original_document_id
  return item
}

import { DOCUMENT_EXTENSIONS } from '../services/document-id-service.js'

export const DOC_EXTENSIONS = Object.fromEntries(
  Object.entries(DOCUMENT_EXTENSIONS).map(([type, ext]) => [type, ext.replace(/^\./, '')])
)

/** 维护 FTS 与双链派生表：SQL 能力替代 .topomind 里的三份索引文件。 */
export function indexDocumentContent(database, docRow) {
  reindexDocument(database, {
    id: docRow.id,
    scope: docRow.scope,
    title: docRow.title,
    content_json: docRow.content_json,
  })
  database.prepare('DELETE FROM doc_links WHERE src_doc_id = ?').run(docRow.id)
  const body = extractPlainText(docRow.content_json)
  let parsed
  try { parsed = JSON.parse(docRow.content_json || 'null') } catch { parsed = null }
  const targets = collectLinkTargets(parsed)
  const insert = database.prepare("INSERT OR IGNORE INTO doc_links(src_doc_id, dst_doc_id, kind) VALUES (?, ?, 'inline')")
  for (const target of targets) insert.run(docRow.id, target)
  void body
}

function collectLinkTargets(value, depth = 0) {
  const result = new Set()
  const scan = (item, level) => {
    if (level > 24 || item == null) return
    if (Array.isArray(item)) { item.forEach((v) => scan(v, level + 1)); return }
    if (typeof item !== 'object') return
    if (item.type === 'docLink' && typeof item.props?.docId === 'string') result.add(item.props.docId)
    for (const v of Object.values(item)) {
      if (typeof v === 'object') scan(v, level + 1)
    }
  }
  scan(value, depth)
  return result
}
