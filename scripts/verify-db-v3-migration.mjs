#!/usr/bin/env node
/**
 * DB v3 迁移引擎门禁：在临时目录自造 v2 库（绝不触碰真实工作区/真实库），
 * 校验 electron/db/migrations/v2-to-v3.js 的字段映射、归并规则、兜底与回滚。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { migrateV2ToV3 } from '../electron/db/migrations/v2-to-v3.js'
import { SCHEMA_V3_STATEMENTS } from '../electron/db/schema-v3.js'
import { createSchema, SCHEMA_VERSION } from '../electron/db/schema.js'
import { openDatabase, closeAllDatabases } from '../electron/db/connection.js'
import { createRepository } from '../electron/db/repository.js'

const V2_DDL = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE kbs (id TEXT PRIMARY KEY, name TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, deleted_at INTEGER);
CREATE TABLE rooms (room_key TEXT PRIMARY KEY, zoom REAL, pan_x REAL, pan_y REAL, grid_json TEXT, groups_json TEXT, extra_json TEXT, tm_child_count INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);
CREATE TABLE nodes (
  scope TEXT PRIMARY KEY, node_id TEXT NOT NULL, room_id TEXT NOT NULL, kb_id TEXT, name TEXT NOT NULL, kind TEXT,
  position_x REAL, position_y REAL, width REAL, height REAL, width_mode TEXT, height_mode TEXT, style_json TEXT,
  template_id TEXT, emojis_json TEXT, tree_order REAL, primary_document_id TEXT, group_id TEXT, container_json TEXT,
  linked_documents_json TEXT, extra_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER
);
CREATE TABLE edges (id TEXT PRIMARY KEY, room_id TEXT NOT NULL, source_id TEXT NOT NULL, target_id TEXT NOT NULL, relation TEXT, relation_label TEXT, weight TEXT, styles_json TEXT, created_at INTEGER NOT NULL);
CREATE TABLE documents (
  id TEXT PRIMARY KEY, scope TEXT NOT NULL, type TEXT NOT NULL, title TEXT NOT NULL, parent_id TEXT, sort_order REAL NOT NULL DEFAULT 0,
  icon TEXT, color TEXT, font_size REAL, font_weight TEXT, font_style TEXT, version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, content_json TEXT, content_bytes BLOB, mime TEXT, source_name TEXT,
  original_parent_id TEXT, original_document_id TEXT, deleted_at INTEGER
);
CREATE TABLE attachment_refs (scope TEXT NOT NULL, ref TEXT NOT NULL, blob_key TEXT NOT NULL, size INTEGER NOT NULL DEFAULT 0, mime TEXT, sha256 TEXT, mtime INTEGER NOT NULL DEFAULT 0, deleted_at INTEGER, PRIMARY KEY (scope, ref));
CREATE TABLE trash_items (id TEXT PRIMARY KEY, category TEXT NOT NULL, trash_name TEXT NOT NULL UNIQUE, original_name TEXT, original_path TEXT, deleted_at INTEGER NOT NULL, size INTEGER NOT NULL DEFAULT 0, is_directory INTEGER NOT NULL DEFAULT 0, meta_json TEXT, payload_json TEXT, restored_at INTEGER);
CREATE TABLE doc_links (src_doc_id TEXT NOT NULL, dst_doc_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'inline', PRIMARY KEY (src_doc_id, dst_doc_id, kind));
CREATE TABLE ai_patch_proposals (request_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, run_id TEXT NOT NULL, room_path TEXT, policy_action TEXT, policy_mode TEXT, approval_keys_json TEXT, turn_index INTEGER, patch_json TEXT NOT NULL, plan_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, resolved_at INTEGER);
CREATE VIRTUAL TABLE doc_fts USING fts5(doc_id UNINDEXED, scope UNINDEXED, title, body, tokenize = 'unicode61');
`

function makeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tm-v3-verify-'))
}

function buildFixture(dir) {
  const file = path.join(dir, 'topomind.db')
  const db = new DatabaseSync(file)
  db.exec('PRAGMA foreign_keys = ON')
  db.exec(V2_DDL)
  const run = (sql, ...params) => db.prepare(sql).run(...params)
  run("INSERT INTO meta(key, value) VALUES ('schema_version', '2'), ('workspace_id', 'ws_test'), ('asset_key_namespace', 'path-v1')")
  run("INSERT INTO meta(key, value) VALUES ('unified_tree_index', '{\"kbs\":{}}'), ('unified_tree_index_at', '1'), ('legacy_rooms', 'x'), ('legacy_migrated_at', '1'), ('last_backup_room', '工作/card-a')")

  run("INSERT INTO kbs(id, name, sort_order, created_at) VALUES ('工作', '工作', 0, 100), ('学习', '学习', 1, 100)")
  run("INSERT INTO rooms(room_key, zoom, pan_x, pan_y, grid_json, groups_json, updated_at) VALUES ('工作', 1, 0, 0, NULL, NULL, 100), ('学习', 1, 0, 0, NULL, NULL, 100)")
  // card-a：旧 stale 行（有 live 节点 + 设置）与另一处空占位行（默认设置）并存
  run("INSERT INTO rooms(room_key, zoom, pan_x, pan_y, grid_json, groups_json, extra_json, tm_child_count, updated_at) VALUES ('工作/card-a', 0.8, 12, 34, '{\"width\":30}', '{\"g1\":{\"id\":\"g1\"}}', NULL, 2, 200)")
  run("INSERT INTO rooms(room_key, zoom, pan_x, pan_y, grid_json, groups_json, updated_at) VALUES ('学习/card-b/card-a', 1, 0, 0, '{\"width\":30}', '{}', 300)")
  // 空占位（无 live、无设置、无引用）→ 丢弃
  run("INSERT INTO rooms(room_key, zoom, pan_x, pan_y, updated_at) VALUES ('学习/card-b', NULL, NULL, NULL, 150)")
  // card-x 嵌套房间（有 live 节点，必须保留）
  run("INSERT INTO rooms(room_key, zoom, pan_x, pan_y, updated_at) VALUES ('学习/card-a/card-x', 0.5, 1, 2, 160)")
  // card-gone 的子房间行缺失（历史被删）：应按需合成

  const insertNode = db.prepare(`INSERT INTO nodes(scope, node_id, room_id, kb_id, name, kind, position_x, position_y, linked_documents_json, created_at, updated_at, deleted_at)
    VALUES (?, ?, ?, ?, ?, 'card', 0, 0, ?, 100, 100, ?)`)
  insertNode.run('工作/card-a', 'card-a', '工作', '工作', 'A', null, null)
  insertNode.run('学习/card-b', 'card-b', '学习', '学习', 'B', null, null)
  // 被移动过的节点：scope 冻结在旧子房间路径，当前位置在根房间
  insertNode.run('工作/card-a/card-move', 'card-move', '工作', '工作', 'M',
    JSON.stringify([{ docId: 'doc_move', cardRef: '工作/card-a/card-move', title: '移动文档' }]), null)
  insertNode.run('工作/card-a/card-n1', 'card-n1', '工作/card-a', '工作', 'N1', null, null)
  insertNode.run('工作/card-a/card-n2', 'card-n2', '工作/card-a', '工作', 'N2', null, null)
  // 嵌套：card-x 住在 card-a 的下一层子房间
  insertNode.run('学习/card-a/card-x', 'card-x', '学习/card-a/card-x', '学习', 'X', null, null)
  // 已删节点：所在房间行从未落盘，owner card-gone 仍存在 → 合成子房间
  insertNode.run('工作/card-gone', 'card-gone', '工作', '工作', 'GoneOwner', null, null)
  insertNode.run('工作/card-gone/card-dead', 'card-dead', '工作/card-gone', '工作', 'Dead', null, 500)
  // 已删节点：owner 也不存在 → 兜底到知识库根房间
  insertNode.run('学习/card-vanished/card-orphan', 'card-orphan', '学习/card-vanished', '学习', 'Orphan', null, 500)

  run("INSERT INTO edges(id, room_id, source_id, target_id, relation, created_at) VALUES ('edge-1', '工作/card-a', 'card-n1', 'card-n2', 'related', 100)")
  run("INSERT INTO edges(id, room_id, source_id, target_id, relation, created_at) VALUES ('edge-bad', '工作', 'card-a', 'card-ghost', 'related', 100)")

  const docStmt = db.prepare(`INSERT INTO documents(id, scope, type, title, parent_id, sort_order, created_at, updated_at, content_json, version)
    VALUES (?, ?, 'smart', ?, ?, ?, 100, 100, ?, 1)`)
  docStmt.run('doc_a', '工作/card-a', 'A 文档', null, 0, JSON.stringify({ blocks: [{ text: '工作/card-a/_attach/a.txt' }] }))
  docStmt.run('doc_move', '工作/card-a/card-move', '移动节点文档', null, 0, JSON.stringify({ blocks: [] }))
  docStmt.run('doc_child', '工作/card-a', '子文档', 'doc_a', 1, JSON.stringify({ blocks: [] }))
  docStmt.run('doc_orphan', '工作/card-a/card-ghost', '孤儿文档', 'doc_missing_parent', 0, JSON.stringify({ blocks: [] }))

  run("INSERT INTO attachment_refs(scope, ref, blob_key, size, mtime) VALUES ('工作/card-a', '_attach/a.txt', '工作/card-a/_attach/a.txt', 3, 1)")
  run("INSERT INTO attachment_refs(scope, ref, blob_key, size, mtime) VALUES ('工作/card-a/card-move', '_attach/b.txt', '工作/card-a/card-move/_attach/b.txt', 4, 1)")
  run("INSERT INTO attachment_refs(scope, ref, blob_key, size, mtime) VALUES ('工作/card-a/card-ghost', '_attach/c.txt', '工作/card-a/card-ghost/_attach/c.txt', 5, 1)")

  const trashStmt = db.prepare(`INSERT INTO trash_items(id, category, trash_name, original_name, original_path, deleted_at, size, is_directory, meta_json, payload_json)
    VALUES (?, ?, ?, ?, ?, 100, 0, ?, ?, ?)`)
  trashStmt.run('t-card', 'kbs', 'tn-card', 'card-x', '学习/card-a/card-x', 1,
    JSON.stringify({ kind: 'card', kbsPath: '学习/card-a/card-x', label: 'X' }),
    JSON.stringify({ scope: '学习/card-a/card-x', kind: 'card', parentRoom: '学习/card-a', cutEdges: [{ id: 'e0', source: 'card-a', target: 'card-x' }], nestEdges: [{ room: '学习/card-a/card-x', edge: { id: 'e2', source: 'card-x', target: 'card-x' } }] }))
  trashStmt.run('t-kb', 'kbs', 'tn-kb', '学习', '学习', 1,
    JSON.stringify({ kind: 'kb', kbsPath: '学习', label: '学习' }),
    JSON.stringify({ scope: '学习', kind: 'kb', parentRoom: '', cutEdges: [], nestEdges: [] }))

  run("INSERT INTO doc_links(src_doc_id, dst_doc_id, kind) VALUES ('doc_a', 'doc_move', 'inline')")
  run("INSERT INTO doc_fts(doc_id, scope, title, body) VALUES ('doc_a', '工作/card-a', 'A 文档', '正文A'), ('doc_orphan', '工作/card-a/card-ghost', '孤儿文档', '正文孤儿')")

  const proposal = db.prepare(`INSERT INTO ai_patch_proposals(request_id, session_id, run_id, room_path, patch_json, plan_json, status, created_at)
    VALUES (?, 's1', 'r1', ?, ?, ?, 'pending', 100)`)
  proposal.run('req-ok', '工作/card-a', JSON.stringify({ ops: [{ op: 'node.create', roomPath: '工作/card-a' }] }), JSON.stringify({ steps: [] }))
  proposal.run('req-bad', '无此库/无此房间', JSON.stringify({ ops: [{ op: 'node.create', roomPath: '无此库/无此房间' }] }), JSON.stringify({ steps: [] }))

  db.close()
  return file
}

function openDb(file) {
  const db = new DatabaseSync(file)
  db.exec('PRAGMA foreign_keys = ON')
  return db
}

function expectMigrationSuccess() {
  const dir = makeDir()
  let db = null
  try {
    const file = buildFixture(dir)
    db = openDb(file)
    const before = {
      nodes: db.prepare('SELECT COUNT(*) AS n FROM nodes').get().n,
      documents: db.prepare('SELECT COUNT(*) AS n FROM documents').get().n,
      contentBytes: db.prepare('SELECT SUM(LENGTH(content_json)) AS n FROM documents').get().n,
    }
    const stats = migrateV2ToV3(db)
    const q = (sql, ...params) => db.prepare(sql).all(...params).map((row) => ({ ...row }))
    const one = (sql, ...params) => db.prepare(sql).get(...params)

    // ---- 全局不变量 ----
    assert.equal(Number(one("SELECT value FROM meta WHERE key = 'schema_version'").value), 3)
    assert.equal(one('PRAGMA integrity_check').integrity_check, 'ok')
    assert.deepEqual(q('PRAGMA foreign_key_check'), [])
    assert.equal(one('SELECT COUNT(*) AS n FROM nodes').n, before.nodes)
    assert.equal(one('SELECT COUNT(*) AS n FROM documents').n, before.documents)
    assert.equal(one('SELECT SUM(LENGTH(content_json)) AS n FROM documents').n, before.contentBytes)

    // ---- kbs ----
    const kbs = q('SELECT id, name, legacy_id FROM kbs ORDER BY sort_order')
    assert.equal(kbs.length, 2)
    assert.ok(kbs.every((row) => row.id.startsWith('kb_')))
    assert.deepEqual(kbs.map((row) => row.legacy_id), ['工作', '学习'])
    const kbWork = kbs[0].id

    // ---- rooms：根房间 / 归并 / 丢弃 / 合成 / 兜底 ----
    const roots = q('SELECT id, kb_id, parent_node_id FROM rooms WHERE parent_node_id IS NULL')
    assert.equal(roots.length, 2)
    assert.ok(roots.every((row) => row.id.startsWith('room_')))
    const childA = q("SELECT * FROM rooms WHERE parent_node_id = 'card-a'")
    assert.equal(childA.length, 1, '同一 owner 多行必须归并为 1 个房间')
    assert.equal(childA[0].legacy_room_key, '工作/card-a', '有 live 节点 + 设置的行胜出')
    assert.equal(childA[0].zoom, 0.8)
    assert.equal(childA[0].pan_x, 12)
    assert.ok(String(childA[0].groups_json).includes('g1'))
    assert.equal(childA[0].kb_id, kbWork)
    assert.equal(one("SELECT COUNT(*) AS n FROM nodes WHERE room_id = ? AND deleted_at IS NULL", childA[0].id).n, 2)
    assert.equal(one("SELECT COUNT(*) AS n FROM rooms WHERE legacy_room_key = '学习/card-b'").n, 0, '空占位行应被丢弃')
    assert.equal(q('SELECT id FROM rooms WHERE parent_node_id = \'card-x\'').length, 1, '有引用的嵌套子房间保留')
    const childGone = q("SELECT * FROM rooms WHERE parent_node_id = 'card-gone'")
    assert.equal(childGone.length, 1, '缺失房间行的 owner 子房间按需合成')
    assert.equal(stats.rooms.synthesized, 1)
    assert.equal(stats.rooms.mergedGroups, 1)
    assert.equal(stats.rooms.mergedRows, 1)
    assert.equal(stats.rooms.fallbackRoot, 1)
    const rootStudy = roots.find((row) => row.kb_id === kbs[1].id)
    assert.equal(one("SELECT room_id FROM nodes WHERE id = 'card-orphan'").room_id, rootStudy.id, '无 owner 的已删节点兜底到 KB 根房间')
    const rootWork = roots.find((row) => row.kb_id === kbWork)
    assert.equal(one("SELECT room_id FROM nodes WHERE id = 'card-move'").room_id, rootWork.id)

    // ---- nodes ----
    const movedNode = one("SELECT id, room_id, legacy_scope, linked_documents_json FROM nodes WHERE id = 'card-move'")
    assert.equal(movedNode.legacy_scope, '工作/card-a/card-move')
    assert.ok(!String(one("SELECT linked_documents_json AS v FROM nodes WHERE id = 'card-move'").v).includes('cardRef'))
    assert.ok(String(movedNode.linked_documents_json).includes('"refNodeId":"card-move"'))
    assert.equal(one("SELECT COUNT(*) AS n FROM nodes WHERE legacy_scope LIKE '%/card-move'").n, 1)

    // ---- edges：坏端点丢弃 ----
    assert.equal(one('SELECT COUNT(*) AS n FROM edges').n, 1)
    assert.equal(stats.edges.dropped, 1)

    // ---- documents ----
    assert.equal(one("SELECT node_id FROM documents WHERE id = 'doc_a'").node_id, 'card-a')
    assert.equal(one("SELECT node_id FROM documents WHERE id = 'doc_move'").node_id, 'card-move', '冻结 scope 的文档跟随移动后的节点')
    assert.equal(one("SELECT node_id FROM documents WHERE id = 'doc_child'").node_id, 'card-a')
    const orphan = one("SELECT node_id, parent_id, legacy_scope FROM documents WHERE id = 'doc_orphan'")
    assert.equal(orphan.node_id, null)
    assert.equal(orphan.parent_id, null, '悬空父文档引用应清空')
    assert.equal(orphan.legacy_scope, '工作/card-a/card-ghost')
    assert.equal(stats.documents.orphaned, 1)
    assert.equal(stats.documents.reparented, 1)

    // ---- attachment_refs / legacy_orphans ----
    assert.equal(one('SELECT COUNT(*) AS n FROM attachment_refs').n, 2)
    assert.equal(one("SELECT node_id FROM attachment_refs WHERE ref = '_attach/b.txt'").node_id, 'card-move')
    const orphans = q("SELECT kind, legacy_scope, ref_id, blob_key FROM legacy_orphans WHERE kind = 'attachment_ref'")
    assert.equal(orphans.length, 1)
    assert.equal(orphans[0].legacy_scope, '工作/card-a/card-ghost')
    assert.equal(orphans[0].blob_key, '工作/card-a/card-ghost/_attach/c.txt')

    // ---- trash ----
    const trashCard = JSON.parse(one("SELECT payload_json FROM trash_items WHERE id = 't-card'").payload_json)
    assert.equal(trashCard.nodeId, 'card-x')
    assert.equal(trashCard.legacyScope, '学习/card-a/card-x')
    assert.equal(trashCard.scope, undefined)
    assert.equal(trashCard.parentRoom, undefined)
    assert.ok(typeof trashCard.parentRoomId === 'string' && trashCard.parentRoomId.startsWith('room_'))
    assert.equal(trashCard.nestEdges.length, 1)
    assert.equal(trashCard.nestEdges[0].room, undefined)
    assert.ok(trashCard.nestEdges[0].roomId.startsWith('room_'))
    assert.equal(trashCard.cutEdges.length, 1)
    const trashCardMeta = JSON.parse(one("SELECT meta_json FROM trash_items WHERE id = 't-card'").meta_json)
    assert.equal(trashCardMeta.kbsPath, undefined)
    assert.equal(trashCardMeta.nodeId, 'card-x')
    assert.equal(trashCardMeta.kbId, kbs[1].id)
    const trashKbPayload = JSON.parse(one("SELECT payload_json FROM trash_items WHERE id = 't-kb'").payload_json)
    assert.equal(trashKbPayload.nodeId, null)
    assert.equal(trashKbPayload.parentRoomId, null)
    assert.equal(trashKbPayload.scope, undefined)
    const trashKbMeta = JSON.parse(one("SELECT meta_json FROM trash_items WHERE id = 't-kb'").meta_json)
    assert.equal(trashKbMeta.kbId, kbs[1].id)
    assert.equal(trashKbMeta.kbsPath, undefined)
    const pathLeaks = q("SELECT id, payload_json, meta_json FROM trash_items").filter((row) => /"(scope|parentRoom|kbsPath|cardPath)"/.test(row.payload_json + row.meta_json))
    assert.deepEqual(pathLeaks, [])

    // ---- doc_links / doc_fts ----
    assert.equal(one('SELECT COUNT(*) AS n FROM doc_links').n, 1)
    assert.equal(one("SELECT node_id FROM doc_fts WHERE doc_id = 'doc_a'").node_id, 'card-a')
    assert.equal(one("SELECT node_id FROM doc_fts WHERE doc_id = 'doc_orphan'").node_id, '')

    // ---- ai_patch_proposals ----
    const okProposal = one("SELECT room_id, status, patch_json FROM ai_patch_proposals WHERE request_id = 'req-ok'")
    assert.equal(okProposal.room_id, childA[0].id)
    assert.equal(okProposal.status, 'pending')
    assert.ok(okProposal.patch_json.includes('"roomId"') && !okProposal.patch_json.includes('roomPath'))
    const badProposal = one("SELECT room_id, status FROM ai_patch_proposals WHERE request_id = 'req-bad'")
    assert.equal(badProposal.room_id, null)
    assert.equal(badProposal.status, 'expired')

    // ---- meta ----
    const meta = Object.fromEntries(q('SELECT key, value FROM meta').map((row) => [row.key, row.value]))
    for (const key of ['unified_tree_index', 'unified_tree_index_at', 'legacy_rooms', 'legacy_migrated_at', 'last_backup_room']) {
      assert.equal(meta[key], undefined, `meta.${key} 应被清理`)
    }
    assert.ok(meta.last_backup_room_id.startsWith('room_'))
    assert.equal(meta.last_backup_node_id, 'card-a')
    assert.equal(meta.asset_key_namespace, 'path-v1')
    assert.equal(meta.workspace_id, 'ws_test')

    // ---- 再次迁移应拒绝（已 v3）----
    assert.throws(() => migrateV2ToV3(db), /需要 schema_version = 2/)
    db.close()
    console.log('  ✓ 迁移映射：kbs/rooms 归并/节点/边/文档/附件/回收站/FTS/提案/meta 全部断言通过')
  } finally {
    try { db?.close() } catch { /* 忽略 */ }
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function expectRollbackOnError() {
  const dir = makeDir()
  let db = null
  try {
    const file = path.join(dir, 'topomind.db')
    db = openDb(file)
    db.exec(V2_DDL)
    db.prepare("INSERT INTO meta(key, value) VALUES ('schema_version', '2')").run()
    db.prepare("INSERT INTO kbs(id, name, sort_order, created_at) VALUES ('K', 'K', 0, 1)").run()
    db.prepare("INSERT INTO rooms(room_key, updated_at) VALUES ('K', 1)").run()
    const node = db.prepare("INSERT INTO nodes(scope, node_id, room_id, kb_id, name, created_at, updated_at) VALUES (?, 'dup', 'K', 'K', 'n', 1, 1)")
    node.run('K/dup-1')
    node.run('K/dup-2') // 非法：v2 无 UNIQUE，同 node_id 不同 scope 造重复 node_id 触发迁移失败
    assert.throws(() => migrateV2ToV3(db), /node_id 重复/)
    assert.equal(Number(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value), 2, '失败后版本必须仍是 2')
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('nodes') WHERE name = 'scope'").get().n, 1, '失败后旧表结构必须原样保留')
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nodes').get().n, 2)
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'card_assets'").get().n, 0, '失败后不得残留 v3 表')
    assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1, '失败后必须恢复 foreign_keys = ON')
    db.close()
    console.log('  ✓ 失败回滚：重复 node_id 抛错、事务回滚、旧库结构与 foreign_keys 原样')
  } finally {
    try { db?.close() } catch { /* 忽略 */ }
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/** v3 新库 DDL 自检：空库直接执行全套语句 + 关联合法性。 */
function expectSchemaSelfCheck() {
  const dir = makeDir()
  let db = null
  try {
    db = openDb(path.join(dir, 'empty.db'))
    for (const statement of SCHEMA_V3_STATEMENTS) db.exec(statement)
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('kbs','rooms','nodes','edges','documents','attachment_refs','card_assets','trash_items','doc_links','legacy_orphans')").get().n, 10)
    // 根房间每 KB 唯一
    db.prepare("INSERT INTO kbs(id, name, created_at) VALUES ('kb_1', 'K', 1)").run()
    db.prepare("INSERT INTO rooms(id, kb_id, created_at, updated_at) VALUES ('r1', 'kb_1', 1, 1)").run()
    assert.throws(() => db.prepare("INSERT INTO rooms(id, kb_id, created_at, updated_at) VALUES ('r2', 'kb_1', 1, 1)").run(), /UNIQUE/)
    // 同一节点最多一个子房间，但多个 NULL 根房间不冲突
    db.prepare("INSERT INTO nodes(id, room_id, kb_id, name, created_at, updated_at) VALUES ('n1', 'r1', 'kb_1', 'N', 1, 1)").run()
    db.prepare("INSERT INTO rooms(id, kb_id, parent_node_id, created_at, updated_at) VALUES ('r3', 'kb_1', 'n1', 1, 1)").run()
    assert.throws(() => db.prepare("INSERT INTO rooms(id, kb_id, parent_node_id, created_at, updated_at) VALUES ('r4', 'kb_1', 'n1', 1, 1)").run(), /UNIQUE/)
    db.prepare("INSERT INTO kbs(id, name, created_at) VALUES ('kb_2', 'K2', 1)").run()
    db.prepare("INSERT INTO rooms(id, kb_id, created_at, updated_at) VALUES ('r5', 'kb_2', 1, 1)").run()
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
    db.close()
    console.log('  ✓ v3 DDL：10 张核心表 + 根房间/子房间唯一约束 + 外键自检通过')
  } finally {
    try { db?.close() } catch { /* 忽略 */ }
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/** v3 物理布局 → v4：documents 元数据列前置 + doc_links.ref_count 物化列。 */
function expectV3LayoutMigration() {
  const dir = makeDir()
  const file = path.join(dir, 'topomind.db')
  let db = null
  try {
    db = new DatabaseSync(file)
    db.exec('PRAGMA foreign_keys = ON')
    createSchema(db, {})
    db.prepare("INSERT INTO kbs(id, name, sort_order, created_at) VALUES ('kb_1', 'KB', 0, 1)").run()
    db.prepare("INSERT INTO rooms(id, kb_id, created_at, updated_at) VALUES ('room_1', 'kb_1', 1, 1)").run()
    const insertDoc = db.prepare(`INSERT INTO documents(
      id, node_id, legacy_scope, type, title, parent_id, sort_order, version,
      created_at, updated_at, deleted_at, content_json
    ) VALUES (?, ?, ?, 'smart', ?, NULL, ?, 1, 1, 1, NULL, ?)`)
    insertDoc.run('doc_target', null, 'KB', 'Target', 0, '{}')
    insertDoc.run('doc_src', null, 'KB', 'Source', 1, JSON.stringify({
      blocks: [
        { type: 'docLink', props: { docId: 'doc_target' } },
        { type: 'docLink', props: { docId: 'doc_target' } },
      ],
    }))
    db.prepare("INSERT INTO doc_links(src_doc_id, dst_doc_id, kind, ref_count) VALUES ('doc_src', 'doc_target', 'inline', 2)").run()

    // 回退成真实旧 v3 的物理布局：documents 正文列在元数据前、doc_links 无 ref_count。
    db.exec('PRAGMA foreign_keys = OFF')
    db.exec('BEGIN IMMEDIATE')
    db.exec(`CREATE TABLE documents_old (
      id TEXT PRIMARY KEY,
      node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      parent_id TEXT REFERENCES documents_old(id) ON DELETE SET NULL,
      sort_order REAL NOT NULL DEFAULT 0,
      icon TEXT, color TEXT, font_size REAL, font_weight TEXT, font_style TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      content_json TEXT, content_bytes BLOB, mime TEXT, source_name TEXT,
      original_parent_id TEXT, original_document_id TEXT,
      deleted_at INTEGER, legacy_scope TEXT
    )`)
    db.exec(`INSERT INTO documents_old(
      id, node_id, type, title, parent_id, sort_order, icon, color, font_size, font_weight, font_style,
      version, created_at, updated_at, content_json, content_bytes, mime, source_name,
      original_parent_id, original_document_id, deleted_at, legacy_scope
    ) SELECT
      id, node_id, type, title, parent_id, sort_order, icon, color, font_size, font_weight, font_style,
      version, created_at, updated_at, content_json, content_bytes, mime, source_name,
      original_parent_id, original_document_id, deleted_at, legacy_scope
    FROM documents`)
    db.exec('DROP TABLE documents')
    db.exec('ALTER TABLE documents_old RENAME TO documents')
    db.exec('CREATE INDEX idx_docs_node ON documents(node_id)')
    db.exec('CREATE INDEX idx_docs_parent ON documents(node_id, parent_id)')
    db.exec('CREATE INDEX idx_docs_legacy_scope ON documents(legacy_scope)')
    db.exec('CREATE INDEX idx_docs_orphan ON documents(id) WHERE node_id IS NULL')

    db.exec(`CREATE TABLE doc_links_old (
      src_doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      dst_doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      kind TEXT NOT NULL DEFAULT 'inline',
      PRIMARY KEY (src_doc_id, dst_doc_id, kind)
    )`)
    db.exec('INSERT INTO doc_links_old(src_doc_id, dst_doc_id, kind) SELECT src_doc_id, dst_doc_id, kind FROM doc_links')
    db.exec('DROP TABLE doc_links')
    db.exec('ALTER TABLE doc_links_old RENAME TO doc_links')
    db.exec('CREATE INDEX idx_links_dst ON doc_links(dst_doc_id)')
    db.prepare("UPDATE meta SET value = '3' WHERE key = 'schema_version'").run()
    db.exec('COMMIT')
    db.exec('PRAGMA foreign_keys = ON')
    db.close()
    db = null

    // 走真实 openDatabase → createSchema 路径：备份 + 重排 + 补列 + 版本推进到 4。
    const info = openDatabase(dir)
    assert.equal(Number(info.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value), SCHEMA_VERSION)
    assert.equal(SCHEMA_VERSION, 4)
    const docColumns = info.db.prepare("PRAGMA table_info('documents')").all().map((row) => row.name)
    assert.ok(docColumns.indexOf('legacy_scope') < docColumns.indexOf('content_json'), 'legacy_scope 必须在正文前')
    assert.ok(docColumns.indexOf('deleted_at') < docColumns.indexOf('content_json'), 'deleted_at 必须在正文前')
    const linkColumns = info.db.prepare("PRAGMA table_info('doc_links')").all().map((row) => row.name)
    assert.ok(linkColumns.includes('ref_count'), '旧库必须补上 doc_links.ref_count')
    assert.equal(info.db.prepare("SELECT ref_count FROM doc_links WHERE src_doc_id = 'doc_src'").get().ref_count, null, '旧链接先保持 NULL，首次查询回填')
    assert.deepEqual(info.db.prepare('PRAGMA foreign_key_check').all(), [])
    const backups = fs.readdirSync(path.join(dir, 'backups'))
    assert.equal(backups.length, 1)
    assert.match(backups[0], /-v3-topomind\.db$/)
    closeAllDatabases()

    // 首次反链查询走 NULL 回填：引用次数仍必须与正文解析结果一致（2 次），并写回物化列。
    const core = createRepository({ getStorage: () => null })
    const backlinks = core.listDocumentBacklinks(dir, 'doc_target')
    assert.equal(backlinks.length, 1)
    assert.equal(backlinks[0].references, 2)
    assert.equal(backlinks[0].title, 'Source')
    const relations = core.listDocumentRelations(dir, 'doc_src')
    assert.equal(relations.outgoing.length, 1)
    assert.equal(relations.outgoing[0].references, 2)
    assert.equal(core.db(dir).prepare("SELECT ref_count FROM doc_links WHERE src_doc_id = 'doc_src'").get().ref_count, 2, '查询后必须回填 ref_count')
    closeAllDatabases()

    const again = openDatabase(dir)
    assert.equal(Number(again.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value), 4)
    assert.equal(fs.readdirSync(path.join(dir, 'backups')).length, 1, '重开不得重复备份/迁移')
    console.log('  ✓ v3→v4 布局迁移：元数据列前置、ref_count 补列与惰性回填、备份与幂等全部通过')
  } finally {
    try { closeAllDatabases() } catch { /* 忽略 */ }
    try { db?.close() } catch { /* 忽略 */ }
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

console.log('=== DB v3 迁移引擎门禁 ===')
expectSchemaSelfCheck()
expectMigrationSuccess()
expectRollbackOnError()
expectV3LayoutMigration()
console.log('ALL_DB_V3_MIGRATION_CHECKS_PASSED')
