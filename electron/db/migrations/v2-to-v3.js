/**
 * v2（路径串键）→ v3（纯 ID）数据迁移：单事务、可重复校验、失败整体回滚。
 *
 * 设计真源：docs/design/db-v3-pure-id.md §6。
 * 调用约束：必须独占连接且不在事务中调用（函数自己管理 BEGIN/COMMIT 与 foreign_keys 开关）。
 * 红线：不改任何 COS blob_key；文档正文（content_json / content_bytes）原样复制；
 *       legacy_* 列只写不读，保留一版供核对与兜底。
 */
import { randomUUID } from 'node:crypto'
import { SCHEMA_V3_STATEMENTS } from '../schema-v3.js'

const V2_CORE_TABLES = ['doc_fts', 'doc_links', 'attachment_refs', 'documents', 'edges', 'nodes', 'rooms', 'kbs', 'trash_items']

/**
 * @param {any} value
 * @param {any} fallback
 */
function parseJson(value, fallback = null) {
  if (value == null || value === '') return fallback
  if (typeof value === 'object') return value
  try { return JSON.parse(String(value)) } catch { return fallback }
}

/** 与 scripts/preflight-db-v3.mjs、设计文档 §6.3 同口径的「有视图设置」判定。 */
/** @param {any} row */
function hasRoomSettings(row) {
  if (!row) return false
  if (row.zoom != null || row.pan_x != null || row.pan_y != null) return true
  if (parseJson(row.grid_json, null) != null) return true
  const groups = parseJson(row.groups_json, null)
  if (groups && typeof groups === 'object' && Object.keys(groups).length > 0) return true
  const extra = parseJson(row.extra_json, null)
  return Boolean(extra) && typeof extra === 'object' && Object.keys(extra).length > 0
}

/** @param {any} raw @param {string} kind */
function jsonSettingUsable(raw, kind) {
  const parsed = parseJson(raw, null)
  if (parsed == null) return false
  if (kind === 'grid') return true
  return typeof parsed === 'object' ? Object.keys(parsed || {}).length > 0 : true
}

/** 同 owner 多子房间行归并：有 live 节点优先 → live 多 → 有设置 → updated_at 新 → room_key 字典序小。 */
/** @param {any[]} rows @returns {any} */
function pickRoomWinner(rows) {
  const score = (/** @type {any} */ row) => [
    row.liveNodes > 0 ? 1 : 0, row.liveNodes, row.hasSettings ? 1 : 0, row.updatedAt,
  ]
  return rows.reduce((/** @type {any} */ best, /** @type {any} */ row) => {
    const a = score(row)
    const b = score(best)
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return a[i] > b[i] ? row : best
    }
    return row.roomKey < best.roomKey ? row : best
  })
}

/** 胜出行为准，败出行按 updated_at DESC 回填胜出行里为空/无效的视图字段。 */
/** @param {any} winnerRow @param {any[]} others */
function mergeRoomSettings(winnerRow, others) {
  const merged = {
    zoom: winnerRow.zoom ?? null,
    pan_x: winnerRow.pan_x ?? null,
    pan_y: winnerRow.pan_y ?? null,
    grid_json: jsonSettingUsable(winnerRow.grid_json, 'grid') ? winnerRow.grid_json : null,
    groups_json: jsonSettingUsable(winnerRow.groups_json, 'groups') ? winnerRow.groups_json : null,
    extra_json: jsonSettingUsable(winnerRow.extra_json, 'extra') ? winnerRow.extra_json : null,
  }
  for (const row of others) {
    if (merged.zoom == null && row.zoom != null) merged.zoom = row.zoom
    if (merged.pan_x == null && row.pan_x != null) merged.pan_x = row.pan_x
    if (merged.pan_y == null && row.pan_y != null) merged.pan_y = row.pan_y
    if (merged.grid_json == null && jsonSettingUsable(row.grid_json, 'grid')) merged.grid_json = row.grid_json
    if (merged.groups_json == null && jsonSettingUsable(row.groups_json, 'groups')) merged.groups_json = row.groups_json
    if (merged.extra_json == null && jsonSettingUsable(row.extra_json, 'extra')) merged.extra_json = row.extra_json
  }
  return merged
}

/**
 * @param {any} database node:sqlite DatabaseSync
 * @returns {Record<string, any>} 迁移统计（供 CLI / 门禁断言）
 */
