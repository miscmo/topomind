#!/usr/bin/env node
/**
 * DB v3「纯 ID 模型」迁移预检（只读，不修改任何数据）。
 *
 * 用途：在按 docs/design/db-v3-pure-id.md §5 执行 v2 → v3 迁移前，确认旧库
 * 每一处路径键都能映射到稳定 id，并把需要人工兜底的记录（孤儿文档 / 孤儿附件 /
 * stale 子房间键 / 回收站载荷等）全部列出来。
 *
 * 用法（建议在关闭 TopoMind 后或对数据库副本执行）：
 *   node scripts/preflight-db-v3.mjs --work-dir "<工作区目录>"
 *   node scripts/preflight-db-v3.mjs --db "<topomind.db 路径>" [--json]
 *
 * 退出码：0 = 无阻塞项（PASS）；1 = 存在阻塞项（BLOCKED）；2 = 参数/文件/版本错误。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const USAGE = '用法: node scripts/preflight-db-v3.mjs --work-dir "<工作区目录>" | --db "<topomind.db 路径>" [--json]'
const EXPECTED_SCHEMA_VERSION = 2

const args = process.argv.slice(2)
if (args.includes('--help') || args.includes('-h')) {
  console.log(USAGE)
  process.exit(0)
}
const jsonMode = args.includes('--json')
const argValue = (flag) => {
  const index = args.indexOf(flag)
  return index >= 0 ? String(args[index + 1] ?? '') : ''
}
const workDir = argValue('--work-dir')
let dbFile = argValue('--db') || (workDir ? path.join(workDir, 'topomind.db') : '')
if (!dbFile) {
  console.error(USAGE)
  process.exit(2)
}
dbFile = path.resolve(dbFile)
if (!fs.existsSync(dbFile)) {
  console.error(`找不到数据库文件: ${dbFile}`)
  process.exit(2)
}

/** 只读打开；WAL 状态下直接只读可能失败时，退回「复制到临时目录再读」，绝不碰原库。 */
function openReadonly(file) {
  try {
    return { db: new DatabaseSync(file, { readOnly: true }), tempDir: '' }
  } catch (error) {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'topomind-v3-preflight-'))
    const base = path.basename(file)
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(file + suffix)) fs.copyFileSync(file + suffix, path.join(tempDir, base + suffix))
    }
    return { db: new DatabaseSync(path.join(tempDir, base), { readOnly: true }), tempDir, fallbackReason: error?.message || String(error) }
  }
}

function parseJsonish(value) {
  if (value == null || value === '') return null
  try { return JSON.parse(value) } catch { return null }
}

