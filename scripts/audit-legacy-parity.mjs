/**
 * 旧目录归档 → SQLite 唯一真源：删除旧档前的**只读**一致性审计。
 *
 *   node scripts/audit-legacy-parity.mjs --work-dir D:/Document/NoteBook
 *   ... --backup-dir D:/Document/NoteBook-Attachments [--out report.json] [--strict]
 *   ... --repair-refs   # 唯一的写模式：幂等补齐漏登记的 attachment_refs
 *
 * Node < 24 需加 --experimental-sqlite。默认以 readOnly 方式打开 topomind.db，
 * 绝不写库、绝不删除/移动任何文件；只输出报告，退出码 1 表示「不可删」。
 * --repair-refs 只做 INSERT OR IGNORE 补登记，不改任何既有行（可反复运行）。
 *
 * 判定口径（关键）：旧档是冻结归档，DB 是持续使用的真源，所以**不做双向相等**，
 * 只做「旧档 ⊆ DB」的覆盖性检查 + 差异归因：
 *   - missing / 结构性差异 / 字节不一致  → 硬失败（删除后不可恢复，禁止删）
 *   - 迁移后新增或编辑造成的漂移        → 仅报告，不阻塞删除（--strict 下转为硬失败）
 *
 * 与 migrate-to-sqlite.mjs --verify 的区别：
 *   1. 补上 documents 正文 (content_json) 与导入型字节 (content_bytes) 的逐字节对拍；
 *   2. 附件 key 用「节点作用域」口径，不把 `_docs` 算进 scope（旧脚本会 100% 误报）；
 *   3. 图 golden 差异归因到 zoom/pan 漂移 vs 结构丢失；
 *   4. 补 kbs / app_config / 迁移戳 / 完整性 / 删除清单。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { createGraphMetaService, graphMetaComparisonKey } from '../electron/services/graph-meta-service.js'
import { readGraphMeta } from '../electron/db/util.js'
import { SCHEMA_VERSION } from '../electron/db/schema.js'
import { kbPathSegment, logicalRoomPath, docScopeOf } from '../electron/db/room-ids.js'
import { storageKeyFromAttachmentRef, attachmentRefFromStorageKey } from '../electron/services/storage/storage-key.js'

const args = process.argv.slice(2)
const arg = (name, fallback = '') => {
  const i = args.indexOf(name)
  return i >= 0 ? (args[i + 1] || '') : fallback
}
const ROOT = path.resolve(arg('--work-dir'))
if (!arg('--work-dir') || !fs.existsSync(ROOT)) throw new Error('请用 --work-dir 指向有效工作区')
const KBS = path.join(ROOT, 'kbs')
const DB_FILE = path.join(ROOT, 'topomind.db')
const STRICT = args.includes('--strict')
const REPAIR = args.includes('--repair-refs')
const OUT = arg('--out')
let BACKUP = arg('--backup-dir')
if (!BACKUP) {
  const guess = path.join(path.dirname(ROOT), `${path.basename(ROOT)}-Attachments`)
  if (fs.existsSync(path.join(guess, 'manifest.json'))) BACKUP = guess
}
if (!fs.existsSync(KBS)) throw new Error(`旧档目录不存在: ${KBS}（可能已删除）`)
if (!fs.existsSync(DB_FILE)) throw new Error(`SQLite 真源不存在: ${DB_FILE}`)

const db = new DatabaseSync(DB_FILE, { readOnly: !REPAIR })
const hard = []
const drift = []
const info = []
const fail = (type, detail) => hard.push({ type, ...detail })
const note = (type, detail) => drift.push({ type, ...detail })
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex')
const readJson = (file, fallback = {}) => {
  if (!fs.existsSync(file)) return fallback
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}
const count = (table, where = '') => db.prepare(`SELECT COUNT(*) n FROM ${table}${where}`).get().n
const cap = (list, n = 12) => list.slice(0, n)

/** 遍历逻辑目录树，跳过旧档内部目录（与 migrate-legacy.js 的收集器同口径）。 */
const SKIP = new Set(['_graph', '_docs', '_attach', '_files', 'assets', 'node_modules'])
function walkScopes(visit, root = KBS, rel = '') {
  let entries = []
  try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { return }
  visit(root, rel)
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP.has(entry.name)) continue
    walkScopes(visit, path.join(root, entry.name), rel ? `${rel}/${entry.name}` : entry.name)
  }
}

