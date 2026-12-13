/**
 * 旧目录 → SQLite 一次性导入器（迁移期专用，运行时不参与）。
 *
 * 这是全项目**唯一**允许按旧目录语义读知识库数据的地方：迁移完成后
 * `_config.json` 只保留 storage / windowState 等主进程独占段，`kbs/` 目录树
 * 保留为只读归档，任何 db:* 能力都不再读它。
 *
 * 红线：assetScope 冻结为旧 cardPath（相对 kbs 的路径），COS key 逐字节不变。
 */
import nodeFs from 'node:fs'
import nodePath from 'node:path'
import { createGraphMetaService, graphMetaComparisonKey } from '../services/graph-meta-service.js'
import { readAppConfigFile } from '../services/workspace-config-io.js'
import { storageKeyFromAttachmentRef } from '../services/storage/storage-key.js'
import { openDatabase } from './connection.js'
import { childToRow, edgeToRow, indexDocumentContent, readGraphMeta, normalizeRoomKey, now, NODE_UPSERT_SQL } from './util.js'

const CONFIG_WHITELIST = [
  'edgeDefaultsVersion', 'defaultEdgeStyle', 'defaultNodeStyle', 'defaultNodeSize',
  'nodeStyleTemplates', 'defaultEditorStyle', 'edgeRelations', 'showEdgeRelationLabels',
  'nodeConnectHandlesEnabled', 'roomProfiles', 'roomZoomModes', 'roomCanvasRulers',
  'roomNewNodeSizes', 'pasteImportNodeSize', 'kbCovers', 'kbCoverOffsets', 'kbOrder',
]

const readJson = (file, fallback = {}) => {
  if (!nodeFs.existsSync(file)) return fallback
  try { return JSON.parse(nodeFs.readFileSync(file, 'utf8')) } catch { return fallback }
}

function legacyGraphService(kbsDir) {
  const graphFile = (dir) => nodePath.join(dir, '_graph.json')
  return createGraphMetaService({
    ensureDir: (dir) => nodeFs.mkdirSync(dir, { recursive: true }),
    graphFilePath: graphFile,
    joinPath: (...parts) => nodePath.join(...parts),
    readJsonFile: readJson,
    requireValidWorkDir: (root) => nodePath.resolve(root),
    resolveKbsPath: (root, rel) => nodePath.resolve(kbsDir, String(rel || '').replace(/\\/g, '/')),
    writeJsonFile: () => { throw new Error('迁移器只读旧档') },
  })
}

/** 收集所有房间逻辑键（含根）：有 _graph.json / _graph/ 的目录。 */
function collectRooms(kbsDir) {
  const rooms = []
  const walk = (dir, rel) => {
    let entries = []
    try { entries = nodeFs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    if (nodeFs.existsSync(nodePath.join(dir, '_graph.json'))) rooms.push(rel)
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name.startsWith('.') || ['_graph', '_docs', '_attach', '_files', 'assets', 'node_modules'].includes(entry.name)) continue
      walk(nodePath.join(dir, entry.name), rel ? `${rel}/${entry.name}` : entry.name)
    }
  }
  walk(kbsDir, '')
  return rooms
}

/** 收集所有带 `_docs` 的逻辑作用域：旧档文档挂在节点目录，未必有 `_graph.json`。 */
function collectDocScopes(kbsDir) {
  const scopes = []
  const walk = (dir, rel) => {
    let entries = []
    try { entries = nodeFs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    if (nodeFs.existsSync(nodePath.join(dir, '_docs', 'tree.json'))) scopes.push(rel)
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name.startsWith('.') || ['_graph', '_docs', '_attach', '_files', 'assets', 'node_modules'].includes(entry.name)) continue
      walk(nodePath.join(dir, entry.name), rel ? `${rel}/${entry.name}` : entry.name)
    }
  }
  walk(kbsDir, '')
  return scopes
}

