/**
 * SQLite 仓储层通用工具：行 ↔ 业务 DTO 的唯一转换口径。
 *
 * 业务 DTO（FSBGraphMeta 形状）刻意保持与旧渲染层一致：这样 69 个 db:* 能力
 * 换的是数据源与能力语义，不是让 44 个业务文件重写。字段白名单集中在这里，
 * 未知字段进 extra_json / styles_json，保证往返无损（历史上「缺一即刷新丢」）。
 */
import { randomUUID } from 'node:crypto'
import { reindexDocument } from './schema.js'

export const ROOT_ROOM_KEY = ''
export const ROOT_ASSET_SCOPE = '__ROOT__'

export const now = () => Date.now()
export const newDocId = () => `doc_${randomUUID().replace(/-/g, '')}`
export const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)

/**
 * @param {any} value
 * @param {any} [fallback]
 * @returns {any}
 */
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

/** 逐码点判断 ASCII 控制字符（避开正则控制字符类的 no-control-regex 告警）。 */
function hasAsciiControlChar(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/** 逻辑房间键：不是文件系统路径，只作不可变层级标识；空串代表根房间。 */
let lastRoomKeyInput
let lastRoomKeyNormalized = ''
export function normalizeRoomKey(value) {
  // 单值 memo：一次整图写盘里每个节点/边都会以同一个房间键调用，
  // 命中时直接返回，省掉逐个节点的 trim/split/逐段校验。
  if (typeof value === 'string' && value === lastRoomKeyInput) return lastRoomKeyNormalized
  const raw = String(value ?? '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  let normalized
  if (raw === '__ROOT__' || !raw) {
    normalized = ROOT_ROOM_KEY
  } else {
    const parts = raw.split('/')
    if (parts.some((part) => !part || part === '.' || part === '..' || hasAsciiControlChar(part))) {
      throw new Error(`房间逻辑键非法: ${raw}`)
    }
    normalized = parts.join('/')
  }
  if (typeof value === 'string') {
    lastRoomKeyInput = value
    lastRoomKeyNormalized = normalized
  }
  return normalized
}

/** 节点标识规整：常见合法字符串走零分配快路，脏值仍按旧口径清洗/拒绝。 */
function normalizeNodeId(nodeId) {
  if (typeof nodeId === 'string' && nodeId
    && nodeId === nodeId.trim()
    && nodeId.indexOf('\\') === -1 && nodeId.indexOf('/') === -1
    && nodeId !== '.' && nodeId !== '..') return nodeId
  const id = String(nodeId ?? '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!id || id.includes('/') || id === '.' || id === '..') throw new Error(`节点标识非法: ${nodeId}`)
  return id
}

/** 节点作用域（= 冻结的旧 cardPath，COS key 的命名空间），永不重算。 */
export function scopeOf(roomKey, nodeId) {
  const room = normalizeRoomKey(roomKey)
  const id = normalizeNodeId(nodeId)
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

const NODE_SOURCE_KEYS = new Set(Object.keys(NODE_COLUMNS))

/** 标量列取值口径：有限数字/字符串/布尔原样，空值写 NULL，其余对象走 JSON。 */
function scalarColumnValue(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (value == null) return null
  if (typeof value === 'string' || typeof value === 'boolean') return value
  return jsonString(value)
}

/**
 * 行构造的内部实现：房间键与 kb_id 由调用方预先算好，避免逐节点重复规整。
 * 字段语义与旧版「初始化默认行 + 遍历 source 覆盖」完全一致。
 */
function childToRowInRoom(room, kbId, nodeId, child) {
  const source = isPlainObject(child) ? child : {}
  const created = now()
  /** @type {Record<string, any>} */
  const row = {
    scope: scopeOf(room, nodeId),
    node_id: String(nodeId),
    room_id: room,
    kb_id: kbId ?? String(nodeId),
    name: String(source.name ?? nodeId),
    kind: scalarColumnValue(source.kind),
    position_x: scalarColumnValue(source.x),
    position_y: scalarColumnValue(source.y),
    width: scalarColumnValue(source.width),
    height: scalarColumnValue(source.height),
    width_mode: scalarColumnValue(source.widthMode),
    height_mode: scalarColumnValue(source.heightMode),
    style_json: jsonString(source.style),
    template_id: scalarColumnValue(source.templateId),
    emojis_json: jsonString(source.emojis),
    tree_order: scalarColumnValue(source.treeOrder),
    primary_document_id: scalarColumnValue(source.primaryDocumentId),
    group_id: scalarColumnValue(source.groupId),
    container_json: jsonString(source.container),
    linked_documents_json: jsonString(source.linkedDocuments),
    extra_json: null,
    created_at: created,
    updated_at: created,
    deleted_at: null,
  }
  let extra = null
  for (const key in source) {
    if (key === 'name' || NODE_SOURCE_KEYS.has(key)) continue
    const value = source[key]
    if (value === undefined) continue
    extra ??= {}
    extra[key] = value
  }
  if (extra) row.extra_json = JSON.stringify(extra)
  return row
}

export function childToRow(roomKey, nodeId, child) {
  const room = normalizeRoomKey(roomKey)
  return childToRowInRoom(room, room ? room.split('/')[0] : null, nodeId, child)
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
function edgeToRowInRoom(room, edge) {
  const source = isPlainObject(edge) ? edge : {}
  let styles = null
  for (const key in source) {
    if (EDGE_CORE.has(key)) continue
    const value = source[key]
    if (value === undefined) continue
    if (!styles) styles = {}
    styles[key] = value
  }
  return {
    id: String(source.id ?? ''),
    room_id: room,
    source_id: String(source.source ?? ''),
    target_id: String(source.target ?? ''),
    relation: source.relation == null ? null : String(source.relation),
    relation_label: source.relationLabel == null ? null : String(source.relationLabel),
    weight: source.weight == null ? null : String(source.weight),
    styles_json: styles ? JSON.stringify(styles) : null,
    created_at: now(),
  }
}
export function edgeToRow(roomKey, edge) {
  return edgeToRowInRoom(normalizeRoomKey(roomKey), edge)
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

const NODE_DIFF_COLUMNS = [
  'scope', 'node_id', 'room_id', 'kb_id', 'name', 'kind', 'position_x', 'position_y',
  'width', 'height', 'width_mode', 'height_mode', 'style_json', 'template_id', 'emojis_json',
  'tree_order', 'primary_document_id', 'group_id', 'container_json', 'linked_documents_json', 'extra_json',
]
const EDGE_DIFF_COLUMNS = ['id', 'room_id', 'source_id', 'target_id', 'relation', 'relation_label', 'weight', 'styles_json']

function sameRowColumns(previous, next, columns) {
  for (const column of columns) {
    if (previous[column] !== next[column]) return false
  }
  return true
}

const GRAPH_META_KNOWN_KEYS = new Set([
  'children', 'edges', 'zoom', 'pan', 'grid', 'groups', 'version', 'tmSummary',
  // 增量保存载荷字段：只描述变更，不能被当成未知字段写进 extra_json。
  'patch', 'removedChildren', 'changedEdges', 'removedEdgeIds', 'baseChildCount', 'baseEdgeCount', 'childCount',
])
const NODE_DIFF_SELECT = NODE_DIFF_COLUMNS.concat(['deleted_at']).join(', ')
const EDGE_DIFF_SELECT = EDGE_DIFF_COLUMNS.join(', ')
const ROOM_VIEWPORT_UPSERT_SQL = `INSERT INTO rooms (room_key, zoom, pan_x, pan_y, updated_at)
  VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(room_key) DO UPDATE SET zoom=excluded.zoom, pan_x=excluded.pan_x, pan_y=excluded.pan_y,
    updated_at=excluded.updated_at`
const ROOM_META_UPSERT_SQL = `INSERT INTO rooms (room_key, zoom, pan_x, pan_y, grid_json, groups_json, extra_json, tm_child_count, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(room_key) DO UPDATE SET zoom=excluded.zoom, pan_x=excluded.pan_x, pan_y=excluded.pan_y,
    grid_json=excluded.grid_json, groups_json=excluded.groups_json, extra_json=excluded.extra_json,
    tm_child_count=excluded.tm_child_count, updated_at=excluded.updated_at`
const EDGE_INSERT_SQL = `INSERT OR REPLACE INTO edges (
  id, room_id, source_id, target_id, relation, relation_label, weight, styles_json, created_at
) VALUES (@id, @room_id, @source_id, @target_id, @relation, @relation_label, @weight, @styles_json, @created_at)`
// 边增量 upsert：已有 id 走 DO UPDATE（保留原 rowid 与 created_at，读回顺序不漂移），新 id 按输入顺序追加到末尾。
const EDGE_PATCH_UPSERT_SQL = `INSERT INTO edges (
  id, room_id, source_id, target_id, relation, relation_label, weight, styles_json, created_at
) VALUES (@id, @room_id, @source_id, @target_id, @relation, @relation_label, @weight, @styles_json, @created_at)
ON CONFLICT(id) DO UPDATE SET room_id=excluded.room_id, source_id=excluded.source_id, target_id=excluded.target_id,
  relation=excluded.relation, relation_label=excluded.relation_label, weight=excluded.weight, styles_json=excluded.styles_json`

/** 增量补丁写盘：只触碰变化节点、删除节点与（有变化时的）边表，基线不符则抛错回退全量。 */
function writeGraphMetaPatch(database, room, kbId, meta, extra, hasExtra) {
  const run = () => {
    // 基线校验：房间节点/边数量必须与渲染层快照一致，否则补丁可能落在被其他入口改过的数据上。
    if (typeof meta.baseChildCount === 'number') {
      const live = database.prepare('SELECT COUNT(*) AS count FROM nodes WHERE room_id = ? AND deleted_at IS NULL').get(room)
      if (Number(live?.count ?? 0) !== meta.baseChildCount) {
        throw new Error('增量保存基线不一致：房间节点数已变化')
      }
    }
    const hasEdges = Array.isArray(meta.edges)
    if (!hasEdges && typeof meta.baseEdgeCount === 'number') {
      const live = database.prepare('SELECT COUNT(*) AS count FROM edges WHERE room_id = ?').get(room)
      if (Number(live?.count ?? 0) !== meta.baseEdgeCount) {
        throw new Error('增量保存基线不一致：房间边数已变化')
      }
    }
    const patchChildren = isPlainObject(meta.children) ? meta.children : {}
    const changedEntries = Object.entries(patchChildren)
    /** @type {string[]} */
    const removedIds = []
    if (Array.isArray(meta.removedChildren)) {
      for (const id of meta.removedChildren) {
        if (typeof id === 'string' && id) removedIds.push(id)
      }
    }
    // 旧 scope 映射：变化节点冻结已有 scope（与全量写同口径），删除节点按旧 scope 软删。
    /** @type {Map<string, string>} */
    const scopeByNodeId = new Map()
    if (changedEntries.length > 0 || removedIds.length > 0) {
      const lookup = new Set()
      for (const [id] of changedEntries) lookup.add(String(id))
      for (const id of removedIds) lookup.add(id)
      const ids = Array.from(lookup)
      const placeholders = ids.map(() => '?').join(', ')
      const rows = database.prepare(`SELECT node_id, scope FROM nodes WHERE room_id = ? AND node_id IN (${placeholders})`).all(room, ...ids)
      for (const row of rows) {
        if (!scopeByNodeId.has(row.node_id)) scopeByNodeId.set(row.node_id, row.scope)
      }
    }
    if (changedEntries.length > 0) {
      const upsertNode = database.prepare(NODE_UPSERT_SQL)
      for (const [id, child] of changedEntries) {
        const row = childToRowInRoom(room, kbId, id, child)
        const frozenScope = scopeByNodeId.get(row.node_id)
        if (frozenScope) row.scope = frozenScope
        upsertNode.run(row)
      }
    }
    if (removedIds.length > 0) {
      const softDelete = database.prepare('UPDATE nodes SET deleted_at = ?, updated_at = ? WHERE scope = ? AND deleted_at IS NULL')
      const stamp = now()
      for (const id of removedIds) {
        softDelete.run(stamp, stamp, scopeByNodeId.get(id) || scopeOf(room, id))
      }
    }
    if (hasEdges) {
      // 边有变化：整段替换（与全量写语义一致，保持数组顺序与 rowid 顺序）。
      database.prepare('DELETE FROM edges WHERE room_id = ?').run(room)
      const insertEdge = database.prepare(EDGE_INSERT_SQL)
      for (const edge of meta.edges) {
        const row = edgeToRowInRoom(room, edge)
        if (row.id) insertEdge.run(row)
      }
    } else {
      // 边增量：按 id 删除 + 按 id 原地更新/尾部追加，读回 rowid 顺序与渲染层数组一致。
      const removedEdgeIds = Array.isArray(meta.removedEdgeIds) ? meta.removedEdgeIds : []
      if (removedEdgeIds.length > 0) {
        const removeEdge = database.prepare('DELETE FROM edges WHERE id = ? AND room_id = ?')
        for (const id of removedEdgeIds) {
          if (typeof id === 'string' && id) removeEdge.run(id, room)
        }
      }
      const changedEdges = Array.isArray(meta.changedEdges) ? meta.changedEdges : []
      if (changedEdges.length > 0) {
        const upsertEdge = database.prepare(EDGE_PATCH_UPSERT_SQL)
        for (const edge of changedEdges) {
          const row = edgeToRowInRoom(room, edge)
          if (row.id) upsertEdge.run(row)
        }
      }
    }
    let childCount
    if (typeof meta.childCount === 'number' && Number.isFinite(meta.childCount)) {
      childCount = meta.childCount
    } else {
      childCount = Number(database.prepare('SELECT COUNT(*) AS count FROM nodes WHERE room_id = ? AND deleted_at IS NULL').get(room)?.count ?? 0)
    }
    database.prepare(ROOM_META_UPSERT_SQL)
      .run(room, meta.zoom ?? null, meta.pan?.x ?? null, meta.pan?.y ?? null,
        jsonString(meta.grid), jsonString(meta.groups), hasExtra ? JSON.stringify(extra) : null,
        childCount, now())
  }
  return run
}

/** 写房间逻辑图：单事务差量写盘（未变化的节点/边不产生写放大），替代全量重写。 */
export function writeGraphMeta(database, roomKey, meta, conn) {
  const room = normalizeRoomKey(roomKey)
  requireObject(meta, '图元数据')
  const extra = {}
  for (const [key, value] of Object.entries(meta)) {
    if (!GRAPH_META_KNOWN_KEYS.has(key) && value !== undefined) extra[key] = value
  }
  const hasExtra = Object.keys(extra).length > 0
  // 仅视口变更（缩放结束）的轻量载荷：{ zoom, pan }。只更新 rooms 的视口列，
  // 不触碰节点/边/组/格子，避免为一次缩放回传并差量比对整张图。
  const isPatch = meta.patch === true
  const viewportOnly = !isPatch && meta.children === undefined && meta.edges === undefined
    && meta.changedEdges === undefined && meta.removedEdgeIds === undefined
    && meta.grid === undefined && meta.groups === undefined
    && meta.version === undefined && meta.tmSummary === undefined && !hasExtra
  if (viewportOnly) {
    return database.prepare(ROOM_VIEWPORT_UPSERT_SQL)
      .run(room, meta.zoom ?? null, meta.pan?.x ?? null, meta.pan?.y ?? null, now())
  }
  const kbId = room ? room.split('/')[0] : null
  if (isPatch) {
    const runPatch = writeGraphMetaPatch(database, room, kbId, meta, extra, hasExtra)
    return conn?.transaction ? conn.transaction(runPatch) : runPatch()
  }
  const children = isPlainObject(meta.children) ? meta.children : {}
  const edges = Array.isArray(meta.edges) ? meta.edges : []
  const run = () => {
    const upsertNode = database.prepare(NODE_UPSERT_SQL)
    // assetScope 冻结：房间内已有同 id 的节点（例如从别的房间移入）必须复用旧 scope，
    // 绝不按新房间键重算，否则已上云的 COS 对象全部失配。
    // 一次预读整间房的行同时承担「旧 scope 映射」与「差量比对」，把 N 次 SELECT 降为 1 次。
    // 只取差量比对与 scope 映射需要的列，跳过 created_at / updated_at 等无关大列。
    const existingNodes = database.prepare(`SELECT ${NODE_DIFF_SELECT} FROM nodes WHERE room_id = ?`).all(room)
    /** @type {Map<string, any>} */
    const existingByNodeId = new Map()
    /** @type {Map<string, any>} */
    const rowByScope = new Map()
    for (const row of existingNodes) {
      if (!existingByNodeId.has(row.node_id)) existingByNodeId.set(row.node_id, row)
      rowByScope.set(row.scope, row)
    }
    const wantedScopes = new Set()
    for (const [id, child] of Object.entries(children)) {
      const row = childToRowInRoom(room, kbId, id, child)
      const existing = existingByNodeId.get(row.node_id)
      if (existing?.scope) row.scope = existing.scope
      wantedScopes.add(row.scope)
      const previous = rowByScope.get(row.scope)
      // 未变化且未软删的节点跳过 UPSERT：避免每次保存都重写全部行。
      if (previous && previous.deleted_at == null && sameRowColumns(previous, row, NODE_DIFF_COLUMNS)) continue
      upsertNode.run(row)
    }
    const drop = database.prepare('UPDATE nodes SET deleted_at = ?, updated_at = ? WHERE scope = ?')
    for (const row of existingNodes) {
      if (row.deleted_at == null && !wantedScopes.has(row.scope)) drop.run(now(), now(), row.scope)
    }
    const nextEdges = []
    for (const edge of edges) {
      const row = edgeToRowInRoom(room, edge)
      if (row.id) nextEdges.push(row)
    }
    // 边差量：全部边字段一致时整段跳过（原实现每次全删全插，且重写 created_at 与 rowid 顺序）。
    const existingEdges = database.prepare(`SELECT ${EDGE_DIFF_SELECT} FROM edges WHERE room_id = ? ORDER BY rowid`).all(room)
    const edgesUnchanged = existingEdges.length === nextEdges.length && existingEdges.every(
      (row, index) => sameRowColumns(row, nextEdges[index], EDGE_DIFF_COLUMNS),
    )
    if (!edgesUnchanged) {
      database.prepare('DELETE FROM edges WHERE room_id = ?').run(room)
      const insertEdge = database.prepare(EDGE_INSERT_SQL)
      for (const row of nextEdges) insertEdge.run(row)
    }
    database.prepare(ROOM_META_UPSERT_SQL)
      .run(room, meta.zoom ?? null, meta.pan?.x ?? null, meta.pan?.y ?? null,
        jsonString(meta.grid), jsonString(meta.groups), hasExtra ? JSON.stringify(extra) : null,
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
export function indexDocumentContent(database, docRow, parsedContent) {
  // 正文只解析一次：写盘方已持有解析后的对象时直接传入，避免 3 次全树 parse。
  let parsed = parsedContent
  if (parsed === undefined) {
    try { parsed = JSON.parse(docRow.content_json || 'null') } catch { parsed = null }
  }
  reindexDocument(database, {
    id: docRow.id,
    scope: docRow.scope,
    title: docRow.title,
    content_json: docRow.content_json,
  }, parsed)
  database.prepare('DELETE FROM doc_links WHERE src_doc_id = ?').run(docRow.id)
  const targets = collectLinkTargets(parsed)
  const insert = database.prepare("INSERT OR IGNORE INTO doc_links(src_doc_id, dst_doc_id, kind) VALUES (?, ?, 'inline')")
  for (const target of targets) insert.run(docRow.id, target)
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