// ---------------------------------------------------------------- 库健康
const metaRows = db.prepare('SELECT key, value FROM meta').all()
const meta = Object.fromEntries(metaRows.map((r) => [r.key, r.value]))
const integrity = db.prepare('PRAGMA integrity_check').get()?.integrity_check
const tables = Object.fromEntries([
  'kbs', 'rooms', 'nodes', 'edges', 'documents', 'attachment_refs',
  'trash_items', 'doc_links', 'learning_stats', 'app_config', 'doc_fts',
].map((t) => [t, count(t)]))
if (integrity !== 'ok') fail('db-integrity', { integrity })
if (Number(meta.schema_version) < 1 || Number(meta.schema_version) > SCHEMA_VERSION) {
  fail('schema-version', { value: meta.schema_version ?? null, expected: SCHEMA_VERSION })
}
if (meta.asset_key_namespace !== 'path-v1') fail('asset-namespace', { value: meta.asset_key_namespace ?? null })
if (!meta.legacy_migrated_at) fail('no-migration-stamp', { hint: '没有迁移戳，日后恢复归档会被 legacy-bootstrap 重复导入' })
info.push({ type: 'database', integrity, migratedAt: meta.legacy_migrated_at ?? null, tables })

// ---------------------------------------------------------------- 配置 / kbs
const CONFIG_WHITELIST = [
  'edgeDefaultsVersion', 'defaultEdgeStyle', 'defaultNodeStyle', 'defaultNodeSize',
  'nodeStyleTemplates', 'defaultEditorStyle', 'edgeRelations', 'showEdgeRelationLabels',
  'nodeConnectHandlesEnabled', 'roomProfiles', 'roomZoomModes', 'roomCanvasRulers',
  'roomNewNodeSizes', 'pasteImportNodeSize', 'kbCovers', 'kbCoverOffsets', 'kbOrder',
]
const legacyConfig = readJson(path.join(ROOT, '_config.json'), {})
const appConfig = Object.fromEntries(db.prepare('SELECT key, value_json FROM app_config').all()
  .map((r) => [r.key, r.value_json]))
for (const key of CONFIG_WHITELIST) {
  if (legacyConfig[key] === undefined) continue
  if (appConfig[key] === undefined) fail('config-key-missing', { key })
  else if (JSON.stringify(legacyConfig[key]) !== JSON.stringify(JSON.parse(appConfig[key]))) {
    note('config-value-changed', { key })
  }
}
const unmigratedConfigKeys = Object.keys(legacyConfig)
  .filter((k) => !CONFIG_WHITELIST.includes(k))
info.push({ type: 'config', appConfigKeys: Object.keys(appConfig).length,
  unmigratedConfigKeys, hint: '这些键仍只存在于 _config.json，不可删该文件' })

const legacyKbNames = fs.readdirSync(KBS, { withFileTypes: true })
  .filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'images')
  .map((e) => e.name)
const dbKbNames = db.prepare('SELECT id, name, legacy_id FROM kbs WHERE deleted_at IS NULL').all().map(kbPathSegment)
const missingKbs = legacyKbNames.filter((n) => !dbKbNames.includes(n))
if (missingKbs.length) fail('kb-missing', { names: cap(missingKbs) })
info.push({ type: 'kbs', legacy: legacyKbNames.length, database: dbKbNames.length, missing: missingKbs.length })

// ---------------------------------------------------------------- 房间 / 节点 / 边（图 golden）
const legacyService = createGraphMetaService({
  ensureDir: () => {},
  graphFilePath: (dir) => path.join(dir, '_graph.json'),
  joinPath: (...parts) => path.join(...parts),
  readJsonFile: (file) => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {},
  requireValidWorkDir: (dir) => path.resolve(dir),
  resolveKbsPath: (dir, rel) => path.resolve(KBS, String(rel || '').replace(/\\/g, '/')),
  writeJsonFile: () => { throw new Error('只读审计') },
})
const rooms = []
walkScopes((dir, rel) => { if (fs.existsSync(path.join(dir, '_graph.json'))) rooms.push(rel) })
// v3：房间层级由 parent_node_id 表达，逻辑房间键由当前层级实时合成。
const dbRoomKeys = new Set(db.prepare('SELECT id FROM rooms').all().map((r) => logicalRoomPath(db, r.id)))
const missingRooms = rooms.filter((r) => !dbRoomKeys.has(r))
if (missingRooms.length) fail('room-missing', { rooms: cap(missingRooms) })

