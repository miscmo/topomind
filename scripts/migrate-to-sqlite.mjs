/**
 * 旧目录知识库 → SQLite 唯一真源 一次性迁移 CLI。
 *
 *   node scripts/migrate-to-sqlite.mjs --work-dir <工作区>            # dry-run，只读统计
 *   node scripts/migrate-to-sqlite.mjs --work-dir <工作区> --apply     # 写入 topomind.db
 *   node scripts/migrate-to-sqlite.mjs --work-dir <工作区> --verify    # 迁移后 golden 复核
 *
 * 红线：assetScope 冻结为旧 cardPath；COS 对象零搬迁（key 由 path-v1 生成）。
 * 旧 kbs/ 目录树保留为只读归档，任何运行时能力都不再读它。
 */
import fs from 'node:fs'
import path from 'node:path'
import { importLegacyWorkspace } from './legacy/migrate-legacy.js'
import { openDatabase, closeAllDatabases, inspectDatabase } from '../electron/db/connection.js'
import { readGraphMeta } from '../electron/db/util.js'
import { createGraphMetaService, graphMetaComparisonKey } from '../electron/services/graph-meta-service.js'
import { storageKeyFromAttachmentRef } from '../electron/services/storage/storage-key.js'

const args = process.argv.slice(2)
const getArg = (name) => {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}
const workDir = getArg('--work-dir')
if (!workDir) {
  console.error('用法: node scripts/migrate-to-sqlite.mjs --work-dir <工作区> [--apply] [--verify]')
  process.exit(2)
}
const root = path.resolve(workDir)
const apply = args.includes('--apply')
const verify = args.includes('--verify') || apply
const kbsDir = path.join(root, 'kbs')

if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error(`工作区不存在: ${root}`)
if (!fs.existsSync(kbsDir)) throw new Error(`旧知识库目录不存在（是否已迁移？）: ${kbsDir}`)

/** 收集旧档里的附件引用，用于比对 COS key 集合逐字节一致。 */
function legacyAttachmentKeys() {
  const result = new Set()
  const walk = (dir, rel) => {
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name === '_attach') {
        const scope = rel || '__ROOT__'
        for (const name of fs.readdirSync(path.join(dir, entry.name))) {
          if (fs.statSync(path.join(dir, entry.name, name)).isFile()) {
            result.add(storageKeyFromAttachmentRef(scope, `_attach/${name}`))
          }
        }
        continue
      }
      if (entry.name.startsWith('.') || ['_graph', '_docs', 'assets', 'node_modules'].includes(entry.name)) continue
      walk(path.join(dir, entry.name), rel ? `${rel}/${entry.name}` : entry.name)
    }
  }
  walk(kbsDir, '')
  // 文档正文里的引用（COS 已上云、本地无原件的场景）
  const docsWalk = (dir) => {
    for (const entry of fs.readdirSync(dir ? dir : kbsDir, { withFileTypes: true })) {
      const base = dir || kbsDir
      const p = path.join(base, entry.name)
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.') && entry.name !== 'node_modules') docsWalk(p)
      } else if (/\.(tdoc|tmind|cardspec|timg|exdraw)\.json$/.test(entry.name)) {
        try {
          const text = fs.readFileSync(p, 'utf8')
          for (const match of text.matchAll(/_attach\/[^"\\]+/g)) {
            let scope = path.relative(kbsDir, path.dirname(p)).split(path.sep).join('/') || '__ROOT__'
            // 文档正文里的 `_attach/` 是相对节点作用域，`_docs` 不算进 scope。
            if (scope.endsWith('/_docs')) scope = scope.slice(0, -'/_docs'.length)
            else if (scope === '_docs') scope = '__ROOT__'
            result.add(storageKeyFromAttachmentRef(scope, match[0]))
          }
        } catch { /* 坏档跳过 */ }
      }
    }
  }
  docsWalk('')
  return result
}