export function migrateV2ToV3(database) {
  if (database.isTransaction) throw new Error('migrateV2ToV3 不能在已有事务中调用')
  /** @type {(sql: string, ...params: any[]) => any[]} */
  const all = (sql, ...params) => database.prepare(sql).all(...params)
  /** @type {(sql: string, ...params: any[]) => any} */
  const get = (sql, ...params) => database.prepare(sql).get(...params)
  const tableExists = (/** @type {string} */ name) => Boolean(
    get("SELECT 1 AS ok FROM sqlite_master WHERE type IN ('table','view') AND name = ?", name),
  )

  const version = Number(get("SELECT value FROM meta WHERE key = 'schema_version'")?.value ?? 0)
  if (version !== 2) throw new Error(`migrateV2ToV3 需要 schema_version = 2（当前 ${version}）`)

  const metaBefore = Object.fromEntries(all('SELECT key, value FROM meta').map((/** @type {any} */ row) => [row.key, row.value]))
  const oldKbs = all('SELECT * FROM kbs ORDER BY sort_order, id')
  const oldRooms = all('SELECT * FROM rooms')
  const oldNodes = all('SELECT * FROM nodes')
  const oldEdges = all('SELECT * FROM edges ORDER BY rowid')
  const oldDocuments = all('SELECT * FROM documents ORDER BY rowid')
  const docIds = new Set(oldDocuments.map((/** @type {any} */ doc) => doc.id))
  const oldAttachments = all('SELECT * FROM attachment_refs ORDER BY rowid')
  const oldTrash = all('SELECT * FROM trash_items ORDER BY rowid')
  const oldDocLinks = tableExists('doc_links') ? all('SELECT * FROM doc_links') : []
  const oldDocFts = tableExists('doc_fts') ? all('SELECT doc_id, scope, title, body FROM doc_fts') : []
  const oldProposals = tableExists('ai_patch_proposals') ? all('SELECT * FROM ai_patch_proposals') : null

  const now = Date.now()
  const stats = {
    kbs: 0,
    rooms: { old: oldRooms.length, kept: 0, dropped: 0, mergedGroups: 0, mergedRows: 0, roots: 0, synthesized: 0, fallbackRoot: 0 },
    nodes: oldNodes.length,
    edges: { kept: 0, dropped: 0 },
    documents: { total: oldDocuments.length, orphaned: 0, reparented: 0 },
    attachments: { kept: 0, orphaned: 0 },
    trash: { total: oldTrash.length, nestEdgesDropped: 0 },
    docFts: 0,
    docLinks: 0,
    proposals: { total: oldProposals?.length ?? 0, expired: 0 },
  }

  // ---------- 索引：旧键 → 节点 ----------
  /** @type {Map<string, any>} */
  const nodeById = new Map()
  /** @type {Map<string, any>} */
  const nodeByScope = new Map()
  for (const node of oldNodes) {
    if (!node.node_id) throw new Error(`nodes.node_id 为空（scope=${node.scope}）`)
    if (nodeById.has(node.node_id)) throw new Error(`nodes.node_id 重复: ${node.node_id}`)
    nodeById.set(node.node_id, node)
    nodeByScope.set(node.scope, node)
  }
  const resolveScopeToNodeId = (/** @type {any} */ scope) => nodeByScope.get(String(scope ?? ''))?.node_id ?? ''

  // ---------- kbs ----------
  /** @type {Map<string, string>} */
  const kbMap = new Map()
  for (const kb of oldKbs) {
    kbMap.set(String(kb.id), `kb_${randomUUID()}`)
    stats.kbs += 1
  }

  // ---------- rooms ----------
  const roomByKey = new Map(oldRooms.map((/** @type {any} */ row) => [row.room_key, row]))
  /** @type {Map<string, number>} */
  const liveNodesByRoom = new Map()
  for (const node of oldNodes) {
    if (node.deleted_at == null) liveNodesByRoom.set(node.room_id, (liveNodesByRoom.get(node.room_id) || 0) + 1)
  }
  // 被引用的旧房间键（含已删节点 / 边 / 回收站载荷 / 备份指针）：这些键对应的空占位行不能直接丢弃。
  /** @type {Set<string>} */
  const referencedRoomKeys = new Set()
  for (const node of oldNodes) referencedRoomKeys.add(node.room_id)
  for (const edge of oldEdges) referencedRoomKeys.add(edge.room_id)
  for (const item of oldTrash) {
    const payload = parseJson(item.payload_json, null)
    if (!payload || typeof payload !== 'object') continue
    if (typeof payload.parentRoom === 'string' && payload.parentRoom) referencedRoomKeys.add(payload.parentRoom)
    for (const entry of Array.isArray(payload.nestEdges) ? payload.nestEdges : []) {
      if (entry && typeof entry.room === 'string' && entry.room) referencedRoomKeys.add(entry.room)
    }
  }
  if (typeof metaBefore.last_backup_room === 'string' && metaBefore.last_backup_room) {
    referencedRoomKeys.add(metaBefore.last_backup_room)
  }

  /** @type {Map<string, string>} 旧 room_key → 新 room id */
  const roomMap = new Map()
  /** @type {any[]} */
  const newRooms = []

  // 根房间：每 KB 恰一行。
  for (const kb of oldKbs) {
    const oldKey = String(kb.id)
    const oldRoom = roomByKey.get(oldKey)
    const id = `room_${randomUUID()}`
    roomMap.set(oldKey, id)
    const stamp = Number(oldRoom?.updated_at) || Number(kb.created_at) || now
    newRooms.push({
      id, kb_id: kbMap.get(oldKey), parent_node_id: null,
      zoom: oldRoom?.zoom ?? null, pan_x: oldRoom?.pan_x ?? null, pan_y: oldRoom?.pan_y ?? null,
      grid_json: oldRoom?.grid_json ?? null, groups_json: oldRoom?.groups_json ?? null,
      extra_json: oldRoom?.extra_json ?? null,
      created_at: stamp, updated_at: stamp, legacy_room_key: oldKey,
    })
    stats.rooms.roots += 1
  }

  // 子房间：按末段 owner 分组，同 owner 多行归并。
  /** @type {Map<string, any[]>} */
  const childGroups = new Map()
  for (const room of oldRooms) {
    if (!room.room_key.includes('/')) continue
    const owner = room.room_key.slice(room.room_key.lastIndexOf('/') + 1)
    let list = childGroups.get(owner)
    if (!list) { list = []; childGroups.set(owner, list) }
    list.push(room)
  }
  const kbFirstSegment = (/** @type {string} */ roomKey) => roomKey.includes('/') ? roomKey.slice(0, roomKey.indexOf('/')) : roomKey
  /** @type {Map<string, string>} owner 节点 id → 子房间 id（已建或归并后的规范房间） */
  const childRoomIdByOwner = new Map()
  for (const [owner, rows] of childGroups) {
    const ownerNode = nodeById.get(owner)
    if (!ownerNode) {
      throw new Error(`子房间无法解析 owner 节点: ${rows.map((row) => row.room_key).join(', ')}`)
    }
    let kbOld = kbMap.has(ownerNode.kb_id) ? ownerNode.kb_id : kbFirstSegment(ownerNode.room_id)
    if (!kbMap.has(kbOld)) kbOld = kbFirstSegment(ownerNode.room_id)
    if (!kbMap.has(kbOld)) throw new Error(`节点 ${owner} 无法解析所属知识库（kb_id=${ownerNode.kb_id}, room_id=${ownerNode.room_id}）`)

    const withStats = rows.map((/** @type {any} */ row) => ({
      row,
      roomKey: String(row.room_key),
      liveNodes: liveNodesByRoom.get(row.room_key) || 0,
      hasSettings: hasRoomSettings(row),
      updatedAt: Number(row.updated_at) || 0,
    }))
    const keep = withStats.some((item) => item.liveNodes > 0 || item.hasSettings || referencedRoomKeys.has(item.roomKey))
    if (!keep) {
      stats.rooms.dropped += withStats.length
      continue
    }
    const winner = pickRoomWinner(withStats)
    const others = withStats
      .filter((item) => item !== winner)
      .sort((a, b) => (b.updatedAt - a.updatedAt) || (a.roomKey < b.roomKey ? -1 : 1))
    const merged = mergeRoomSettings(winner.row, others.map((item) => item.row))
    const id = `room_${randomUUID()}`
    const updatedAt = Math.max(...withStats.map((item) => item.updatedAt), 0) || now
    newRooms.push({
      id, kb_id: kbMap.get(kbOld), parent_node_id: owner,
      ...merged,
      created_at: Math.min(...withStats.map((item) => item.updatedAt || updatedAt)),
      updated_at: updatedAt, legacy_room_key: winner.roomKey,
    })
    for (const item of withStats) roomMap.set(item.roomKey, id)
    childRoomIdByOwner.set(owner, id)
    if (withStats.length > 1) {
      stats.rooms.mergedGroups += 1
      stats.rooms.mergedRows += withStats.length - 1
      stats.rooms.dropped += withStats.length - 1
    }
  }
  stats.rooms.kept = newRooms.length

  /**
   * 旧键 → 新房间 id；缺失的 rooms 行按「末段 owner 的规范子房间」按需合成。
   * 典型场景：历史被删节点（deleted_at 非空）的 room_id 指向早已不存在的子房间键，
   * v3 仍要求 nodes.room_id 外键有效，因此按 owner 归位（与 v2 进入子房间时按需建行同语义）。
   */
  const ensureRoomId = (/** @type {string} */ oldKey) => {
    const mapped = roomMap.get(oldKey)
    if (mapped) return mapped
    if (!oldKey.includes('/')) return null
    const owner = oldKey.slice(oldKey.lastIndexOf('/') + 1)
    const existing = childRoomIdByOwner.get(owner)
    if (existing) return existing
    const ownerNode = nodeById.get(owner)
    if (!ownerNode) return null
    let kbOld = kbMap.has(ownerNode.kb_id) ? ownerNode.kb_id : kbFirstSegment(ownerNode.room_id)
    if (!kbMap.has(kbOld)) return null
    const id = `room_${randomUUID()}`
    newRooms.push({
      id, kb_id: kbMap.get(kbOld), parent_node_id: owner,
      zoom: null, pan_x: null, pan_y: null, grid_json: null, groups_json: null, extra_json: null,
      created_at: now, updated_at: now, legacy_room_key: oldKey,
    })
    roomMap.set(oldKey, id)
    childRoomIdByOwner.set(owner, id)
    stats.rooms.synthesized += 1
    return id
  }

  const lookupRoomId = (/** @type {string} */ oldKey) => {
    const mapped = roomMap.get(oldKey)
    if (mapped) return mapped
    const owner = oldKey.includes('/') ? oldKey.slice(oldKey.lastIndexOf('/') + 1) : ''
    return (owner && childRoomIdByOwner.get(owner)) || null
  }

  // ---------- 节点：room_id / kb_id 映射 + linked_documents 改写 ----------
  /** @type {any[]} */
  const newNodes = []
  const newDocNodeIdByOldScope = new Map()
  /** @type {Map<string, string>} */
  const newDocNodeIdByDocId = new Map()
  /** @type {Map<string, string>} */
  const nodeScopeByNodeId = new Map()
  for (const node of oldNodes) {
    let roomId = ensureRoomId(node.room_id)
    if (!roomId) {
      // 兜底：已删节点指向从未落盘过 rooms 行的子房间键且 owner 也已不在 → 归入所属知识库根房间。
      const rootKey = kbFirstSegment(node.room_id)
      roomId = roomMap.get(rootKey) || null
      if (roomId) stats.rooms.fallbackRoot += 1
    }
    if (!roomId) throw new Error(`节点 ${node.node_id} 的 room_id 无法映射: ${node.room_id}`)
    let kbOld = kbMap.has(node.kb_id) ? node.kb_id : kbFirstSegment(node.room_id)
    if (!kbMap.has(kbOld)) throw new Error(`节点 ${node.node_id} 的 kb_id 无法映射: ${node.kb_id}`)
    const linked = rewriteLinkedDocuments(node.linked_documents_json)
    newNodes.push({
      row: node,
      values: {
        id: node.node_id, room_id: roomId, kb_id: kbMap.get(kbOld),
        name: node.name ?? node.node_id, kind: node.kind ?? null,
        position_x: node.position_x ?? null, position_y: node.position_y ?? null,
        width: node.width ?? null, height: node.height ?? null,
        width_mode: node.width_mode ?? null, height_mode: node.height_mode ?? null,
        style_json: node.style_json ?? null, template_id: node.template_id ?? null,
        emojis_json: node.emojis_json ?? null, tree_order: node.tree_order ?? null,
        primary_document_id: node.primary_document_id ?? null, group_id: node.group_id ?? null,
        container_json: node.container_json ?? null, linked_documents_json: linked,
        extra_json: node.extra_json ?? null,
        created_at: node.created_at ?? now, updated_at: node.updated_at ?? now,
        deleted_at: node.deleted_at ?? null, legacy_scope: node.scope ?? null,
      },
    })
    newDocNodeIdByOldScope.set(node.scope, node.node_id)
    nodeScopeByNodeId.set(node.node_id, node.scope)
  }

  function rewriteLinkedDocuments(/** @type {any} */ raw) {
    if (raw == null || raw === '') return raw ?? null
    const parsed = parseJson(raw, null)
    if (!Array.isArray(parsed)) return raw
    const next = parsed.map((/** @type {any} */ item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item
      /** @type {Record<string, any>} */
      const out = { ...item }
      const legacyRef = typeof item.cardRef === 'string' ? item.cardRef : ''
      delete out.cardRef
      if (legacyRef) {
        const refNodeId = resolveScopeToNodeId(legacyRef)
        if (refNodeId) out.refNodeId = refNodeId
      }
      if (!out.refNodeId && typeof item.docId === 'string') {
        const doc = oldDocuments.find((/** @type {any} */ d) => d.id === item.docId)
        const nid = doc ? resolveScopeToNodeId(doc.scope) : ''
        if (nid) out.refNodeId = nid
      }
      return out
    })
    return JSON.stringify(next)
  }

  // ---------- 文档 ----------
  const newDocuments = []
  for (const doc of oldDocuments) {
    const nodeId = newDocNodeIdByOldScope.get(doc.scope) ?? null
    if (nodeId == null) stats.documents.orphaned += 1
    else newDocNodeIdByDocId.set(doc.id, nodeId)
    let parentId = doc.parent_id ?? null
    if (parentId && !docIds.has(parentId)) { parentId = null; stats.documents.reparented += 1 }
    newDocuments.push({
      id: doc.id, node_id: nodeId, type: doc.type, title: doc.title,
      parent_id: parentId, sort_order: doc.sort_order ?? 0,
      icon: doc.icon ?? null, color: doc.color ?? null, font_size: doc.font_size ?? null,
      font_weight: doc.font_weight ?? null, font_style: doc.font_style ?? null,
      version: doc.version ?? 1, created_at: doc.created_at ?? now, updated_at: doc.updated_at ?? now,
      content_json: doc.content_json ?? null, content_bytes: doc.content_bytes ?? null,
      mime: doc.mime ?? null, source_name: doc.source_name ?? null,
      original_parent_id: doc.original_parent_id ?? null,
      original_document_id: doc.original_document_id ?? null,
      deleted_at: doc.deleted_at ?? null, legacy_scope: doc.scope ?? null,
    })
  }

  // ---------- 附件引用 / 孤儿 ----------
  const newAttachments = []
  /** @type {any[]} */
  const orphanRecords = []
  for (const ref of oldAttachments) {
    const nodeId = newDocNodeIdByOldScope.get(ref.scope) ?? null
    if (!nodeId) {
      stats.attachments.orphaned += 1
      orphanRecords.push({
        kind: 'attachment_ref', legacy_scope: String(ref.scope ?? ''), ref_id: ref.ref ?? null,
        blob_key: ref.blob_key ?? null, note: 'attachment scope 对不上任何节点',
        src_json: JSON.stringify(ref), created_at: now,
      })
      continue
    }
    stats.attachments.kept += 1
    newAttachments.push({
      node_id: nodeId, ref: ref.ref, blob_key: ref.blob_key,
      size: ref.size ?? 0, mime: ref.mime ?? null, sha256: ref.sha256 ?? null,
      mtime: ref.mtime ?? 0, deleted_at: ref.deleted_at ?? null, legacy_scope: ref.scope ?? null,
    })
  }

  // ---------- 回收站 ----------
  const newTrash = []
  for (const item of oldTrash) {
    const payloadRaw = parseJson(item.payload_json, null)
    const metaRaw = parseJson(item.meta_json, null)
    const legacyScope = (payloadRaw && typeof payloadRaw.scope === 'string' && payloadRaw.scope)
      || (payloadRaw && typeof payloadRaw.cardPath === 'string' && payloadRaw.cardPath)
      || (metaRaw && typeof metaRaw.scope === 'string' && metaRaw.scope)
      || (metaRaw && typeof metaRaw.cardPath === 'string' && metaRaw.cardPath)
      || ''
    newTrash.push({
      id: item.id, category: item.category, trash_name: item.trash_name,
      original_name: item.original_name ?? null, original_path: item.original_path ?? null,
      deleted_at: item.deleted_at ?? now, size: item.size ?? 0,
      is_directory: item.is_directory ?? 0,
      meta_json: rewriteTrashMeta(item.meta_json, metaRaw),
      payload_json: rewriteTrashPayload(item.payload_json, payloadRaw),
      restored_at: item.restored_at ?? null, legacy_scope: legacyScope || null,
    })
  }

  function rewriteTrashMeta(/** @type {any} */ raw, /** @type {any} */ parsed) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return raw ?? null
    /** @type {Record<string, any>} */
    const out = { ...parsed }
    if (typeof out.kbsPath === 'string') {
      // 旧 trash meta 的 kbsPath 实际记录的是「节点所在路径」或「知识库名」，按形态分流映射。
      const legacyPath = out.kbsPath
      const first = legacyPath.slice(0, legacyPath.includes('/') ? legacyPath.indexOf('/') : legacyPath.length)
      if (out.kbId === undefined) out.kbId = kbMap.get(legacyPath) ?? kbMap.get(first) ?? null
      if (out.nodeId === undefined) out.nodeId = resolveScopeToNodeId(legacyPath) || null
      if (out.roomId === undefined && roomMap.has(legacyPath)) out.roomId = roomMap.get(legacyPath)
      delete out.kbsPath
    }
    if (typeof out.cardPath === 'string') {
      out.nodeId = resolveScopeToNodeId(out.cardPath) || null
      delete out.cardPath
    }
    if (typeof out.scope === 'string') {
      out.nodeId = resolveScopeToNodeId(out.scope) || null
      delete out.scope
    }
    return JSON.stringify(out)
  }

  function rewriteTrashPayload(/** @type {any} */ raw, /** @type {any} */ parsed) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return raw ?? null
    /** @type {Record<string, any>} */
    const out = { ...parsed }
    if (typeof out.scope === 'string') {
      out.nodeId = out.scope ? (resolveScopeToNodeId(out.scope) || null) : null
      out.legacyScope = out.scope
      delete out.scope
    }
    if (typeof out.cardPath === 'string') {
      if (out.nodeId === undefined) out.nodeId = resolveScopeToNodeId(out.cardPath) || null
      delete out.cardPath
    }
    if (typeof out.parentRoom === 'string') {
      out.parentRoomId = out.parentRoom ? (lookupRoomId(out.parentRoom) || null) : null
      delete out.parentRoom
    }
    if (typeof out.kbsPath === 'string') {
      out.kbId = kbMap.get(out.kbsPath) ?? null
      delete out.kbsPath
    }
    if (Array.isArray(out.nestEdges)) {
      const kept = []
      for (const entry of out.nestEdges) {
        if (!entry || typeof entry !== 'object') continue
        const roomId = typeof entry.room === 'string' ? lookupRoomId(entry.room) : null
        if (!roomId) { stats.trash.nestEdgesDropped += 1; continue }
        const rest = { ...entry }
        delete rest.room
        kept.push({ ...rest, roomId })
      }
      out.nestEdges = kept
    }
    return JSON.stringify(out)
  }

  // ---------- 边 ----------
  const newEdges = []
  for (const edge of oldEdges) {
    const roomId = ensureRoomId(edge.room_id)
    if (!roomId) { stats.edges.dropped += 1; continue }
    if (!nodeById.has(edge.source_id) || !nodeById.has(edge.target_id)) { stats.edges.dropped += 1; continue }
    stats.edges.kept += 1
    newEdges.push({
      id: edge.id, room_id: roomId, source_id: edge.source_id, target_id: edge.target_id,
      relation: edge.relation ?? null, relation_label: edge.relation_label ?? null,
      weight: edge.weight ?? null, styles_json: edge.styles_json ?? null,
      created_at: edge.created_at ?? now,
    })
  }

  // ---------- 提案（可选表） ----------
  const newProposals = []
  if (oldProposals) {
    for (const row of oldProposals) {
      let unresolved = false
      const rewriteJson = (/** @type {any} */ raw) => {
        const parsed = parseJson(raw, null)
        if (!parsed || typeof parsed !== 'object') return raw
        /** @type {(value: any) => any} */
        const walk = (/** @type {any} */ value) => {
          if (Array.isArray(value)) return value.map(walk)
          if (!value || typeof value !== 'object') return value
          /** @type {Record<string, any>} */
          const out = {}
          for (const [key, child] of Object.entries(value)) {
            if (key === 'roomPath') {
              const mapped = typeof child === 'string' ? roomMap.get(child) : ''
              if (typeof child === 'string' && child && !mapped) unresolved = true
              out.roomId = mapped || null
            } else if (key === 'cardPath') {
              const mapped = typeof child === 'string' ? resolveScopeToNodeId(child) : ''
              if (typeof child === 'string' && child && !mapped) unresolved = true
              out.nodeId = mapped || null
            } else {
              out[key] = walk(child)
            }
          }
          return out
        }
        return JSON.stringify(walk(parsed))
      }
      const versionRaw = row.room_path
      const roomId = typeof versionRaw === 'string' && versionRaw ? (roomMap.get(versionRaw) || null) : null
      if (typeof versionRaw === 'string' && versionRaw && !roomId) unresolved = true
      const patchJson = rewriteJson(row.patch_json)
      const planJson = rewriteJson(row.plan_json)
      let status = row.status
      if (status === 'pending' && unresolved) { status = 'expired'; stats.proposals.expired += 1 }
      newProposals.push({
        request_id: row.request_id, session_id: row.session_id, run_id: row.run_id,
        room_id: roomId, policy_action: row.policy_action ?? null, policy_mode: row.policy_mode ?? null,
        approval_keys_json: row.approval_keys_json ?? null, turn_index: row.turn_index ?? null,
        patch_json: patchJson, plan_json: planJson, status,
        created_at: row.created_at ?? now, resolved_at: row.resolved_at ?? null,
      })
    }
  }

  // ---------- 写入事务 ----------
  stats.rooms.kept = newRooms.length
  database.exec('PRAGMA foreign_keys = OFF')
  try {
    database.exec('BEGIN IMMEDIATE')
    try {
      for (const table of V2_CORE_TABLES) {
        if (tableExists(table)) database.exec(`DROP TABLE "${table}"`)
      }
      if (tableExists('ai_patch_proposals')) database.exec('DROP TABLE ai_patch_proposals')
      for (const statement of SCHEMA_V3_STATEMENTS) database.exec(statement)

      const insertKb = database.prepare('INSERT INTO kbs(id, name, sort_order, created_at, deleted_at, legacy_id) VALUES (?, ?, ?, ?, ?, ?)')
      for (const kb of oldKbs) {
        insertKb.run(kbMap.get(String(kb.id)), kb.name ?? kb.id, kb.sort_order ?? 0, kb.created_at ?? now, kb.deleted_at ?? null, String(kb.id))
      }

      const insertRoom = database.prepare(`INSERT INTO rooms (
        id, kb_id, parent_node_id, zoom, pan_x, pan_y, grid_json, groups_json, extra_json,
        created_at, updated_at, legacy_room_key
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      for (const room of newRooms) {
        insertRoom.run(room.id, room.kb_id, room.parent_node_id, room.zoom, room.pan_x, room.pan_y,
          room.grid_json, room.groups_json, room.extra_json, room.created_at, room.updated_at, room.legacy_room_key)
      }

      const insertNode = database.prepare(`INSERT INTO nodes (
        id, room_id, kb_id, name, kind, position_x, position_y, width, height, width_mode, height_mode,
        style_json, template_id, emojis_json, tree_order, primary_document_id, group_id, container_json,
        linked_documents_json, extra_json, created_at, updated_at, deleted_at, legacy_scope
      ) VALUES (
        @id, @room_id, @kb_id, @name, @kind, @position_x, @position_y, @width, @height, @width_mode, @height_mode,
        @style_json, @template_id, @emojis_json, @tree_order, @primary_document_id, @group_id, @container_json,
        @linked_documents_json, @extra_json, @created_at, @updated_at, @deleted_at, @legacy_scope
      )`)
      for (const item of newNodes) insertNode.run(item.values)

      const insertEdge = database.prepare(`INSERT INTO edges (
        id, room_id, source_id, target_id, relation, relation_label, weight, styles_json, created_at
      ) VALUES (@id, @room_id, @source_id, @target_id, @relation, @relation_label, @weight, @styles_json, @created_at)`)
      for (const edge of newEdges) insertEdge.run(edge)

      const insertDoc = database.prepare(`INSERT INTO documents (
        id, node_id, type, title, parent_id, sort_order, icon, color, font_size, font_weight, font_style,
        version, created_at, updated_at, content_json, content_bytes, mime, source_name,
        original_parent_id, original_document_id, deleted_at, legacy_scope
      ) VALUES (
        @id, @node_id, @type, @title, @parent_id, @sort_order, @icon, @color, @font_size, @font_weight, @font_style,
        @version, @created_at, @updated_at, @content_json, @content_bytes, @mime, @source_name,
        @original_parent_id, @original_document_id, @deleted_at, @legacy_scope
      )`)
      for (const doc of newDocuments) {
        if (doc.content_bytes != null) insertDoc.run({ ...doc, content_bytes: typeof doc.content_bytes === 'string' ? Buffer.from(doc.content_bytes, 'base64') : doc.content_bytes })
        else insertDoc.run(doc)
      }

      const insertAttach = database.prepare(`INSERT INTO attachment_refs (
        node_id, ref, blob_key, size, mime, sha256, mtime, deleted_at, legacy_scope
      ) VALUES (@node_id, @ref, @blob_key, @size, @mime, @sha256, @mtime, @deleted_at, @legacy_scope)`)
      for (const ref of newAttachments) insertAttach.run(ref)

      const insertTrash = database.prepare(`INSERT INTO trash_items (
        id, category, trash_name, original_name, original_path, deleted_at, size, is_directory,
        meta_json, payload_json, restored_at, legacy_scope
      ) VALUES (@id, @category, @trash_name, @original_name, @original_path, @deleted_at, @size, @is_directory,
        @meta_json, @payload_json, @restored_at, @legacy_scope)`)
      for (const item of newTrash) insertTrash.run(item)

      const insertOrphan = database.prepare(`INSERT INTO legacy_orphans (
        kind, legacy_scope, ref_id, blob_key, note, src_json, created_at
      ) VALUES (@kind, @legacy_scope, @ref_id, @blob_key, @note, @src_json, @created_at)`)
      for (const orphan of orphanRecords) insertOrphan.run(orphan)

      const insertLink = database.prepare('INSERT OR IGNORE INTO doc_links(src_doc_id, dst_doc_id, kind) VALUES (?, ?, ?)')
      for (const link of oldDocLinks) {
        if (!docIds.has(link.src_doc_id) || !docIds.has(link.dst_doc_id)) continue
        insertLink.run(link.src_doc_id, link.dst_doc_id, link.kind ?? 'inline')
        stats.docLinks += 1
      }

      const insertFts = database.prepare('INSERT INTO doc_fts(doc_id, node_id, title, body) VALUES (?, ?, ?, ?)')
      for (const row of oldDocFts) {
        if (!docIds.has(row.doc_id)) continue
        insertFts.run(row.doc_id, newDocNodeIdByDocId.get(row.doc_id) ?? '', row.title ?? '', row.body ?? '')
        stats.docFts += 1
      }

      if (oldProposals) {
        database.exec(`CREATE TABLE ai_patch_proposals (
          request_id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          run_id TEXT NOT NULL,
          room_id TEXT,
          room_path TEXT,
          policy_action TEXT,
          policy_mode TEXT,
          approval_keys_json TEXT,
          turn_index INTEGER,
          patch_json TEXT NOT NULL,
          plan_json TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          created_at INTEGER NOT NULL,
          resolved_at INTEGER
        )`)
        database.exec('CREATE INDEX idx_ai_patch_proposals_session ON ai_patch_proposals(session_id, status)')
        const insertProposal = database.prepare(`INSERT INTO ai_patch_proposals (
          request_id, session_id, run_id, room_id, room_path, policy_action, policy_mode, approval_keys_json,
          turn_index, patch_json, plan_json, status, created_at, resolved_at
        ) VALUES (@request_id, @session_id, @run_id, @room_id, @room_path, @policy_action, @policy_mode, @approval_keys_json,
          @turn_index, @patch_json, @plan_json, @status, @created_at, @resolved_at)`)
        for (const row of newProposals) insertProposal.run({ ...row, room_path: null })
      }

      // meta 清理与改写
      const delMeta = database.prepare('DELETE FROM meta WHERE key = ?')
      for (const key of ['unified_tree_index', 'unified_tree_index_at', 'legacy_rooms', 'legacy_migrated_at', 'last_backup_room', 'last_backup_room_id', 'last_backup_node_id']) {
        delMeta.run(key)
      }
      const putMeta = database.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)')
      putMeta.run('schema_version', '3')
      putMeta.run('v3_migrated_at', String(now))
      const lastBackupRoom = typeof metaBefore.last_backup_room === 'string' ? metaBefore.last_backup_room : ''
      if (lastBackupRoom) {
        const mappedRoom = roomMap.get(lastBackupRoom)
        if (mappedRoom) putMeta.run('last_backup_room_id', mappedRoom)
        const nodeId = nodeById.has(lastBackupRoom.slice(lastBackupRoom.lastIndexOf('/') + 1))
          ? lastBackupRoom.slice(lastBackupRoom.lastIndexOf('/') + 1) : ''
        if (nodeId) putMeta.run('last_backup_node_id', nodeId)
      }

      // 外键一致性：任何违例都回滚，绝不提交半迁移库。
      const fkErrors = database.prepare('PRAGMA foreign_key_check').all()
      if (fkErrors.length) {
        throw new Error(`v2→v3 迁移外键校验失败（${fkErrors.length} 条）: ${JSON.stringify(fkErrors.slice(0, 3))}`)
      }
      database.exec('COMMIT')
      return stats
    } catch (error) {
      try { database.exec('ROLLBACK') } catch { /* 保留原始异常 */ }
      throw error
    }
  } finally {
    try { database.exec('PRAGMA foreign_keys = ON') } catch { /* 保留原始异常 */ }
  }
}