/** 物理 `_attach` 目录里的附件也要登记引用；COS 字节零搬迁。 */
function collectAttachmentScopes(kbsDir) {
  const scopes = []
  const walk = (dir, rel) => {
    let entries = []
    try { entries = nodeFs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    const attachDir = nodePath.join(dir, '_attach')
    if (nodeFs.existsSync(attachDir)) {
      const files = []
      for (const entry of nodeFs.readdirSync(attachDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue
        const stat = nodeFs.statSync(nodePath.join(attachDir, entry.name))
        files.push({ name: entry.name, size: stat.size, mtime: stat.mtimeMs })
      }
      scopes.push({ rel, files })
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name.startsWith('.') || ['_graph', '_docs', '_attach', '_files', 'assets', 'node_modules'].includes(entry.name)) continue
      walk(nodePath.join(dir, entry.name), rel ? `${rel}/${entry.name}` : entry.name)
    }
  }
  walk(kbsDir, '')
  return scopes
}

/** 旧档读法（与运行时迁移前一致），用于 golden 比对。 */
function legacyMeta(kbsDir, roomKey) {
  return legacyGraphService(kbsDir).readGraphMeta(kbsDir, roomKey)
}

function importDocuments(database, kbsDir, relKey, targetScope) {
  const docsDir = nodePath.join(kbsDir, relKey, '_docs')
  const manifest = readJson(nodePath.join(docsDir, 'tree.json'), {})
  const documents = manifest?.version === 2 && manifest.documents && !Array.isArray(manifest.documents)
    ? manifest.documents
    : Object.fromEntries((Array.isArray(manifest?.documents) ? manifest.documents : []).map((item, index) => [item.id || `doc_${index}`, item]))
  let count = 0
  for (const [id, item] of Object.entries(documents)) {
    if (!item || typeof item !== 'object') continue
    const path = nodePath.basename(String(item.path || ''))
    const file = nodePath.join(docsDir, path)
    const contentJson = nodeFs.existsSync(file) ? nodeFs.readFileSync(file, 'utf8') : null
    let contentBytes = null
    let sourceName = null
    let mime = null
    try {
      const descriptor = JSON.parse(contentJson || '{}')
      const payloadPath = descriptor?.payload?.path
      if (payloadPath && String(payloadPath).startsWith('_files/')) {
        const payloadFile = nodePath.join(docsDir, String(payloadPath).replace(/\\/g, '/'))
        if (nodeFs.existsSync(payloadFile)) {
          contentBytes = nodeFs.readFileSync(payloadFile)
          sourceName = descriptor.payload.name || nodePath.basename(payloadFile)
          mime = descriptor.mimeType || null
        }
      }
    } catch { /* 非导入型文档按普通正文处理 */ }
    const timestamp = Number.isFinite(item.updatedAt) ? item.updatedAt : now()
    const row = {
      id: String(id), scope: targetScope || '__ROOT__', type: String(item.type || 'smart'),
      title: String(item.title || '未命名文档'), parent_id: item.parentId ?? null,
      sort_order: Number.isFinite(item.sortOrder) ? item.sortOrder : 0,
      icon: item.icon ?? null, color: item.color ?? null, font_size: item.fontSize ?? null,
      font_weight: item.fontWeight ?? null, font_style: item.fontStyle ?? null,
      version: Number.isFinite(item.version) ? item.version : 1,
      created_at: Number.isFinite(item.createdAt) ? item.createdAt : timestamp,
      updated_at: timestamp, content_json: contentJson, content_bytes: contentBytes,
      mime, source_name: sourceName, original_parent_id: item.originalParentId ?? null,
      original_document_id: item.originalDocumentId ?? null,
    }
    database.prepare(`INSERT OR REPLACE INTO documents (
      id, scope, type, title, parent_id, sort_order, icon, color, font_size, font_weight, font_style,
      version, created_at, updated_at, content_json, content_bytes, mime, source_name,
      original_parent_id, original_document_id, deleted_at
    ) VALUES (
      @id, @scope, @type, @title, @parent_id, @sort_order, @icon, @color, @font_size, @font_weight, @font_style,
      @version, @created_at, @updated_at, @content_json, @content_bytes, @mime, @source_name,
      @original_parent_id, @original_document_id, NULL
    )`).run(row)
    indexDocumentContent(database, row)
    count += 1
  }
  return count
}

/** 从正文提取 `_attach/<name>` 引用，登记到 SQLite 引用真源；COS 字节零搬迁。 */
function importAttachmentRefs(database, kbsDir, relKey, targetScope, keyFor) {
  void relKey
  let count = 0
  for (const row of database.prepare('SELECT * FROM documents WHERE scope = ?').all(targetScope || '__ROOT__')) {
    let parsed = null
    try { parsed = JSON.parse(row.content_json || 'null') } catch { /* 忽略坏档 */ }
    const refs = new Set()
    const scan = (item, depth) => {
      if (depth > 24 || item == null) return
      if (Array.isArray(item)) { item.forEach((v) => scan(v, depth + 1)); return }
      if (typeof item !== 'object') return
      if (typeof item.url === 'string' && item.url.startsWith('_attach/')) refs.add(item.url)
      for (const v of Object.values(item)) if (typeof v === 'object') scan(v, depth + 1)
    }
    scan(parsed, 0)
    for (const ref of refs) {
      database.prepare(`INSERT OR IGNORE INTO attachment_refs(scope, ref, blob_key, size, mtime, deleted_at)
        VALUES (?, ?, ?, 0, ?, NULL)`).run(targetScope || '__ROOT__', ref, keyFor(targetScope || '__ROOT__', ref), now())
      count += 1
    }
  }
  return count
}

/** 导入整库；返回统计与 golden 比对结果。 */
export function importLegacyWorkspace(workDir, options = {}) {
  const root = nodePath.resolve(workDir)
  const kbsDir = options.kbsDir ? nodePath.resolve(options.kbsDir) : nodePath.join(root, 'kbs')
  if (!nodeFs.existsSync(kbsDir)) throw new Error(`旧知识库目录不存在: ${kbsDir}`)
  const targetRoot = options.targetWorkDir ? nodePath.resolve(options.targetWorkDir) : root
  const prefix = normalizeRoomKey(options.roomPrefix || '')
  const conn = openDatabase(targetRoot, { workspaceId: options.workspaceId })
  const database = conn.db
  const keyFor = options.keyFor || ((scope, ref) => `${scope}/${ref}`)
  const stats = { kbs: 0, rooms: 0, nodes: 0, edges: 0, documents: 0, attachments: 0, mismatches: [] }
  const tasks = []
  const upsertNode = database.prepare(NODE_UPSERT_SQL)
  const insertEdge = database.prepare(`INSERT OR REPLACE INTO edges (
    id, room_id, source_id, target_id, relation, relation_label, weight, styles_json, created_at
  ) VALUES (@id, @room_id, @source_id, @target_id, @relation, @relation_label, @weight, @styles_json, @created_at)`)

  conn.transaction(() => {
    // 知识库（根层目录 = kbs 表）
    const kbNames = nodeFs.readdirSync(kbsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'images')
      .map((entry) => entry.name).sort((a, b) => a.localeCompare(b, 'zh-CN'))
    const config = readAppConfigFile(root) || {}
    const order = Array.isArray(config.kbOrder) ? config.kbOrder : []
    for (const [index, name] of kbNames.entries()) {
      database.prepare('INSERT OR IGNORE INTO kbs(id, name, sort_order, created_at) VALUES (?, ?, ?, ?)')
        .run(name, name, order.indexOf(name) >= 0 ? order.indexOf(name) : index, now())
      stats.kbs += 1
    }
    for (const key of CONFIG_WHITELIST) {
      if (config[key] === undefined) continue
      database.prepare('INSERT OR REPLACE INTO app_config(key, value_json, updated_at) VALUES (?, ?, ?)')
        .run(key, JSON.stringify(config[key]), now())
    }
    // 房间 / 节点 / 边
    for (const relKey of collectRooms(kbsDir)) {
      const roomKey = [prefix, relKey].filter(Boolean).join('/')
      const meta = legacyMeta(kbsDir, relKey)
      const children = meta.children && typeof meta.children === 'object' ? meta.children : {}
      const edges = Array.isArray(meta.edges) ? meta.edges : []
      for (const [id, child] of Object.entries(children)) {
        upsertNode.run(childToRow(roomKey, id, child))
        stats.nodes += 1
      }
      for (const edge of edges) {
        insertEdge.run(edgeToRow(roomKey, edge))
        stats.edges += 1
      }
      const extra = {}
      for (const [key, value] of Object.entries(meta)) {
        if (!['children', 'edges', 'zoom', 'pan', 'grid', 'groups', 'version', 'tmSummary'].includes(key) && value !== undefined) extra[key] = value
      }
      database.prepare(`INSERT OR REPLACE INTO rooms(room_key, zoom, pan_x, pan_y, grid_json, groups_json, extra_json, tm_child_count, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(roomKey, meta.zoom ?? null, meta.pan?.x ?? null, meta.pan?.y ?? null,
          JSON.stringify(meta.grid ?? null), JSON.stringify(meta.groups ?? null),
          Object.keys(extra).length ? JSON.stringify(extra) : null, Object.keys(children).length, now())
      stats.rooms += 1
      // golden：旧读法 vs 新 SQL 组装，任何字段丢失/丢边立刻记录（--verify 时抛错）。
      const roundTrip = readGraphMeta(database, roomKey)
      if (graphMetaComparisonKey(meta) !== graphMetaComparisonKey(roundTrip)) {
        stats.mismatches.push(roomKey)
      }
      tasks.push(roomKey)
    }
    // 文档作用域与房间不是一一对应：节点目录下的 `_docs` 未必伴随 `_graph.json`。
    for (const relKey of collectDocScopes(kbsDir)) {
      const scope = [prefix, relKey].filter(Boolean).join('/')
      stats.documents += importDocuments(database, kbsDir, relKey, scope)
      stats.attachments += importAttachmentRefs(database, kbsDir, relKey, scope, keyFor)
    }
    for (const { rel, files } of collectAttachmentScopes(kbsDir)) {
      const scope = [prefix, rel].filter(Boolean).join('/') || '__ROOT__'
      for (const file of files) {
        const ref = `_attach/${file.name}`
        database.prepare(`INSERT OR IGNORE INTO attachment_refs(scope, ref, blob_key, size, mtime, deleted_at)
          VALUES (?, ?, ?, ?, ?, NULL)`).run(scope, ref, keyFor(scope, ref), file.size, Math.round(file.mtime))
        stats.attachments += 1
      }
    }
    database.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('legacy_rooms', ?)").run(String(tasks.length))
    if (options.markMigrated !== false) {
      database.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('legacy_migrated_at', ?)").run(new Date().toISOString())
    }
  })
  if (options.verify && stats.mismatches.length) {
    throw new Error(`SQLite 迁移往返校验失败: ${stats.mismatches.join(', ')}`)
  }
  conn.checkpoint()
  return { ...stats, rooms: tasks.length }
}

/** 从外部旧知识库目录导入一份副本（对应旧 importKB），只写 SQLite。 */
export function importLegacyKB(workDir, sourcePath, core) {
  const root = nodePath.resolve(workDir)
  const source = nodePath.resolve(String(sourcePath ?? ''))
  if (!nodeFs.existsSync(source) || !nodeFs.statSync(source).isDirectory()) throw new Error('源目录不存在')
  if (!nodeFs.existsSync(nodePath.join(source, '_graph.json'))) throw new Error('不是有效的知识库目录')
  const name = nodePath.basename(source)
  const database = core.db(workDir)
  let destName = name
  let index = 1
  while (database.prepare('SELECT 1 FROM kbs WHERE id = ? AND deleted_at IS NULL').get(destName)) {
    destName = `${name}-${index}`
    index += 1
  }
  // 复用整库导入器：临时 kbs 根下放一份源目录副本，导入时统一补目标库名前缀。
  const tempRoot = nodePath.join(root, '.topomind', 'import-staging', destName)
  nodeFs.mkdirSync(nodePath.join(tempRoot, 'kbs'), { recursive: true })
  try {
    const walkCopy = (src, dest) => {
      nodeFs.mkdirSync(dest, { recursive: true })
      for (const entry of nodeFs.readdirSync(src, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue
        const s = nodePath.join(src, entry.name), d = nodePath.join(dest, entry.name)
        if (entry.isDirectory()) walkCopy(s, d)
        else nodeFs.copyFileSync(s, d)
      }
    }
    walkCopy(source, nodePath.join(tempRoot, 'kbs', destName))
    const target = core.db(workDir)
    target.prepare('INSERT OR IGNORE INTO kbs(id, name, sort_order, created_at) VALUES (?, ?, ?, ?)')
      .run(destName, destName, target.prepare('SELECT COUNT(*) n FROM kbs').get().n, now())
    importLegacyWorkspace(tempRoot, {
      targetWorkDir: workDir,
      // 导入外部知识库不等于「本工作区已完成旧档迁移」，不能盖迁移戳。
      markMigrated: false,
      verify: true,
      keyFor: (scope, ref) => storageKeyFromAttachmentRef(scope, ref),
    })
  } finally {
    try { nodeFs.rmSync(tempRoot, { recursive: true, force: true }) } catch { /* 清理失败不影响导入 */ }
  }
  return destName
}