function hasRoomSettings(row) {
  if (!row) return false
  if (row.zoom != null || row.pan_x != null || row.pan_y != null) return true
  if (parseJsonish(row.grid_json) != null) return true
  const groups = parseJsonish(row.groups_json)
  if (groups && typeof groups === 'object' && Object.keys(groups).length > 0) return true
  const extra = parseJsonish(row.extra_json)
  return Boolean(extra) && typeof extra === 'object' && Object.keys(extra).length > 0
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

function inspect(db, file) {
  const all = (sql, ...params) => db.prepare(sql).all(...params)
  const get = (sql, ...params) => db.prepare(sql).get(...params)
  const count = (sql, ...params) => Number(get(sql, ...params)?.n ?? 0)
  const tableExists = (name) => Boolean(get("SELECT 1 AS ok FROM sqlite_master WHERE type IN ('table','view') AND name = ?", name))

  const metaRows = all('SELECT key, value FROM meta')
  const meta = Object.fromEntries(metaRows.map((row) => [row.key, row.value]))
  const schemaVersion = Number(meta.schema_version ?? 0)
  if (schemaVersion !== EXPECTED_SCHEMA_VERSION) {
    return { fatal: `schema_version = ${schemaVersion}，本预检只适用于 v2 旧库（v3 已是纯 ID 模型，无需迁移）` }
  }

  const blockers = []
  const warnings = []

  // ---------- 规模 ----------
  const counts = {
    kbs: count('SELECT COUNT(*) AS n FROM kbs'),
    kbsLive: count('SELECT COUNT(*) AS n FROM kbs WHERE deleted_at IS NULL'),
    rooms: count('SELECT COUNT(*) AS n FROM rooms'),
    nodes: count('SELECT COUNT(*) AS n FROM nodes'),
    nodesLive: count('SELECT COUNT(*) AS n FROM nodes WHERE deleted_at IS NULL'),
    edges: count('SELECT COUNT(*) AS n FROM edges'),
    documents: count('SELECT COUNT(*) AS n FROM documents'),
    documentsLive: count('SELECT COUNT(*) AS n FROM documents WHERE deleted_at IS NULL'),
    attachmentRefs: count('SELECT COUNT(*) AS n FROM attachment_refs'),
    attachmentRefsLive: count('SELECT COUNT(*) AS n FROM attachment_refs WHERE deleted_at IS NULL'),
    trashItems: count('SELECT COUNT(*) AS n FROM trash_items'),
    docLinks: tableExists('doc_links') ? count('SELECT COUNT(*) AS n FROM doc_links') : 0,
    docFts: tableExists('doc_fts') ? count('SELECT COUNT(*) AS n FROM doc_fts') : 0,
  }

  // ---------- kbs ----------
  const kbRows = all('SELECT id, name, deleted_at FROM kbs ORDER BY sort_order, name')
  const kbIds = new Set(kbRows.map((row) => row.id))
  const badKbIds = kbRows.filter((row) => !row.id || row.id !== row.id.trim() || row.id.includes('/') || row.id.includes('\\')).map((row) => row.id)

  // ---------- nodes ----------
  const nodeRows = all('SELECT scope, node_id, room_id, kb_id, deleted_at, linked_documents_json FROM nodes')
  const nodeScopes = new Set(nodeRows.map((row) => row.scope))
  const nodeRoomById = new Map()
  const liveNodesByRoom = new Map()
  for (const row of nodeRows) {
    if (!nodeRoomById.has(row.node_id)) nodeRoomById.set(row.node_id, row.room_id)
    if (row.deleted_at == null) liveNodesByRoom.set(row.room_id, (liveNodesByRoom.get(row.room_id) || 0) + 1)
  }
  const duplicateNodeIds = all('SELECT node_id, COUNT(*) AS n FROM nodes GROUP BY node_id HAVING COUNT(*) > 1')
  const emptyNodeIds = count("SELECT COUNT(*) AS n FROM nodes WHERE node_id IS NULL OR trim(node_id) = ''")
  const invalidNodeIds = all("SELECT scope, node_id FROM nodes WHERE instr(node_id, '/') > 0 OR instr(node_id, '\\') > 0 OR node_id <> trim(node_id) LIMIT 20")
  const movedFromScope = count(`SELECT COUNT(*) AS n FROM nodes WHERE deleted_at IS NULL
    AND scope <> CASE WHEN room_id = '' THEN node_id ELSE room_id || '/' || node_id END`)
  const kbMismatch = count(`SELECT COUNT(*) AS n FROM nodes WHERE deleted_at IS NULL AND kb_id IS NOT NULL
    AND kb_id <> CASE WHEN instr(room_id, '/') > 0 THEN substr(room_id, 1, instr(room_id, '/') - 1) ELSE room_id END`)
  const kbUnknown = count('SELECT COUNT(*) AS n FROM nodes WHERE kb_id IS NOT NULL AND kb_id NOT IN (SELECT id FROM kbs)')
  let linkedCardRefNodes = 0
  for (const row of nodeRows) {
    if (!row.linked_documents_json) continue
    const parsed = parseJsonish(row.linked_documents_json)
    if (Array.isArray(parsed) && parsed.some((item) => item && typeof item.cardRef === 'string' && item.cardRef.trim())) linkedCardRefNodes += 1
  }

  if (duplicateNodeIds.length) blockers.push(`node_id 重复 ${duplicateNodeIds.length} 组（无法直接升为全局主键）`)
  if (emptyNodeIds) blockers.push(`node_id 为空 ${emptyNodeIds} 条`)
  if (invalidNodeIds.length) blockers.push(`node_id 含 '/'、反斜杠或首尾空白 ${invalidNodeIds.length} 条`)

  // ---------- rooms ----------
  const roomRows = all('SELECT room_key, zoom, pan_x, pan_y, grid_json, groups_json, extra_json, tm_child_count, updated_at FROM rooms')
  const roomKeys = new Set(roomRows.map((row) => row.room_key))
  const rootRoomKeys = new Set()
  const ownerHits = new Map()
  const ownerRows = new Map()
  const unresolvedRooms = []
  const staleRooms = []
  let childRooms = 0
  let emptyNoSettings = 0
  let emptyWithSettings = 0
  let childCountMismatch = 0
  let settingsRows = 0
  for (const room of roomRows) {
    const key = room.room_key
    const liveNodes = liveNodesByRoom.get(key) || 0
    const settings = hasRoomSettings(room)
    if (settings) settingsRows += 1
    if (!liveNodes) {
      if (settings) emptyWithSettings += 1
      else emptyNoSettings += 1
    }
    if (Number(room.tm_child_count ?? 0) !== liveNodes) childCountMismatch += 1
    if (!key.includes('/')) {
      rootRoomKeys.add(key)
      continue
    }
    childRooms += 1
    const owner = key.slice(key.lastIndexOf('/') + 1)
    ownerHits.set(owner, (ownerHits.get(owner) || 0) + 1)
    if (!ownerRows.has(owner)) ownerRows.set(owner, [])
    ownerRows.get(owner).push({
      roomKey: key, liveNodes, hasSettings: settings, updatedAt: Number(room.updated_at ?? 0),
    })
    if (!nodeRoomById.has(owner)) {
      unresolvedRooms.push({ roomKey: key, owner, liveNodes, hasSettings: settings })
      continue
    }
    const ownerRoom = nodeRoomById.get(owner)
    const expected = ownerRoom ? `${ownerRoom}/${owner}` : owner
    if (expected !== key) {
      staleRooms.push({
        roomKey: key, owner, ownerRoom, expected,
        liveNodes, hasSettings: settings, tmChildCount: Number(room.tm_child_count ?? 0),
      })
    }
  }
  // 同一 owner 多条子房间行：v3 中 rooms 以 id 为主键、parent_node_id 唯一指向 owner 节点，
  // 这些行天然塌缩为 1 个房间，属于「可自动归并」而不是阻塞项。归并规则（与设计文档 §5 一致）：
  //   1) 有 live 节点的行胜出（多个则取 live 最多、其次有设置、其次最近更新）；
  //   2) 否则有视图设置的行胜出（最近更新优先）；
  //   3) 否则取最近更新的行；败者行的 live 节点重挂到胜者房间，败者行删除。
  const pickRoomWinner = (rows) => {
    const score = (row) => [row.liveNodes > 0 ? 1 : 0, row.liveNodes, row.hasSettings ? 1 : 0, row.updatedAt]
    return rows.reduce((best, row) => {
      const a = score(row)
      const b = score(best)
      for (let i = 0; i < a.length; i += 1) {
        if (a[i] !== b[i]) return a[i] > b[i] ? row : best
      }
      return best
    })
  }
  const duplicateOwners = Array.from(ownerHits.entries())
    .filter(([, hits]) => hits > 1)
    .map(([owner, hits]) => {
      const rows = ownerRows.get(owner).slice().sort((a, b) => b.updatedAt - a.updatedAt)
      const winner = pickRoomWinner(rows)
      return {
        owner,
        ownerRoom: nodeRoomById.get(owner) || '',
        hits,
        winner: winner.roomKey,
        rows: rows.map((row) => ({ ...row, winner: row.roomKey === winner.roomKey })),
      }
    })
  const missingRootRooms = Array.from(kbIds).filter((id) => !rootRoomKeys.has(id))
  const orphanRootRooms = Array.from(rootRoomKeys).filter((key) => !kbIds.has(key))
  const missingRoomForNodes = all(`SELECT DISTINCT room_id FROM nodes WHERE deleted_at IS NULL
    AND room_id NOT IN (SELECT room_key FROM rooms)`).map((row) => row.room_id)
  // 已删节点也可能引用早已不存在的子房间行：v3 仍需满足 nodes.room_id 外键，
  // 迁移按「末段 owner 的规范子房间」按需合成，owner 也不存在时兜底回 KB 根房间。
  const deletedMissingRooms = all(`SELECT DISTINCT n.room_id AS room_id, COUNT(*) AS n FROM nodes n
    WHERE n.deleted_at IS NOT NULL AND n.room_id NOT IN (SELECT room_key FROM rooms) GROUP BY n.room_id`)
  const deletedMissingResolvable = deletedMissingRooms.filter((row) => {
    const key = String(row.room_id)
    return key.includes('/') && nodeRoomById.has(key.slice(key.lastIndexOf('/') + 1))
  })
  const deletedMissingFallback = deletedMissingRooms.length - deletedMissingResolvable.length

  if (unresolvedRooms.length) blockers.push(`子房间键 ${unresolvedRooms.length} 条无法解析到 owner 节点（迁移会失败）`)
  if (duplicateOwners.length) {
    warnings.push(`同一节点存在多条子房间行 ${duplicateOwners.length} 组（v3 中按 rooms.parent_node_id 天然合并为 1 个房间，迁移自动归并）`)
  }
  if (missingRoomForNodes.length) blockers.push(`节点所在房间缺失 rooms 行 ${missingRoomForNodes.length} 个`)
  if (missingRootRooms.length) blockers.push(`知识库缺少根房间行 ${missingRootRooms.length} 个: ${missingRootRooms.join(', ')}`)
  if (kbMismatch) blockers.push(`节点 kb_id 与房间首段不一致 ${kbMismatch} 条`)
  if (kbUnknown) blockers.push(`节点 kb_id 指向不存在的知识库 ${kbUnknown} 条`)
  if (orphanRootRooms.length) warnings.push(`存在无对应 kbs 的顶层房间行 ${orphanRootRooms.length} 个: ${orphanRootRooms.join(', ')}`)
  if (badKbIds.length) warnings.push(`kbs.id 含 '/'、反斜杠或首尾空白 ${badKbIds.length} 个（转 kb_<uuid> 后自然消失）: ${badKbIds.join(', ')}`)
  if (staleRooms.length) warnings.push(`stale 子房间键 ${staleRooms.length} 条（键与 owner 当前派生位置不一致，迁移按末段 owner 归属）`)
  if (emptyNoSettings) warnings.push(`空占位房间行（无 live 节点且无视图设置）${emptyNoSettings} 条（迁移时可清理）`)
  if (deletedMissingRooms.length) {
    warnings.push(`已删节点所在房间缺失 rooms 行 ${deletedMissingRooms.length} 个（owner 可解析 ${deletedMissingResolvable.length} 个按需合成子房间，其余 ${deletedMissingFallback} 个兜底到知识库根房间）`)
  }

  // ---------- edges ----------
  const edgeRoomUnresolved = count(`SELECT COUNT(*) AS n FROM edges
    WHERE room_id NOT IN (SELECT room_key FROM rooms) AND room_id NOT IN (SELECT DISTINCT room_id FROM nodes)`)
  const edgeEndpointsUnresolved = count(`SELECT COUNT(*) AS n FROM edges
    WHERE source_id NOT IN (SELECT node_id FROM nodes) OR target_id NOT IN (SELECT node_id FROM nodes)`)
  if (edgeRoomUnresolved) blockers.push(`edges.room_id 无法映射 ${edgeRoomUnresolved} 条`)
  if (edgeEndpointsUnresolved) warnings.push(`边端点 node_id 不存在 ${edgeEndpointsUnresolved} 条（仅信息，不阻塞迁移）`)

  // ---------- documents ----------
  const docOrphansLive = all(`SELECT d.id, d.scope, d.title FROM documents d
    WHERE d.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM nodes n WHERE n.scope = d.scope) ORDER BY d.id`)
  const docOrphansDeleted = count(`SELECT COUNT(*) AS n FROM documents d
    WHERE d.deleted_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM nodes n WHERE n.scope = d.scope)`)
  const docEmptyScope = count("SELECT COUNT(*) AS n FROM documents WHERE scope IS NULL OR trim(scope) = ''")
  if (docEmptyScope) blockers.push(`documents.scope 为空 ${docEmptyScope} 条（无法映射 node_id）`)
  if (docOrphansLive.length || docOrphansDeleted) {
    warnings.push(`孤儿文档 ${docOrphansLive.length} 篇 live（共 ${docOrphansLive.length + docOrphansDeleted} 篇含已删）：scope 对不上任何节点，迁移后 node_id = NULL`)
  }

  // ---------- attachment_refs ----------
  const attachmentTotal = counts.attachmentRefs
  const orphanAttachScopes = all(`SELECT a.scope, COUNT(*) AS refs FROM attachment_refs a
    WHERE NOT EXISTS (SELECT 1 FROM nodes n WHERE n.scope = a.scope) GROUP BY a.scope ORDER BY refs DESC`)
  const orphanAttachRefs = orphanAttachScopes.reduce((sum, row) => sum + Number(row.refs), 0)
  const attachPathShapeMatched = count("SELECT COUNT(*) AS n FROM attachment_refs WHERE blob_key = scope || '/' || ref")
  const attachShapeMismatchSamples = all(`SELECT scope, ref, blob_key FROM attachment_refs
    WHERE blob_key <> scope || '/' || ref LIMIT 5`)
  const attachRootScope = count("SELECT COUNT(*) AS n FROM attachment_refs WHERE scope = '__ROOT__' OR scope = '' OR instr(scope, '/') = 0")
  if (orphanAttachRefs) warnings.push(`孤儿附件引用 ${orphanAttachRefs} 条（${orphanAttachScopes.length} 个 scope）：迁移时收入 legacy_orphans 表`)
  if (attachRootScope) blockers.push(`附件引用挂在不属于任何节点的 scope 上 ${attachRootScope} 条（需先决定归属）`)
  const attachShapeText = attachmentTotal ? `${attachPathShapeMatched} / ${attachmentTotal} 条满足 blob_key = scope/ref` : '无附件'

  // ---------- trash_items ----------
  const trashCategories = all('SELECT category, COUNT(*) AS n FROM trash_items GROUP BY category ORDER BY n DESC')
  const trashUnresolvedScopes = []
  const trashUnresolvedRooms = []
  let trashPayloadScopeRows = 0
  let trashMetaPathRows = 0
  let trashOriginalPathRows = 0
  for (const row of all('SELECT id, category, original_path, payload_json, meta_json FROM trash_items')) {
    if (row.original_path) trashOriginalPathRows += 1
    const payload = parseJsonish(row.payload_json)
    if (payload && typeof payload === 'object') {
      if (typeof payload.scope === 'string' && payload.scope) {
        trashPayloadScopeRows += 1
        if (!nodeScopes.has(payload.scope)) trashUnresolvedScopes.push({ id: row.id, category: row.category, scope: payload.scope })
      }
      for (const field of ['parentRoom']) {
        if (typeof payload[field] === 'string' && payload[field] && !roomKeys.has(payload[field]) && !roomKeys.has(payload[field] + '/')) {
          trashUnresolvedRooms.push({ id: row.id, category: row.category, room: payload[field] })
        }
      }
      for (const entry of Array.isArray(payload.nestEdges) ? payload.nestEdges : []) {
        if (entry && typeof entry.room === 'string' && entry.room && !roomKeys.has(entry.room)) {
          trashUnresolvedRooms.push({ id: row.id, category: row.category, room: entry.room })
        }
      }
    }
    const metaJson = parseJsonish(row.meta_json)
    if (metaJson && typeof metaJson === 'object' && (typeof metaJson.kbsPath === 'string' || typeof metaJson.cardPath === 'string')) {
      trashMetaPathRows += 1
    }
  }
  if (trashUnresolvedScopes.length) warnings.push(`回收站 payload scope 无法映射到节点 ${trashUnresolvedScopes.length} 条`)
  if (trashUnresolvedRooms.length) warnings.push(`回收站 payload 房间键无法映射 ${trashUnresolvedRooms.length} 条`)
  if (trashPayloadScopeRows || trashMetaPathRows || trashOriginalPathRows) {
    warnings.push(`回收站含路径字段：payload.scope ${trashPayloadScopeRows} 条、meta 路径 ${trashMetaPathRows} 条、original_path ${trashOriginalPathRows} 条（迁移时按映射改写）`)
  }

  // ---------- meta ----------
  const lastBackupRoom = typeof meta.last_backup_room === 'string' ? meta.last_backup_room : ''
  const lastBackupResolvable = !lastBackupRoom || roomKeys.has(lastBackupRoom)
  const unifiedIndexBytes = Buffer.byteLength(String(meta.unified_tree_index || ''), 'utf8')
  const legacyKeys = ['legacy_rooms', 'legacy_migrated_at'].filter((key) => Object.prototype.hasOwnProperty.call(meta, key))
  if (lastBackupRoom && !lastBackupResolvable) warnings.push(`meta.last_backup_room 指向不存在的房间: ${lastBackupRoom}（迁移时置空）`)
  if (unifiedIndexBytes) warnings.push(`meta.unified_tree_index 含路径键 ${formatBytes(unifiedIndexBytes)}（派生缓存，迁移后删除重建）`)
  if (legacyKeys.length) warnings.push(`meta 遗留键 ${legacyKeys.join(', ')}（迁移后删除）`)

  // ---------- ai_patch_proposals ----------
  const aiPatch = { exists: false, rows: 0, roomPathRows: 0, roomPathUnresolved: 0 }
  if (tableExists('ai_patch_proposals')) {
    aiPatch.exists = true
    aiPatch.rows = count('SELECT COUNT(*) AS n FROM ai_patch_proposals')
    aiPatch.roomPathRows = count("SELECT COUNT(*) AS n FROM ai_patch_proposals WHERE room_path IS NOT NULL AND room_path <> ''")
    aiPatch.roomPathUnresolved = count(`SELECT COUNT(*) AS n FROM ai_patch_proposals
      WHERE room_path IS NOT NULL AND room_path <> '' AND room_path NOT IN (SELECT room_key FROM rooms)`)
    if (aiPatch.roomPathUnresolved) warnings.push(`ai_patch_proposals.room_path 无法映射 ${aiPatch.roomPathUnresolved} 条（迁移时置 NULL）`)
  }

  return {
    dbFile: file,
    fileSizeBytes: fs.statSync(file).size,
    schemaVersion,
    assetKeyNamespace: meta.asset_key_namespace || '',
    counts,
    kbs: { total: kbRows.length, badKbIds, missingRootRooms, orphanRootRooms: orphanRootRooms.length },
    nodes: {
      total: counts.nodes, duplicateNodeIds, emptyNodeIds, invalidNodeIds: invalidNodeIds.length,
      movedFromScope, kbMismatch, kbUnknown, linkedCardRefNodes,
      missingRoomForNodes,
      deletedMissingRooms: deletedMissingRooms.map((row) => ({ roomId: row.room_id, nodes: Number(row.n) })),
      deletedMissingResolvable: deletedMissingResolvable.length, deletedMissingFallback,
    },
    rooms: {
      total: roomRows.length, root: rootRoomKeys.size, child: childRooms,
      ownerResolved: childRooms - unresolvedRooms.length,
      ownerUnresolved: unresolvedRooms, stale: staleRooms, duplicateOwners,
      emptyNoSettings, emptyWithSettings, settingsRows, childCountMismatch,
    },
    edges: { total: counts.edges, roomUnresolved: edgeRoomUnresolved, endpointsUnresolved: edgeEndpointsUnresolved },
    documents: { total: counts.documents, orphansLive: docOrphansLive, orphansDeleted: docOrphansDeleted, emptyScope: docEmptyScope },
    attachments: {
      total: attachmentTotal, orphanScopes: orphanAttachScopes, orphanRefs: orphanAttachRefs,
      pathShapeMatched: attachPathShapeMatched, shapeMismatchSamples: attachShapeMismatchSamples,
      rootOrEmptyScope: attachRootScope, shapeText: attachShapeText,
    },
    trash: {
      categories: trashCategories.map((row) => ({ category: row.category, count: Number(row.n) })),
      payloadScopeRows: trashPayloadScopeRows, metaPathRows: trashMetaPathRows, originalPathRows: trashOriginalPathRows,
      unresolvedScopes: trashUnresolvedScopes, unresolvedRooms: trashUnresolvedRooms,
    },
    meta: { lastBackupRoom, lastBackupResolvable, unifiedIndexBytes, legacyKeys, aiPatch },
    blockers,
    warnings,
    verdict: blockers.length ? 'BLOCKED' : 'PASS',
  }
}

function printReport(report) {
  const c = report.counts
  const line = (text = '') => console.log(text)
  line('=== TopoMind DB v3 纯 ID 迁移预检（只读）===')
  line(`数据库: ${report.dbFile}（${formatBytes(report.fileSizeBytes)}）`)
  line(`schema_version: ${report.schemaVersion} · asset_key_namespace: ${report.assetKeyNamespace || '(空)'}`)
  line()
  line('[规模]')
  line(`  kbs ${c.kbs}（live ${c.kbsLive}） · rooms ${c.rooms}（根 ${report.rooms.root} / 子 ${report.rooms.child}）`)
  line(`  nodes ${c.nodes}（live ${c.nodesLive}） · edges ${c.edges} · documents ${c.documents}（live ${c.documentsLive}）`)
  line(`  attachment_refs ${c.attachmentRefs}（live ${c.attachmentRefsLive}） · trash_items ${c.trashItems} · doc_links ${c.docLinks} · doc_fts ${c.docFts}`)
  line()
  line('[节点 ID → 全局主键]')
  line(`  node_id 重复 ${report.nodes.duplicateNodeIds.length} 组 · 为空 ${report.nodes.emptyNodeIds} 条 · 非法字符 ${report.nodes.invalidNodeIds} 条`)
  line(`  scope 与当前位置不一致（历史移动过的节点） ${report.nodes.movedFromScope} 条`)
  line(`  kb_id 与房间首段不一致 ${report.nodes.kbMismatch} 条 · kb_id 指向不存在知识库 ${report.nodes.kbUnknown} 条`)
  line(`  linked_documents 含非空 cardRef 缓存 ${report.nodes.linkedCardRefNodes} 个节点`)
  if (report.nodes.duplicateNodeIds.length) {
    for (const row of report.nodes.duplicateNodeIds.slice(0, 10)) line(`    ! node_id ${row.node_id} × ${row.n}`)
  }
  line()
  line('[房间 → room id / parent_node_id]')
  line(`  子房间 owner 可解析 ${report.rooms.ownerResolved} / ${report.rooms.child} · 无法解析 ${report.rooms.ownerUnresolved.length}`)
  for (const row of report.rooms.ownerUnresolved.slice(0, 10)) line(`    ! ${row.roomKey}（live 节点 ${row.liveNodes}，有设置 ${row.hasSettings ? '是' : '否'}）`)
  line(`  与 owner 当前派生键不一致（stale） ${report.rooms.stale.length} 条`)
  for (const row of report.rooms.stale.slice(0, 10)) {
    line(`    - ${row.roomKey} → owner ${row.owner} 当前在 ${row.ownerRoom || '(顶层)'}（应为 ${row.expected}；live 节点 ${row.liveNodes}，有设置 ${row.hasSettings ? '是' : '否'}）`)
  }
  line(`  同一 owner 多条子房间行 ${report.rooms.duplicateOwners.length} 组（自动合并） · 节点房间缺失 rooms 行 ${report.nodes.missingRoomForNodes.length} 个 · 已删节点缺失房间行 ${report.nodes.deletedMissingRooms.length} 个（按需合成 ${report.nodes.deletedMissingResolvable} / 根兜底 ${report.nodes.deletedMissingFallback}）`)
  for (const group of report.rooms.duplicateOwners.slice(0, 10)) {
    line(`    - owner ${group.owner}（当前在 ${group.ownerRoom || '(顶层)'}）共 ${group.hits} 行 → 合并为 1 个房间，保留 ${group.winner}`)
    for (const row of group.rows) {
      line(`      ${row.winner ? '✓ 保留' : '✗ 并入'} ${row.roomKey}（live 节点 ${row.liveNodes}，有设置 ${row.hasSettings ? '是' : '否'}，updated_at ${row.updatedAt}）`)
    }
  }
  line(`  空占位房间（无 live 节点且无设置） ${report.rooms.emptyNoSettings} 条 · 有设置无节点 ${report.rooms.emptyWithSettings} 条 · 含设置行合计 ${report.rooms.settingsRows}`)
  line(`  tm_child_count 与实际 live 节点数不一致 ${report.rooms.childCountMismatch} 行（该列在 v3 删除）`)
  line()
  line('[边]')
  line(`  room_id 无法映射 ${report.edges.roomUnresolved} 条 · 端点 node_id 不存在 ${report.edges.endpointsUnresolved} 条`)
  line()
  line('[文档]')
  line(`  孤儿文档（live） ${report.documents.orphansLive.length} 篇（已删孤儿 ${report.documents.orphansDeleted} 篇） · scope 为空 ${report.documents.emptyScope} 条`)
  for (const row of report.documents.orphansLive.slice(0, 10)) line(`    - ${row.id}  scope=${row.scope}  title=${row.title}`)
  line()
  line('[附件]')
  line(`  孤儿附件引用 ${report.attachments.orphanRefs} 条（${report.attachments.orphanScopes.length} 个 scope） · 根/空 scope 挂载 ${report.attachments.rootOrEmptyScope} 条`)
  for (const row of report.attachments.orphanScopes.slice(0, 10)) line(`    - ${row.scope}（${row.refs} 条引用）`)
  line(`  blob_key 形态：${report.attachments.shapeText}`)
  for (const row of report.attachments.shapeMismatchSamples) line(`    - 非 path-v1 形态: scope=${row.scope} ref=${row.ref} blob_key=${row.blob_key}`)
  line()
  line('[回收站]')
  line(`  分类: ${report.trash.categories.map((item) => `${item.category} × ${item.count}`).join(' · ') || '(空)'}`)
  line(`  payload.scope ${report.trash.payloadScopeRows} 条 · meta 路径 ${report.trash.metaPathRows} 条 · original_path ${report.trash.originalPathRows} 条`)
  line(`  无法映射: scope ${report.trash.unresolvedScopes.length} 条 · 房间 ${report.trash.unresolvedRooms.length} 条`)
  line()
  line('[meta / AI]')
  line(`  last_backup_room: ${report.meta.lastBackupRoom || '(空)'}（${report.meta.lastBackupResolvable ? '可解析' : '不可解析'}）`)
  line(`  unified_tree_index: ${formatBytes(report.meta.unifiedIndexBytes)}${report.meta.unifiedIndexBytes ? '（迁移后删除重建）' : ''}`)
  line(`  legacy 键: ${report.meta.legacyKeys.join(', ') || '(无)'}`)
  line(`  ai_patch_proposals: ${report.meta.aiPatch.exists ? `${report.meta.aiPatch.rows} 行（room_path 非空 ${report.meta.aiPatch.roomPathRows}，无法映射 ${report.meta.aiPatch.roomPathUnresolved}）` : '(无此表)'}`)
  line()
  line('[结论]')
  line(`  阻塞项: ${report.blockers.length}`)
  for (const item of report.blockers) line(`    ✗ ${item}`)
  line(`  需兜底项: ${report.warnings.length}`)
  for (const item of report.warnings) line(`    · ${item}`)
  line(`  结论: ${report.verdict === 'PASS' ? 'PASS — 可按 docs/design/db-v3-pure-id.md §5 执行迁移' : 'BLOCKED — 先解决阻塞项'}`)
}

const { db, tempDir, fallbackReason } = openReadonly(dbFile)
let exitCode = 0
try {
  const report = inspect(db, dbFile)
  if (report.fatal) {
    console.error(`[预检中止] ${report.fatal}`)
    exitCode = 2
  } else if (jsonMode) {
    console.log(JSON.stringify({ ...report, ...(fallbackReason ? { readOnlyFallback: fallbackReason } : {}) }, null, 2))
    exitCode = report.verdict === 'PASS' ? 0 : 1
  } else {
    if (fallbackReason) console.error(`[提示] 只读直开失败，已复制到临时目录读取：${fallbackReason}`)
    printReport(report)
    exitCode = report.verdict === 'PASS' ? 0 : 1
  }
} catch (error) {
  console.error(`[预检失败] ${error?.stack || error}`)
  exitCode = 2
} finally {
  try { db.close() } catch { /* 忽略 */ }
  if (tempDir) {
    try { fs.rmSync(tempDir, { recursive: true, force: true }) } catch { /* 忽略 */ }
  }
}
process.exit(exitCode)
