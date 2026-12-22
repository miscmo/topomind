/**
 * v3 纯 ID 访问助手（rooms / nodes / kbs 的 id 解析与派生路径）。
 *
 * v3 存储不再保存任何路径键：
 *  - 房间层级 = rooms.parent_node_id → nodes.id（NULL = 知识库根房间）；
 *  - 节点归属 = nodes.room_id / nodes.kb_id；
 *  - 知识库 id 为 kb_<uuid>，legacy_id 仅记录迁移前旧名（v4 删除）。
 *
 * 过渡期兼容：现有 IPC / 渲染层仍传「逻辑路径串」`<kb>/<nodeId>/.../<nodeId>`。
 * 该串不落库，只作为外部寻址键；末段节点 id 全局唯一，首段按 id / legacy_id / name
 * 命中知识库，由本模块解析为纯 ID；反向 `logical*Path` 由当前层级实时合成路径串，
 * 供尚未切换到 id 的调用方使用（迭代 2 改完后删除这些适配函数）。
 */
import { randomUUID } from 'node:crypto'

export const newKbId = () => `kb_${randomUUID().replace(/-/g, '')}`
export const newRoomId = () => `room_${randomUUID().replace(/-/g, '')}`

export function normalizePathRef(value) {
  const raw = String(value ?? '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!raw || raw === '__ROOT__') return ''
  const parts = raw.split('/').filter(Boolean)
  if (parts.some((part) => !part || part === '.' || part === '..')) throw new Error(`房间/节点引用非法: ${value}`)
  return parts.join('/')
}

export function pathSegments(value) {
  const ref = normalizePathRef(value)
  return ref ? ref.split('/') : []
}

export function lastSegment(ref) {
  const value = String(ref ?? '')
  const slash = value.lastIndexOf('/')
  return slash < 0 ? value : value.slice(slash + 1)
}

export function firstSegment(ref) {
  const value = String(ref ?? '')
  const slash = value.indexOf('/')
  return slash < 0 ? value : value.slice(0, slash)
}

/** 知识库引用解析：接受 kb_<uuid> / 旧 kb 名(legacy_id) / 当前显示名（重名取未删且最早创建者）。 */
export function findKbByRef(database, ref) {
  const key = String(ref ?? '').trim()
  if (!key) return null
  return database.prepare(`SELECT * FROM kbs
    WHERE id = ? OR legacy_id = ? OR name = ?
    ORDER BY (deleted_at IS NOT NULL), (id = ?) DESC, (legacy_id = ?) DESC, sort_order, created_at
    LIMIT 1`).get(key, key, key, key, key) || null
}

/** 输出路径首段统一用当前显示名（与 listKBs 返回的 name 一致）。 */
export function kbPathSegment(kbRow) {
  if (!kbRow) return ''
  return String(kbRow.name ?? kbRow.legacy_id ?? kbRow.id ?? '')
}

export function findNodeById(database, nodeId) {
  const id = String(nodeId ?? '').trim()
  if (!id) return null
  return database.prepare('SELECT * FROM nodes WHERE id = ?').get(id) || null
}

export function findRootRoomRow(database, kbId) {
  return database.prepare('SELECT * FROM rooms WHERE kb_id = ? AND parent_node_id IS NULL LIMIT 1').get(kbId) || null
}

/** 根房间按需创建（每 KB 唯一，部分唯一索引兜底并发）。 */
export function ensureRootRoom(database, kbId, timestamp = Date.now()) {
  const existing = findRootRoomRow(database, kbId)
  if (existing) return existing.id
  database.prepare(`INSERT INTO rooms (id, kb_id, parent_node_id, created_at, updated_at)
    VALUES (?, ?, NULL, ?, ?) ON CONFLICT DO NOTHING`).run(newRoomId(), kbId, timestamp, timestamp)
  return findRootRoomRow(database, kbId)?.id || null
}

/** 节点子房间按需创建（rooms.parent_node_id 唯一；子房间 kb 与 owner 节点 kb 一致）。 */
export function ensureChildRoom(database, nodeId, timestamp = Date.now()) {
  const node = findNodeById(database, nodeId)
  if (!node) return null
  const existing = database.prepare('SELECT id FROM rooms WHERE parent_node_id = ? LIMIT 1').get(nodeId)
  if (existing) return existing.id
  database.prepare(`INSERT INTO rooms (id, kb_id, parent_node_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(parent_node_id) DO NOTHING`)
    .run(newRoomId(), node.kb_id, nodeId, timestamp, timestamp)
  return database.prepare('SELECT id FROM rooms WHERE parent_node_id = ? LIMIT 1').get(nodeId)?.id || null
}

/**
 * 逻辑房间引用 → room id。
 *  - `<kb>`（单段）：该 KB 根房间；
 *  - `<kb>/<n1>/.../<owner>`：末段 owner 节点的子房间（按需创建）。
 * 读路径传 create=false；不存在 / 节点缺失返回 null。
 */
export function resolveRoomIdByRef(database, roomRef, options = {}) {
  const create = options.create !== false
  const segments = pathSegments(roomRef)
  if (!segments.length) return null
  const kb = findKbByRef(database, segments[0])
  if (!kb) return null
  if (segments.length === 1) {
    const root = findRootRoomRow(database, kb.id)
    if (root) return root.id
    return create ? ensureRootRoom(database, kb.id, options.timestamp) : null
  }
  const owner = segments[segments.length - 1]
  const node = findNodeById(database, owner)
  if (!node) return null
  const existing = database.prepare('SELECT id FROM rooms WHERE parent_node_id = ? LIMIT 1').get(node.id)
  if (existing) return existing.id
  return create ? ensureChildRoom(database, node.id, options.timestamp) : null
}

/** 逻辑节点引用（cardPath）→ 节点行（末段即全局唯一 node_id）。 */
export function resolveNodeRowByRef(database, cardRef) {
  const segments = pathSegments(cardRef)
  if (!segments.length) return null
  return findNodeById(database, segments[segments.length - 1])
}

/**
 * 只读解析一个逻辑路径指向的虚拟目录：根 / KB 根房间 / 某节点的子房间目录。
 * 返回 null 表示路径不在当前知识库树内。
 */
export function resolveTreeTarget(database, pathRef) {
  const segments = pathSegments(pathRef)
  if (!segments.length) return { kind: 'root' }
  const kb = findKbByRef(database, segments[0])
  if (!kb) return null
  if (segments.length === 1) {
    return { kind: 'kb', kb, room: findRootRoomRow(database, kb.id) || null }
  }
  const node = findNodeById(database, segments[segments.length - 1])
  if (!node) return null
  const room = database.prepare('SELECT * FROM rooms WHERE parent_node_id = ? LIMIT 1').get(node.id) || null
  return { kind: 'node', kb, node, room }
}

/** 房间 id → 当前逻辑路径串（纯展示/过渡适配；面包屑不落库）。 */
export function logicalRoomPath(database, roomId) {
  if (!roomId) return ''
  const segments = []
  let room = database.prepare('SELECT * FROM rooms WHERE id = ?').get(roomId)
  let guard = 0
  let kbId = room?.kb_id ?? null
  while (room && room.parent_node_id && guard < 128) {
    guard += 1
    const node = database.prepare('SELECT * FROM nodes WHERE id = ?').get(room.parent_node_id)
    if (!node) break
    segments.unshift(node.id)
    if (!kbId) kbId = node.kb_id
    room = node.room_id ? database.prepare('SELECT * FROM rooms WHERE id = ?').get(node.room_id) : null
  }
  if (!kbId && room?.kb_id) kbId = room.kb_id
  const kb = kbId ? database.prepare('SELECT * FROM kbs WHERE id = ?').get(kbId) : null
  const head = kbPathSegment(kb)
  return [head, ...segments].filter(Boolean).join('/')
}

/** 节点行 → 当前逻辑路径 `<kb>/<祖先节点id...>/<nodeId>`。 */
export function logicalCardPath(database, nodeOrId) {
  const node = typeof nodeOrId === 'string' ? database.prepare('SELECT * FROM nodes WHERE id = ?').get(nodeOrId) : nodeOrId
  if (!node) return ''
  const roomPath = logicalRoomPath(database, node.room_id)
  return roomPath ? `${roomPath}/${node.id}` : String(node.id)
}

/** 节点 id → 当前逻辑路径（不存在时空串）。 */
export function logicalCardPathOfId(database, nodeId) {
  return logicalCardPath(database, nodeId)
}

/**
 * 单次读取用的批量路径解析器：在一次房间/清单读取生命周期内缓存节点行、房间行、
 * 房间前缀与 KB 显示名，同一节点 / 祖先链只查一次库；返回 `(nodeId) => cardPath`，
 * 口径与 `logicalCardPathOfId` 完全一致（不存在返回空串）。
 * 只用于消除「逐条关联文档各自上溯祖先链」的 N+1；不做跨请求复用——调用方每次读取
 * 新建实例，因此不会读到陈旧路径。
 */
export function createLogicalCardPathResolver(database) {
  const nodeRows = new Map()
  const roomRows = new Map()
  const roomPrefixes = new Map()
  const kbHeads = new Map()
  const nodeRow = (id) => {
    if (!nodeRows.has(id)) nodeRows.set(id, database.prepare('SELECT id, room_id, kb_id FROM nodes WHERE id = ?').get(id) || null)
    return nodeRows.get(id)
  }
  const roomRow = (id) => {
    if (!roomRows.has(id)) roomRows.set(id, database.prepare('SELECT id, kb_id, parent_node_id FROM rooms WHERE id = ?').get(id) || null)
    return roomRows.get(id)
  }
  const kbHead = (kbId) => {
    if (!kbId) return ''
    if (!kbHeads.has(kbId)) {
      const kb = database.prepare('SELECT id, name, legacy_id FROM kbs WHERE id = ?').get(kbId)
      kbHeads.set(kbId, kbPathSegment(kb))
    }
    return kbHeads.get(kbId)
  }
  const roomPrefix = (roomId) => {
    if (!roomId) return ''
    if (roomPrefixes.has(roomId)) return roomPrefixes.get(roomId)
    const segments = []
    let room = roomRow(roomId)
    let guard = 0
    let kbId = room?.kb_id ?? null
    while (room && room.parent_node_id && guard < 128) {
      guard += 1
      const node = nodeRow(room.parent_node_id)
      if (!node) break
      segments.unshift(node.id)
      if (!kbId) kbId = node.kb_id
      room = node.room_id ? roomRow(node.room_id) : null
    }
    if (!kbId && room?.kb_id) kbId = room.kb_id
    const head = kbHead(kbId)
    const path = [head, ...segments].filter(Boolean).join('/')
    roomPrefixes.set(roomId, path)
    return path
  }
  return (nodeId) => {
    const node = nodeRow(nodeId)
    if (!node) return ''
    const roomPath = roomPrefix(node.room_id)
    return roomPath ? `${roomPath}/${node.id}` : String(node.id)
  }
}

/** 房间 id 面包屑（根→当前）：[{ kind:'kb'|'room', id, name }]。 */
export function breadcrumbOfRoom(database, roomId) {
  const chain = []
  let room = roomId ? database.prepare('SELECT * FROM rooms WHERE id = ?').get(roomId) : null
  let guard = 0
  let kbId = room?.kb_id ?? null
  while (room && room.parent_node_id && guard < 128) {
    guard += 1
    const node = database.prepare('SELECT id, name, room_id, kb_id FROM nodes WHERE id = ?').get(room.parent_node_id)
    if (!node) break
    chain.unshift({ kind: 'room', id: node.id, name: node.name })
    if (!kbId) kbId = node.kb_id
    room = node.room_id ? database.prepare('SELECT * FROM rooms WHERE id = ?').get(node.room_id) : null
  }
  if (!kbId && room?.kb_id) kbId = room.kb_id
  const kb = kbId ? database.prepare('SELECT id, name FROM kbs WHERE id = ?').get(kbId) : null
  return kb ? [{ kind: 'kb', id: kb.id, name: kb.name }, ...chain] : chain
}

/** 收集节点子树：根节点 + 其子房间里所有节点 + 孙辈…（含已软删行，供删除/恢复按同一集合处理）。 */
export function collectNodeSubtree(database, rootNodeId) {
  const root = findNodeById(database, rootNodeId)
  if (!root) return { nodeIds: [], roomIds: [], kbId: null }
  const nodeIds = [root.id]
  const roomIds = []
  const seenRooms = new Set()
  let frontier = [root.id]
  while (frontier.length) {
    const next = []
    for (const nodeId of frontier) {
      const room = database.prepare('SELECT id FROM rooms WHERE parent_node_id = ? LIMIT 1').get(nodeId)
      if (!room || seenRooms.has(room.id)) continue
      seenRooms.add(room.id)
      roomIds.push(room.id)
      for (const child of database.prepare('SELECT id FROM nodes WHERE room_id = ?').all(room.id)) {
        if (nodeIds.includes(child.id)) continue
        nodeIds.push(child.id)
        next.push(child.id)
      }
    }
    frontier = next
  }
  return { nodeIds, roomIds, kbId: root.kb_id }
}

/** 收集整库范围：该 KB 全部节点 / 房间（含已删行）。 */
export function collectKbScope(database, kbId) {
  const nodeIds = database.prepare('SELECT id FROM nodes WHERE kb_id = ?').all(kbId).map((row) => row.id)
  const roomIds = database.prepare('SELECT id FROM rooms WHERE kb_id = ?').all(kbId).map((row) => row.id)
  return { nodeIds, roomIds, kbId }
}

/**
 * 逻辑路径 → 文档 / 附件作用域（v3 唯一解析口径，repository / 虚拟 fs 共用）。
 *  - 节点路径：node_id 命中末段 node id；
 *  - `__ROOT__` / 空：根虚拟目录（node_id IS NULL + legacy_scope 缺省）；
 *  - 单段 kb 名：该 KB 根文档（node_id IS NULL + legacy_scope = kb.legacy_id）；
 *  - 末段不是有效节点的历史路径：legacy（按 legacy_scope 兜底，不参与新写入）。
 */
export function docScopeOf(database, pathRef) {
  const ref = normalizePathRef(pathRef)
  if (!ref) return { kind: 'root', nodeId: null, legacyScope: '__ROOT__', cardPath: '__ROOT__', kb: null }
  const segments = ref.split('/')
  const kb = findKbByRef(database, segments[0])
  if (segments.length === 1) {
    if (!kb) return { kind: 'legacy', nodeId: null, legacyScope: ref, cardPath: ref, kb: null }
    return { kind: 'kbRoot', nodeId: null, legacyScope: String(kb.legacy_id ?? kb.name), cardPath: kbPathSegment(kb), kb }
  }
  const node = findNodeById(database, segments[segments.length - 1])
  if (node) {
    return { kind: 'node', nodeId: node.id, legacyScope: node.legacy_scope ?? null,
      cardPath: logicalCardPath(database, node), kb }
  }
  return { kind: 'legacy', nodeId: null, legacyScope: ref, cardPath: ref, kb }
}

/** 文档作用域 → WHERE 片段（不含 deleted_at）。 */
export function docWhere(scope) {
  if (scope.nodeId) return { sql: 'node_id = ?', params: [scope.nodeId] }
  if (scope.kind === 'root') return { sql: 'node_id IS NULL AND (legacy_scope IS NULL OR legacy_scope = ?)', params: ['__ROOT__'] }
  return { sql: 'node_id IS NULL AND legacy_scope = ?', params: [scope.legacyScope] }
}

/** 文档行 → 当前逻辑 cardPath（孤儿文档按末段 node id / kb 名回推）。 */
export function docScopeStringOf(database, row) {
  if (row.node_id) {
    const path = logicalCardPath(database, row.node_id)
    if (path) return path
  }
  const legacy = String(row.legacy_scope ?? '')
  if (!legacy || legacy === '__ROOT__') return '__ROOT__'
  const segments = pathSegments(legacy)
  const node = segments.length > 1 ? findNodeById(database, segments[segments.length - 1]) : null
  if (node) return logicalCardPath(database, node) || legacy
  const kb = findKbByRef(database, segments[0])
  if (!kb) return legacy
  const head = kbPathSegment(kb)
  return segments.length > 1 ? `${head}/${segments.slice(1).join('/')}` : head
}