const goldenMismatch = []
const zoomDrift = []
let legacyNodes = 0
let legacyEdges = 0
for (const room of rooms) {
  const a = legacyService.readGraphMeta(ROOT, room)
  const b = readGraphMeta(db, room)
  legacyNodes += Object.keys(a.children || {}).length
  legacyEdges += (a.edges || []).length
  if (graphMetaComparisonKey(a) === graphMetaComparisonKey(b)) continue
  // 剥离镜头字段后仍不一致 = 结构差异（丢节点 / 丢边 / 字段被改）
  const strip = (m) => { const c = { ...m }; delete c.zoom; delete c.pan; return graphMetaComparisonKey(c) }
  if (strip(a) !== strip(b)) {
    const ca = Object.keys(a.children || {})
    const cb = Object.keys(b.children || {})
    const ea = new Set((a.edges || []).map((e) => e.id))
    const eb = new Set((b.edges || []).map((e) => e.id))
    fail('graph-structural-diff', {
      room,
      legacyOnlyNodes: cap(ca.filter((k) => !cb.includes(k))),
      legacyOnlyEdges: cap([...ea].filter((k) => !eb.has(k))),
      dbOnlyNodes: cap(cb.filter((k) => !ca.includes(k))),
      dbOnlyEdges: cap([...eb].filter((k) => !ea.has(k))),
    })
    goldenMismatch.push(room)
  } else {
    zoomDrift.push({ room, legacyZoom: a.zoom ?? null, dbZoom: b.zoom ?? null,
      legacyPan: a.pan ?? null, dbPan: b.pan ?? null })
    note('camera-drift', { room })
  }
}
const dbNodes = count('nodes', ' WHERE deleted_at IS NULL')
const dbEdges = count('edges')
if (legacyNodes > dbNodes) fail('node-count-short', { legacy: legacyNodes, database: dbNodes })
if (legacyEdges > dbEdges) fail('edge-count-short', { legacy: legacyEdges, database: dbEdges })
info.push({ type: 'graph', rooms: rooms.length, missingRooms: missingRooms.length,
  goldenMismatch, zoomDrift: zoomDrift.length, nodes: { legacy: legacyNodes, database: dbNodes },
  edges: { legacy: legacyEdges, database: dbEdges } })

// ---------------------------------------------------------------- 文档（正文 + 导入型字节）
const docScopes = []
walkScopes((dir, rel) => { if (fs.existsSync(path.join(dir, '_docs', 'tree.json'))) docScopes.push(rel) })
const getDoc = db.prepare('SELECT * FROM documents WHERE id = ?')
const DOC_TEXT_FILE = /\.(tdoc|tmind|cardspec|timg|exdraw)\.json$/
let checkedDocs = 0
let missingDocs = 0
let bodyChanged = 0
let payloadChecked = 0
let payloadMismatch = 0
const docMissingSamples = []
const payloadSamples = []

