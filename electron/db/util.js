/**
 * SQLite 仓储层通用工具：行 ↔ 业务 DTO 的唯一转换口径（v3 纯 ID 模型）。
 *
 *  - nodes 以 `id`（沿用旧 node_id，如 card-…）为主键；`room_id` / `kb_id` 为真外键；
 *  - rooms 以 `id`（room_<uuid>）为主键，层级由 `parent_node_id → nodes.id` 表达；
 *  - 附件 / 卡片资源走 `attachment_refs(node_id, ref, blob_key)` / `card_assets(node_id, rel, blob_key)`，
 *    `blob_key` 是不透明 COS key，不再由作用域路径拼接；
 *  - 业务 DTO（children / edges / meta）形状保持与旧渲染层一致，字段白名单集中在本文件。
 */
import { createHash, randomUUID } from 'node:crypto'
import { syncDocumentFts, PLAIN_TEXT_KEYS } from './schema.js'
import { resolveRoomIdByRef, createLogicalCardPathResolver, lastSegment } from './room-ids.js'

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

export function safeSegment(name) {
  // eslint-disable-next-line no-control-regex -- 安全校验：有意过滤控制字符
  const s = String(name || '').trim().replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').replace(/[. ]+$/g, '')
  return (!s || s === '.' || s === '..') ? 'untitled' : s.slice(0, 80)
}
export function safeFileName(name) {
  const s = safeSegment(String(name ?? '').replace(/[/\\]/g, '_'))
  return s.length > 180 ? s.slice(0, 180) : s
}

/** 节点 DTO 字段白名单：内部键 → 列名。 */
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
 * 过渡期 DTO 适配：渲染层给的是 `{docId, cardRef, title}`（cardRef 为逻辑路径串），
 * 库内按设计只存 `{docId, refNodeId, title}`（末段即全局唯一节点 id）。
 * 读回时 `readGraphMeta` 用当前层级把 refNodeId 合成为 cardRef，见下方 `linkedDocumentsToDto`。
 */
function linkedDocumentsToStorage(value) {
  if (!Array.isArray(value)) return value
  return value.map((item) => {
    if (!isPlainObject(item)) return item
    const { cardRef, refNodeId, ...rest } = item
    const nodeId = typeof refNodeId === 'string' && refNodeId ? refNodeId
      : (typeof cardRef === 'string' && cardRef ? lastSegment(cardRef) : '')
    return nodeId ? { ...rest, refNodeId: nodeId } : rest
  })
}
function linkedDocumentsToDto(value, resolveCardPath) {
  if (!Array.isArray(value)) return value
  return value.map((item) => {
    if (!isPlainObject(item) || typeof item.refNodeId !== 'string') return item
    const { refNodeId, ...rest } = item
    const cardRef = resolveCardPath(refNodeId)
    return cardRef ? { ...rest, cardRef } : rest
  })
}

/**
 * 行构造：节点 id / 所在房间 roomId / 知识库 kbId 由调用方预先解析好。
 * 字段语义与旧版「初始化默认行 + 遍历 source 覆盖」完全一致。
 *
 * assetScope 冻结：NODE_UPSERT_SQL 不含 legacy_scope 列，已有行（旧档 existing?.scope /
 * existing.scope 口径）的审计值永不被重算；新行只写 NULL。path-v1 规则不漂移。
 */
