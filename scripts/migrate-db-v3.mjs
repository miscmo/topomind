#!/usr/bin/env node
/**
 * DB v2 → v3（纯 ID 模型）迁移 CLI。
 *
 * 默认只作用于显式 --db 指定的数据库文件；迁移前自动 checkpoint + 备份快照
 * （<db>.pre-v3-<时间>.bak），备份失败即中止；迁移失败事务整体回滚，旧库不变。
 * 设计真源：docs/design/db-v3-pure-id.md §6。
 *
 * 用法：
 *   node scripts/migrate-db-v3.mjs --db "<topomind.db 路径>" [--json] [--no-backup]
 *   node scripts/migrate-db-v3.mjs --work-dir "<工作区目录>" [--json]
 * 退出码：0 成功；1 迁移/校验失败；2 参数或前置条件错误。
 */
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { migrateV2ToV3 } from '../electron/db/migrations/v2-to-v3.js'

const args = process.argv.slice(2)
const jsonMode = args.includes('--json')
const noBackup = args.includes('--no-backup')
const argValue = (flag) => {
  const index = args.indexOf(flag)
  return index >= 0 ? String(args[index + 1] ?? '') : ''
}
const workDir = argValue('--work-dir')
let dbFile = argValue('--db') || (workDir ? path.join(workDir, 'topomind.db') : '')
if (!dbFile) {
  console.error('用法: node scripts/migrate-db-v3.mjs --db "<topomind.db 路径>" | --work-dir "<工作区目录>" [--json] [--no-backup]')
  process.exit(2)
}
dbFile = path.resolve(dbFile)
if (!fs.existsSync(dbFile)) {
  console.error(`找不到数据库文件: ${dbFile}`)
  process.exit(2)
}

function verifyV3(database) {
  const get = (sql) => database.prepare(sql).get()
  const all = (sql) => database.prepare(sql).all()
  const version = Number(get("SELECT value FROM meta WHERE key = 'schema_version'")?.value ?? 0)
  const integrity = get('PRAGMA integrity_check')?.integrity_check
  const fkErrors = all('PRAGMA foreign_key_check')
  const badKbIds = Number(get("SELECT COUNT(*) AS n FROM kbs WHERE id NOT LIKE 'kb\\_%' ESCAPE '\\'")?.n ?? 0)
  const badRoomIds = Number(get("SELECT COUNT(*) AS n FROM rooms WHERE id NOT LIKE 'room\\_%' ESCAPE '\\'")?.n ?? 0)
  const counts = {}
  for (const table of ['kbs', 'rooms', 'nodes', 'edges', 'documents', 'attachment_refs', 'card_assets', 'trash_items', 'doc_links', 'doc_fts', 'legacy_orphans', 'ai_patch_proposals']) {
    const exists = Boolean(database.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type IN ('table','view') AND name = ?").get(table))
    counts[table] = exists ? Number(database.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n) : null
  }
  return { version, integrity, fkErrors: fkErrors.length, badKbIds, badRoomIds, counts, ok: version === 3 && integrity === 'ok' && fkErrors.length === 0 && badKbIds === 0 && badRoomIds === 0 }
}

let exitCode = 0
let database = null
try {
  const database0 = new DatabaseSync(dbFile)
  database0.exec('PRAGMA busy_timeout = 5000')
  try {
    database0.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } catch { /* 非 WAL 或只读副本时忽略 */ }
  const version = Number(database0.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value ?? 0)
  if (version !== 2) {
    console.error(`[迁移中止] schema_version = ${version}，本工具只处理 v2 旧库`)
    database0.close()
    process.exit(2)
  }

  let backupFile = ''
  if (!noBackup) {
    backupFile = `${dbFile}.pre-v3-${new Date().toISOString().replace(/[:.]/g, '-')}.bak`
    const escaped = backupFile.replace(/'/g, "''")
    database0.exec(`VACUUM INTO '${escaped}'`)
    if (!fs.existsSync(backupFile) || fs.statSync(backupFile).size === 0) {
      database0.close()
      throw new Error(`备份失败，已中止迁移: ${backupFile}`)
    }
  }
  database = database0
  const stats = migrateV2ToV3(database)
  const verification = verifyV3(database)
  try { database.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch { /* 忽略 */ }
  database.close()
  database = null
  if (!verification.ok) {
    exitCode = 1
    if (jsonMode) console.log(JSON.stringify({ ok: false, dbFile, backupFile, stats, verification }, null, 2))
    else console.error(`[迁移后校验失败]\n${JSON.stringify(verification, null, 2)}`)
  } else if (jsonMode) {
    console.log(JSON.stringify({ ok: true, dbFile, backupFile, stats, verification }, null, 2))
  } else {
    console.log('=== TopoMind DB v2 → v3 迁移完成 ===')
    console.log(`数据库: ${dbFile}`)
    console.log(`备份:   ${backupFile || '(已跳过)'}`)
    console.log(`规模: kbs ${verification.counts.kbs} · rooms ${verification.counts.rooms} · nodes ${verification.counts.nodes} · edges ${verification.counts.edges}`)
    console.log(`      documents ${verification.counts.documents} · attachment_refs ${verification.counts.attachment_refs} · trash_items ${verification.counts.trash_items}`)
    console.log(`      doc_links ${verification.counts.doc_links} · doc_fts ${verification.counts.doc_fts} · legacy_orphans ${verification.counts.legacy_orphans}`)
    console.log(`房间: 旧 ${stats.rooms.old} → 新 ${stats.rooms.kept}（根 ${stats.rooms.roots}，归并组 ${stats.rooms.mergedGroups} / 合并行 ${stats.rooms.mergedRows}，丢弃空占位 ${stats.rooms.dropped}，按需合成 ${stats.rooms.synthesized}，根兜底 ${stats.rooms.fallbackRoot}）`)
    console.log(`文档: 孤儿 ${stats.documents.orphaned} · 父引用修复 ${stats.documents.reparented} · 附件孤儿 ${stats.attachments.orphaned}`)
    console.log(`校验: schema_version=${verification.version} integrity=${verification.integrity} foreign_key_check=${verification.fkErrors} 异常KB/房间前缀=${verification.badKbIds}/${verification.badRoomIds}`)
    console.log('结论: PASS')
  }
} catch (error) {
  try { database?.close() } catch { /* 忽略 */ }
  console.error(`[迁移失败] ${error?.stack || error}`)
  exitCode = 1
}
process.exit(exitCode)