for (const rel of docScopes) {
  const docsDir = path.join(KBS, rel, '_docs')
  const scope = rel || '__ROOT__'
  const manifest = readJson(path.join(docsDir, 'tree.json'), {})
  const docs = manifest?.version === 2 && manifest.documents && !Array.isArray(manifest.documents)
    ? manifest.documents
    : Object.fromEntries((Array.isArray(manifest?.documents) ? manifest.documents : [])
      .map((item, index) => [item?.id || `doc_${index}`, item]))
  for (const [id, item] of Object.entries(docs)) {
    if (!item || typeof item !== 'object') continue
    checkedDocs += 1
    const row = getDoc.get(String(id))
    if (!row) {
      missingDocs += 1
      if (docMissingSamples.length < 12) docMissingSamples.push({ scope, id, title: item.title })
      continue
    }
    // 正文：迁移器按 utf8 原文写入 content_json
    const file = path.join(docsDir, path.basename(String(item.path || '')))
    if (fs.existsSync(file)) {
      const text = fs.readFileSync(file, 'utf8')
      if (text !== (row.content_json ?? '')) {
        bodyChanged += 1
        note('document-body-changed', { scope, id })
      }
    }
    // 导入型文档：payload 原样字节进 content_bytes
    try {
      const descriptor = JSON.parse(row.content_json || '{}')
      const payloadPath = descriptor?.payload?.path
      const legacyText = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '{}'
      const legacyDescriptor = JSON.parse(legacyText)
      const legacyPayload = legacyDescriptor?.payload?.path
      const candidate = (String(payloadPath || legacyPayload || '').startsWith('_files/'))
        ? String(payloadPath || legacyPayload) : null
      if (candidate) {
        const payloadFile = path.join(docsDir, candidate.replace(/\\/g, '/'))
        if (fs.existsSync(payloadFile)) {
          payloadChecked += 1
          const fromDisk = fs.readFileSync(payloadFile)
          const fromDb = row.content_bytes == null ? Buffer.alloc(0) : Buffer.from(row.content_bytes)
          if (sha(fromDisk) !== sha(fromDb)) {
            payloadMismatch += 1
            if (payloadSamples.length < 12) payloadSamples.push({ scope, id, file: candidate,
              diskSha: sha(fromDisk).slice(0, 16), dbSha: sha(fromDb).slice(0, 16) })
          }
        }
      }
    } catch { /* 坏档不参与字节对拍 */ }
  }
}
if (missingDocs) fail('document-missing', { count: missingDocs, samples: docMissingSamples })
if (payloadMismatch) fail('document-bytes-mismatch', { count: payloadMismatch, samples: payloadSamples })
if (STRICT && bodyChanged) fail('strict-document-body-changed', { count: bodyChanged })
info.push({ type: 'documents', scopes: docScopes.length, legacyDocuments: checkedDocs,
  database: tables.documents, missing: missingDocs, bodyChanged,
  payloadsChecked: payloadChecked, payloadBytesMismatch: payloadMismatch,
  ftsRows: tables.doc_fts })