function childToRowInRoom(roomId, kbId, nodeId, child) {
  const source = isPlainObject(child) ? child : {}
  const created = now()
  /** @type {Record<string, any>} */
  const row = {
    id: String(nodeId),
    room_id: roomId,
    kb_id: kbId,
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
    linked_documents_json: jsonString(linkedDocumentsToStorage(source.linkedDocuments)),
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

export function rowToChild(row) {
  if (!row) return undefined
  const child = { name: row.name ?? row.id }
  for (const [key, column] of Object.entries(NODE_COLUMNS)) {
    if (key === 'name') continue
    const value = row[column]
    if (value == null) continue
    const decoded = NODE_JSON_COLUMNS.has(column) ? jsonParse(value, undefined)
      : (typeof value === 'string' && (value.startsWith('[') || value.startsWith('{'))) ? jsonParse(value, value) : value
    // 旧档语义：没有关联时字段不存在，而不是空数组（右栏/GUI 都按 undefined 判定）。
    if (key === 'linkedDocuments' && Array.isArray(decoded) && !decoded.length) continue
    child[key] = decoded
  }
  const extra = jsonParse(row.extra_json, {})
  if (isPlainObject(extra)) Object.assign(child, extra)
  return child
}

const EDGE_CORE = new Set(['id', 'source', 'target', 'relation', 'relationLabel', 'weight'])
function edgeToRowInRoom(roomId, edge) {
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
    room_id: roomId,
    source_id: String(source.source ?? ''),
    target_id: String(source.target ?? ''),
    relation: source.relation == null ? null : String(source.relation),
    relation_label: source.relationLabel == null ? null : String(source.relationLabel),
    weight: source.weight == null ? null : String(source.weight),
    styles_json: styles ? JSON.stringify(styles) : null,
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
  id, room_id, kb_id, name, kind, position_x, position_y, width, height,
  width_mode, height_mode, style_json, template_id, emojis_json, tree_order,
  primary_document_id, group_id, container_json, linked_documents_json, extra_json,
  created_at, updated_at, deleted_at
) VALUES (
  @id, @room_id, @kb_id, @name, @kind, @position_x, @position_y, @width, @height,
  @width_mode, @height_mode, @style_json, @template_id, @emojis_json, @tree_order,
  @primary_document_id, @group_id, @container_json, @linked_documents_json, @extra_json,
  @created_at, @updated_at, @deleted_at
) ON CONFLICT(id) DO UPDATE SET
  room_id=excluded.room_id, kb_id=excluded.kb_id,
  name=excluded.name, kind=excluded.kind, position_x=excluded.position_x, position_y=excluded.position_y,
  width=excluded.width, height=excluded.height, width_mode=excluded.width_mode, height_mode=excluded.height_mode,
  style_json=excluded.style_json, template_id=excluded.template_id, emojis_json=excluded.emojis_json,
  tree_order=excluded.tree_order, primary_document_id=excluded.primary_document_id,
  group_id=excluded.group_id, container_json=excluded.container_json,
  linked_documents_json=excluded.linked_documents_json, extra_json=excluded.extra_json,
  updated_at=excluded.updated_at, deleted_at=NULL`

/**
 * 解析房间参数：优先当作 room id；否则按过渡期逻辑路径解析（读路径不创建）。
 * 兼容旧调用（db-gui-fs / 验证脚本）仍以逻辑路径传入房间键。
 */
function resolveRoomForRead(database, roomRef) {
  const raw = String(roomRef ?? '').trim()
  if (!raw) return null
  if (database.prepare('SELECT 1 FROM rooms WHERE id = ?').get(raw)) return raw
  return resolveRoomIdByRef(database, raw, { create: false })
}
function resolveRoomForWrite(database, roomRef) {
  const raw = String(roomRef ?? '').trim()
  if (!raw) throw new Error('房间引用不能为空')
  if (database.prepare('SELECT 1 FROM rooms WHERE id = ?').get(raw)) return raw
  const resolved = resolveRoomIdByRef(database, raw, { create: true })
  if (!resolved) throw new Error(`房间不存在或无法解析: ${roomRef}`)
  return resolved
}

// 读侧列投影：只取 rowToChild / rowToEdge / 房间元数据真正消费的列（不拉 created_at 等无关列）。
const ROOM_READ_COLUMNS = 'id, zoom, pan_x, pan_y, grid_json, groups_json, extra_json'
const NODE_READ_COLUMNS = 'id, name, kind, position_x, position_y, width, height, width_mode, height_mode, style_json, template_id, emojis_json, linked_documents_json, tree_order, primary_document_id, group_id, container_json, extra_json'
const EDGE_READ_COLUMNS = 'id, source_id, target_id, relation, relation_label, weight, styles_json'

/** 读房间逻辑图：一次 SQL 组装（纯 ID 查询）。 */
export function readGraphMeta(database, roomRef) {
  const roomId = resolveRoomForRead(database, roomRef)
  const empty = { children: {}, edges: [] }
  if (!roomId) return empty
  const roomRow = database.prepare(`SELECT ${ROOM_READ_COLUMNS} FROM rooms WHERE id = ?`).get(roomId)
  // 单次读取内共用的路径解析器：同一关联目标 / 祖先链只查一次库，消除 linkedDocuments 逐条上溯的 N+1。
  const resolveCardPath = createLogicalCardPathResolver(database)
  const children = {}
  for (const row of database.prepare(`SELECT ${NODE_READ_COLUMNS} FROM nodes WHERE room_id = ? AND deleted_at IS NULL`).all(roomId)) {
    const child = rowToChild(row)
    if (!child) continue
    if (Array.isArray(child.linkedDocuments)) child.linkedDocuments = linkedDocumentsToDto(child.linkedDocuments, resolveCardPath)
    children[row.id] = child
  }
  const edges = database.prepare(`SELECT ${EDGE_READ_COLUMNS} FROM edges WHERE room_id = ? ORDER BY rowid`).all(roomId).map(rowToEdge)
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
  'id', 'room_id', 'kb_id', 'name', 'kind', 'position_x', 'position_y',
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
const ROOM_VIEWPORT_UPSERT_SQL = `UPDATE rooms SET zoom = ?, pan_x = ?, pan_y = ?, updated_at = ? WHERE id = ?`
const ROOM_META_UPDATE_SQL = `UPDATE rooms SET zoom = ?, pan_x = ?, pan_y = ?, grid_json = ?, groups_json = ?, extra_json = ?, updated_at = ? WHERE id = ?`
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
function writeGraphMetaPatch(database, roomId, kbId, meta, extra, hasExtra) {
  const run = () => {
    // 基线校验：房间节点/边数量必须与渲染层快照一致，否则补丁可能落在被其他入口改过的数据上。
    if (typeof meta.baseChildCount === 'number') {
      const live = database.prepare('SELECT COUNT(*) AS count FROM nodes WHERE room_id = ? AND deleted_at IS NULL').get(roomId)
      if (Number(live?.count ?? 0) !== meta.baseChildCount) {
        throw new Error('增量保存基线不一致：房间节点数已变化')
      }
    }
    const hasEdges = Array.isArray(meta.edges)
    if (!hasEdges && typeof meta.baseEdgeCount === 'number') {
      const live = database.prepare('SELECT COUNT(*) AS count FROM edges WHERE room_id = ?').get(roomId)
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
    if (changedEntries.length > 0) {
      const upsertNode = database.prepare(NODE_UPSERT_SQL)
      for (const [id, child] of changedEntries) {
        const row = childToRowInRoom(roomId, kbId, id, child)
        // 跨房间移入的已有节点保留原 created_at，只更新内容列。
        const previous = database.prepare('SELECT created_at FROM nodes WHERE id = ?').get(row.id)
        if (previous?.created_at != null) row.created_at = previous.created_at
        upsertNode.run(row)
      }
    }
    if (removedIds.length > 0) {
      const softDelete = database.prepare('UPDATE nodes SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL')
      const stamp = now()
      for (const id of removedIds) softDelete.run(stamp, stamp, id)
    }
    if (hasEdges) {
      // 边有变化：整段替换（与全量写语义一致，保持数组顺序与 rowid 顺序）。
      database.prepare('DELETE FROM edges WHERE room_id = ?').run(roomId)
      const insertEdge = database.prepare(EDGE_INSERT_SQL)
      for (const edge of meta.edges) {
        const row = edgeToRowInRoom(roomId, edge)
        if (row.id) insertEdge.run(row)
      }
    } else {
      // 边增量：按 id 删除 + 按 id 原地更新/尾部追加，读回 rowid 顺序与渲染层数组一致。
      const removedEdgeIds = Array.isArray(meta.removedEdgeIds) ? meta.removedEdgeIds : []
      if (removedEdgeIds.length > 0) {
        const removeEdge = database.prepare('DELETE FROM edges WHERE id = ? AND room_id = ?')
        for (const id of removedEdgeIds) {
          if (typeof id === 'string' && id) removeEdge.run(id, roomId)
        }
      }
      const changedEdges = Array.isArray(meta.changedEdges) ? meta.changedEdges : []
      if (changedEdges.length > 0) {
        const upsertEdge = database.prepare(EDGE_PATCH_UPSERT_SQL)
        for (const edge of changedEdges) {
          const row = edgeToRowInRoom(roomId, edge)
          if (row.id) upsertEdge.run(row)
        }
      }
    }
    database.prepare(ROOM_META_UPDATE_SQL)
      .run(meta.zoom ?? null, meta.pan?.x ?? null, meta.pan?.y ?? null,
        jsonString(meta.grid), jsonString(meta.groups), hasExtra ? JSON.stringify(extra) : null,
        now(), roomId)
  }
  return run
}

/** 写房间逻辑图：单事务差量写盘（未变化的节点/边不产生写放大）。roomRef 可为 room id 或逻辑路径。 */
export function writeGraphMeta(database, roomRef, meta, conn) {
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
    return conn?.transaction ? conn.transaction(() => {
      const roomId = resolveRoomForWrite(database, roomRef)
      database.prepare(ROOM_VIEWPORT_UPSERT_SQL).run(meta.zoom ?? null, meta.pan?.x ?? null, meta.pan?.y ?? null, now(), roomId)
    }) : (() => {
      const roomId = resolveRoomForWrite(database, roomRef)
      return database.prepare(ROOM_VIEWPORT_UPSERT_SQL).run(meta.zoom ?? null, meta.pan?.x ?? null, meta.pan?.y ?? null, now(), roomId)
    })()
  }
  const run = () => {
    const roomId = resolveRoomForWrite(database, roomRef)
    const roomRow = database.prepare('SELECT kb_id FROM rooms WHERE id = ?').get(roomId)
    if (!roomRow) throw new Error(`房间不存在: ${roomRef}`)
    const kbId = roomRow.kb_id
    if (isPatch) {
      writeGraphMetaPatch(database, roomId, kbId, meta, extra, hasExtra)()
      return
    }
    const children = isPlainObject(meta.children) ? meta.children : {}
    const edges = Array.isArray(meta.edges) ? meta.edges : []
    const upsertNode = database.prepare(NODE_UPSERT_SQL)
    // 一次预读整间房的行同时承担「差量比对」与「删除判定」，把 N 次 SELECT 降为 1 次。
    const existingNodes = database.prepare(`SELECT ${NODE_DIFF_SELECT} FROM nodes WHERE room_id = ?`).all(roomId)
    /** @type {Map<string, any>} */
    const existingById = new Map()
    for (const row of existingNodes) existingById.set(row.id, row)
    const wantedIds = new Set()
    for (const [id, child] of Object.entries(children)) {
      const row = childToRowInRoom(roomId, kbId, id, child)
      wantedIds.add(row.id)
      const previous = existingById.get(row.id)
      if (previous?.created_at != null) row.created_at = previous.created_at
      // 未变化且未软删的节点跳过 UPSERT：避免每次保存都重写全部行。
      if (previous && previous.deleted_at == null && sameRowColumns(previous, row, NODE_DIFF_COLUMNS)) continue
      upsertNode.run(row)
    }
    const drop = database.prepare('UPDATE nodes SET deleted_at = ?, updated_at = ? WHERE id = ?')
    for (const row of existingNodes) {
      if (row.deleted_at == null && !wantedIds.has(row.id)) drop.run(now(), now(), row.id)
    }
    const nextEdges = []
    for (const edge of edges) {
      const row = edgeToRowInRoom(roomId, edge)
      if (row.id) nextEdges.push(row)
    }
    // 边差量：全部边字段一致时整段跳过（原实现每次全删全插，且重写 created_at 与 rowid 顺序）。
    const existingEdges = database.prepare(`SELECT ${EDGE_DIFF_SELECT} FROM edges WHERE room_id = ? ORDER BY rowid`).all(roomId)
    const edgesUnchanged = existingEdges.length === nextEdges.length && existingEdges.every(
      (row, index) => sameRowColumns(row, nextEdges[index], EDGE_DIFF_COLUMNS),
    )
    if (!edgesUnchanged) {
      database.prepare('DELETE FROM edges WHERE room_id = ?').run(roomId)
      const insertEdge = database.prepare(EDGE_INSERT_SQL)
      for (const row of nextEdges) insertEdge.run(row)
    }
    database.prepare(ROOM_META_UPDATE_SQL)
      .run(meta.zoom ?? null, meta.pan?.x ?? null, meta.pan?.y ?? null,
        jsonString(meta.grid), jsonString(meta.groups), hasExtra ? JSON.stringify(extra) : null,
        now(), roomId)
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

import { DOCUMENT_EXTENSIONS, DOC_LINK_INLINE_TYPE, LINK_SCAN_MAX_DEPTH } from '../services/document-id-service.js'

export const DOC_EXTENSIONS = Object.fromEntries(
  Object.entries(DOCUMENT_EXTENSIONS).map(([type, ext]) => [type, ext.replace(/^\./, '')])
)

const sha256Hex = (text) => createHash('sha256').update(String(text ?? '')).digest('hex')
const EMPTY_LIST_HASH = sha256Hex('[]')
const PLAIN_TEXT_MAX_DEPTH = 16
const PLAIN_TEXT_MAX_CHARS = 120000

/**
 * 单次遍历同时产出 FTS 纯文本与 docLink 目标计数：
 *  - 纯文本递归口径与 schema.js collectPlainText 逐字一致（白名单键 / 数组字符串 / 深度 16 / 截断 12 万字符）；
 *  - 双链递归口径与 document-id-service collectDocumentLinkTargets 逐字一致（docLink 内联节点 / 深度 64）。
 * 原先写文档要分别遍历整篇正文两次，现在合并为一次遍历，输出完全等价。
 */
export function collectDocumentIndexSignals(parsed) {
  const parts = []
  const targets = {}
  const visit = (value, depth) => {
    if (value == null || depth > LINK_SCAN_MAX_DEPTH) return
    if (typeof value === 'string') {
      if (depth <= PLAIN_TEXT_MAX_DEPTH) parts.push(value)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1)
      return
    }
    if (typeof value !== 'object') return
    if (
      value.type === DOC_LINK_INLINE_TYPE
      && isPlainObject(value.props)
      && typeof value.props.docId === 'string'
    ) {
      const id = value.props.docId.trim()
      if (id) {
        const previous = targets[id]
        const rawTitle = value.props.title
        const title = typeof rawTitle === 'string' ? rawTitle.trim().slice(0, 200) : ''
        targets[id] = {
          count: (previous?.count ?? 0) + 1,
          title: previous?.title || title,
        }
      }
    }
    if (depth <= PLAIN_TEXT_MAX_DEPTH) {
      for (const [key, child] of Object.entries(value)) {
        if (typeof child === 'string') {
          if (PLAIN_TEXT_KEYS.has(key)) parts.push(child)
        } else if (child && typeof child === 'object') {
          visit(child, depth + 1)
        }
      }
      return
    }
    for (const child of Object.values(value)) {
      if (child && typeof child === 'object') visit(child, depth + 1)
    }
  }
  visit(parsed, 0)
  return {
    body: parts.join(' ').slice(0, PLAIN_TEXT_MAX_CHARS),
    targets,
  }
}

/** 维护 FTS 与双链派生表：doc_fts 记录 node_id（孤儿/未归属文档为空串）。 */
export function indexDocumentContent(database, docRow, parsedContent, precomputedContentHash) {
  // 正文只解析一次：写盘方已持有解析后的对象时直接传入，避免 3 次全树 parse。
  let parsed = parsedContent
  if (parsed === undefined) {
    try { parsed = JSON.parse(docRow.content_json || 'null') } catch { parsed = null }
  }
  // 单次遍历同时喂给 FTS 纯文本与 doc_links 目标计数（不再两遍全树扫描）。
  const { body, targets } = collectDocumentIndexSignals(parsed)
  // FTS 只在行指纹变化（或索引行缺失）时按 rowid 替换；纯文本/标题/节点都没变就跳过。
  syncDocumentFts(database, {
    id: docRow.id,
    node_id: docRow.node_id ?? null,
    title: docRow.title,
    content_json: docRow.content_json,
  }, parsed, body)

  // 双链：指纹把目标集合与次数一起纳入；集合/次数没变就跳过写表。
  // ref_count 物化后，反向链接查询不再需要重新解析来源文档的整篇正文。
  const docExists = database.prepare('SELECT 1 FROM documents WHERE id = ?')
  const resolved = []
  for (const [target, info] of Object.entries(targets)) {
    if (!docExists.get(target)) continue
    const count = Math.max(1, Number(info?.count) || 1)
    resolved.push({ id: target, count })
  }
  resolved.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const linksHash = resolved.length ? sha256Hex(JSON.stringify(resolved)) : EMPTY_LIST_HASH
  const state = database.prepare('SELECT links_hash FROM doc_fts_map WHERE doc_id = ?').get(docRow.id)
  if (!state || state.links_hash !== linksHash) {
    database.prepare('DELETE FROM doc_links WHERE src_doc_id = ?').run(docRow.id)
    const insert = database.prepare("INSERT OR IGNORE INTO doc_links(src_doc_id, dst_doc_id, kind, ref_count) VALUES (?, ?, 'inline', ?)")
    for (const item of resolved) insert.run(docRow.id, item.id, item.count)
  }
  database.prepare('UPDATE doc_fts_map SET content_hash = ?, links_hash = ? WHERE doc_id = ?')
    .run(
      precomputedContentHash ?? sha256Hex(typeof docRow.content_json === 'string' ? docRow.content_json : ''),
      linksHash,
      docRow.id,
    )
}