// 独立 --verify：只读复核「旧档读法 == SQLite 组装」以及 COS key 集合，不写任何数据。
if (args.includes('--verify') && !apply) {
  const conn = openDatabase(root)
  const service = createGraphMetaService({
    ensureDir: () => {},
    graphFilePath: (dir) => path.join(dir, '_graph.json'),
    joinPath: (...parts) => path.join(...parts),
    readJsonFile: (file) => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {},
    requireValidWorkDir: (dir) => path.resolve(dir),
    resolveKbsPath: (dir, rel) => path.resolve(kbsDir, String(rel || '')),
    writeJsonFile: () => { throw new Error('只读复核') },
  })
  const rooms = []
  const walkRooms = (dir, rel) => {
    if (fs.existsSync(path.join(dir, '_graph.json'))) rooms.push(rel)
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.startsWith('.') && !['_graph', '_docs', '_attach', 'assets'].includes(entry.name)) {
        walkRooms(path.join(dir, entry.name), rel ? `${rel}/${entry.name}` : entry.name)
      }
    }
  }
  walkRooms(kbsDir, '')
  const mismatches = rooms.filter((room) =>
    graphMetaComparisonKey(service.readGraphMeta(root, room)) !== graphMetaComparisonKey(readGraphMeta(conn.db, room)))
  const dbKeys = new Set([
    ...conn.db.prepare('SELECT blob_key FROM attachment_refs WHERE deleted_at IS NULL').all().map((r) => r.blob_key),
    ...conn.db.prepare("SELECT blob_key FROM legacy_orphans WHERE kind = 'attachment_ref' AND blob_key IS NOT NULL").all().map((r) => r.blob_key),
  ])
  const legacyKeys = legacyAttachmentKeys()
  const missing = Array.from(legacyKeys).filter((key) => !dbKeys.has(key))
  console.log(JSON.stringify({ mode: 'verify', workDir: root, rooms: rooms.length,
    mismatches, cosKeyGolden: { legacy: legacyKeys.size, database: dbKeys.size, missing: missing.length } }, null, 2))
  closeAllDatabases()
  if (mismatches.length || missing.length) process.exit(1)
  process.exit(0)
}

if (!apply) {
  const rooms = []
  const walk = (dir, rel) => {
    if (fs.existsSync(path.join(dir, '_graph.json'))) rooms.push(rel)
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.startsWith('.') && !['_graph', '_docs', '_attach', '_files', 'assets'].includes(entry.name)) {
        walk(path.join(dir, entry.name), rel ? `${rel}/${entry.name}` : entry.name)
      }
    }
  }
  walk(kbsDir, '')
  const keys = legacyAttachmentKeys()
  console.log(JSON.stringify({
    mode: 'dry-run', workDir: root, rooms: rooms.length,
    attachmentKeys: keys.size,
    sampleKeys: Array.from(keys).slice(0, 5),
    databaseExists: fs.existsSync(path.join(root, 'topomind.db')),
  }, null, 2))
  process.exit(0)
}

const stats = importLegacyWorkspace(root, {
  verify,
  keyFor: (scope, ref) => storageKeyFromAttachmentRef(scope, ref),
})
const conn = openDatabase(root)
const dbKeys = new Set([
  ...conn.db.prepare('SELECT blob_key FROM attachment_refs WHERE deleted_at IS NULL').all().map((row) => row.blob_key),
  ...conn.db.prepare("SELECT blob_key FROM legacy_orphans WHERE kind = 'attachment_ref' AND blob_key IS NOT NULL").all().map((row) => row.blob_key),
])
const legacyKeys = legacyAttachmentKeys()
const missing = Array.from(legacyKeys).filter((key) => !dbKeys.has(key))
console.log(JSON.stringify({
  mode: 'apply', workDir: root, ...stats,
  schemaVersion: inspectDatabase(root).version,
  cosKeyGolden: { legacy: legacyKeys.size, database: dbKeys.size, missing: missing.length, samples: missing.slice(0, 5) },
}, null, 2))
closeAllDatabases()
if (stats.mismatches.length || missing.length) process.exit(1)