// ---------------------------------------------------------------- 附件引用 / COS 对象
const legacyAttach = new Set()
walkScopes((dir, rel) => {
  const attachDir = path.join(dir, '_attach')
  if (!fs.existsSync(attachDir)) return
  for (const entry of fs.readdirSync(attachDir, { withFileTypes: true })) {
    if (entry.isFile()) legacyAttach.add(storageKeyFromAttachmentRef(rel || '__ROOT__', `_attach/${entry.name}`))
  }
})
const docRefKeys = new Set()
for (const rel of docScopes) {
  const scope = rel || '__ROOT__'
  const docsDir = path.join(KBS, rel, '_docs')
  for (const entry of fs.readdirSync(docsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !DOC_TEXT_FILE.test(entry.name)) continue
    try {
      const text = fs.readFileSync(path.join(docsDir, entry.name), 'utf8')
      for (const match of text.matchAll(/_attach\/[^"\\]+/g)) {
        docRefKeys.add(storageKeyFromAttachmentRef(scope, match[0]))
      }
    } catch { /* 坏档跳过 */ }
  }
}
const legacyKeys = new Set([...legacyAttach, ...docRefKeys])
const dbKeys = new Set([
  ...db.prepare('SELECT blob_key FROM attachment_refs WHERE deleted_at IS NULL').all().map((r) => r.blob_key),
  ...db.prepare("SELECT blob_key FROM legacy_orphans WHERE kind = 'attachment_ref' AND blob_key IS NOT NULL").all().map((r) => r.blob_key),
])
const missingKeys = [...legacyKeys].filter((k) => !dbKeys.has(k))
if (missingKeys.length && !REPAIR) fail('attachment-key-missing', { count: missingKeys.length, samples: cap(missingKeys) })
const attachInfo = { type: 'attachments', physicalFiles: legacyAttach.size,
  docReferences: docRefKeys.size, legacyKeys: legacyKeys.size,
  databaseKeys: dbKeys.size, missing: missingKeys.length,
  dbOnlyKeys: [...dbKeys].filter((k) => !legacyKeys.has(k)).length }

let cosInfo = null
let repaired = 0
const manifestFile = BACKUP ? path.join(BACKUP, 'manifest.json') : ''
const manifestData = manifestFile && fs.existsSync(manifestFile) ? readJson(manifestFile, {}) : {}
const manifestItems = Array.isArray(manifestData.items) ? manifestData.items : []
if (REPAIR && missingKeys.length) {
  const byKey = new Map(manifestItems.map((i) => [i.key, i]))
  const insert = db.prepare(`INSERT OR IGNORE INTO attachment_refs(node_id, ref, blob_key, size, mime, sha256, mtime, deleted_at, legacy_scope)
    VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`)
  const insertOrphan = db.prepare(`INSERT INTO legacy_orphans(kind, legacy_scope, ref_id, blob_key, note, src_json, created_at)
    VALUES ('attachment_ref', ?, ?, ?, ?, ?, ?)`)
  const timestamp = Date.now()
  for (const key of missingKeys) {
    let ref
    try { ref = attachmentRefFromStorageKey(key) } catch { continue }
    const scope = key.slice(0, -(ref.length + 1)) || '__ROOT__'
    const item = byKey.get(key)
    const nodeId = docScopeOf(db, scope).nodeId
    if (nodeId) insert.run(nodeId, ref, key, item?.size ?? 0, null, item?.sha256 ?? null, timestamp, scope)
    else insertOrphan.run(scope, ref, key, 'repair-refs', JSON.stringify({ scope, ref, key }), timestamp)
    repaired += 1
  }
  info.push({ type: 'repair', inserted: repaired, mode: 'INSERT OR IGNORE（不覆盖既有行）' })
}
if (manifestFile && fs.existsSync(manifestFile)) {
  const manifest = manifestData
  const items = manifestItems
  const cosKeys = new Set(items.map((i) => i.key))
  const dbNotInCos = [...dbKeys].filter((k) => !cosKeys.has(k))
  const cosNotInDb = [...cosKeys].filter((k) => !dbKeys.has(k))
  cosInfo = { type: 'cos-manifest', snapshotCount: items.length,
    snapshotBytes: manifest.bytes ?? null, dbKeysNotInSnapshot: dbNotInCos.length,
    snapshotKeysNotInDb: cosNotInDb.length,
    samples: cap(dbNotInCos),
    hint: 'manifest 是 COS 上云快照（业务 key，不含 keyPrefix）；dbKeysNotInSnapshot 通常是上云后新上传的附件' }
}
info.push(attachInfo)
if (cosInfo) info.push(cosInfo)

// ---------------------------------------------------------------- 删除清单（只读统计）
let kbsFiles = 0
let kbsBytes = 0
const countFiles = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name)
    if (entry.isDirectory()) countFiles(p)
    else if (entry.isFile()) { kbsFiles += 1; kbsBytes += fs.statSync(p).size }
  }
}
countFiles(KBS)
const keep = ['_config.json', 'topomind.db', 'topomind.db-wal', 'topomind.db-shm',
  '.topomind', 'logs', 'learning_stats', '.trash', '.git', 'backups']
const presentKeep = keep.filter((name) => fs.existsSync(path.join(ROOT, name)))
info.push({ type: 'deletion-plan', deletable: [path.join(ROOT, 'kbs')],
  kbsFiles, kbsBytes, keep: presentKeep,
  hint: '只删 kbs/ 子树；_config.json 仍承载 storage/windowState 等主进程独占段' })

// ---------------------------------------------------------------- 汇总
const report = {
  workDir: ROOT, backupDir: BACKUP || null, strict: STRICT, repairMode: REPAIR,
  repairedRefs: repaired,
  verdict: hard.length ? 'DO_NOT_DELETE' : 'SAFE_TO_DELETE',
  hardFailures: hard, driftCount: drift.length, driftSamples: cap(drift), info,
}
console.log(JSON.stringify(report, null, 2))
if (OUT) fs.writeFileSync(path.resolve(OUT), JSON.stringify(report, null, 2), 'utf8')
db.close()
if (hard.length) {
  console.error(`\nAUDIT_FAILED ${hard.length} 项硬失败：旧档中仍有 SQLite 缺失或字节不一致的数据，禁止删除。`)
  process.exit(1)
}
console.error(`\nAUDIT_PASSED 覆盖性检查通过（${drift.length} 项迁移后漂移已归类为预期差异）。`)
