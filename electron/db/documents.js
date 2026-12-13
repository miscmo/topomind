/**
 * SQLite 唯一真源：文档与节点移动能力（SQL 事务，零目录语义）。
 *
 * 导入型文档（html）= 元数据行 + 引用 JSON（content_json）+ 原样字节（content_bytes）；
 * 字节通过 local-file://tm-db/<docId>/<name> 协议从 SQLite 直接流出，不再有
 * `_docs/_files/` 目录。COS 附件字节仍由 blob_key 指向，见 attachments.js。
 */
import nodeFs from 'node:fs'
import nodePath from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import {
  now, newDocId, jsonParse, requireObject, normalizeRoomKey,
  safeFileName, rowToDocItem, indexDocumentContent, DOC_EXTENSIONS,
} from './util.js'

const SCHEMAS = {
  smart: 'topomind.smart-document',
  mindmap: 'topomind.mindmap-document',
  excalidraw: 'topomind.excalidraw-document',
  cardspec: 'topomind.card-spec',
  image: 'topomind.image-document',
  html: 'topomind.imported-document',
  flowchart: 'topomind.flowchart-document',
}
const CREATABLE = new Set(['smart', 'mindmap', 'excalidraw', 'cardspec', 'image'])
const IMPORT_SPECS = {
  html: { extensions: ['.html', '.htm'], mimeType: 'text/html', exportExtension: '.html', maxFileBytes: 20 * 1024 * 1024 },
}
const MARKDOWN_SPECS = { extensions: ['.md', '.markdown', '.mdown', '.mkd'], maxFileBytes: 8 * 1024 * 1024, maxFiles: 20 }
const MAX_IMPORT_FILES = 20

export function createDocumentRepository(core) {
  const { db, conn, normalizeScope, trashName, getDocRow, requireStorage, storageKeyFor } = core

  function initialContent(type, title, timestamp) {
    const base = { schema: SCHEMAS[type], version: 1, title }
    switch (type) {
      case 'smart': return { ...base, blocks: [], metadata: { createdAt: timestamp, updatedAt: timestamp } }
      case 'mindmap': return { ...base, version: 2, root: { data: { text: title || '中心主题', expandState: 'expand' }, children: [] },
        theme: 'default', layout: 'logicalStructure', metadata: { createdAt: timestamp, updatedAt: timestamp, editor: 'simple-mind-map' } }
      case 'excalidraw': return { ...base, scene: { elements: [], appState: { viewBackgroundColor: '#ffffff' } },
        metadata: { createdAt: timestamp, updatedAt: timestamp, editor: 'excalidraw' } }
      case 'cardspec': return { ...base, layout: 'stack', components: [], metadata: { createdAt: timestamp, updatedAt: timestamp, generatedBy: 'user' } }
      case 'image': return { ...base, src: '', alt: '', fit: 'contain', metadata: { createdAt: timestamp, updatedAt: timestamp, editor: 'image' } }
      case 'html': return { ...base, kind: 'html', payload: null, importedAt: timestamp, missing: true }
      default: throw new Error('不支持的文档类型: ' + type)
    }
  }

  function listTopoDocuments(workDir, scope) {
    const key = normalizeScope(scope) || '__ROOT__'
    return db(workDir).prepare('SELECT * FROM documents WHERE scope = ? AND deleted_at IS NULL ORDER BY sort_order, created_at').all(key)
      .map(rowToDocItem)
  }

  function insertDocument(database, row) {
    database.prepare(`INSERT INTO documents (
      id, scope, type, title, parent_id, sort_order, icon, color, font_size, font_weight, font_style,
      version, created_at, updated_at, content_json, content_bytes, mime, source_name,
      original_parent_id, original_document_id, deleted_at
    ) VALUES (
      @id, @scope, @type, @title, @parent_id, @sort_order, @icon, @color, @font_size, @font_weight, @font_style,
      @version, @created_at, @updated_at, @content_json, @content_bytes, @mime, @source_name,
      @original_parent_id, @original_document_id, @deleted_at
    )`).run({
      id: row.id, scope: row.scope, type: row.type, title: row.title, parent_id: row.parent_id ?? null,
      sort_order: row.sort_order ?? 0, icon: row.icon ?? null, color: row.color ?? null,
      font_size: row.font_size ?? null, font_weight: row.font_weight ?? null, font_style: row.font_style ?? null,
      version: row.version ?? 1, created_at: row.created_at ?? now(), updated_at: row.updated_at ?? now(),
      content_json: row.content_json ?? null, content_bytes: row.content_bytes ?? null,
      mime: row.mime ?? null, source_name: row.source_name ?? null,
      original_parent_id: row.original_parent_id ?? null, original_document_id: row.original_document_id ?? null,
      deleted_at: null,
    })
    indexDocumentContent(database, row)
    return rowToDocItem(database.prepare('SELECT * FROM documents WHERE id = ?').get(row.id))
  }

  function createTopoDocument(workDir, scope, input) {
    const key = normalizeScope(scope) || '__ROOT__'
    const type = String(input?.type ?? '')
    if (!CREATABLE.has(type)) throw new Error(`不支持的文档类型: ${type}`)
    const title = String(input?.title ?? '').trim() || '未命名文档'
    const c = conn(workDir)
    return c.transaction(() => {
      const maxOrder = c.db.prepare('SELECT COALESCE(MAX(sort_order), -1) n FROM documents WHERE scope = ? AND deleted_at IS NULL').get(key).n
      return insertDocument(c.db, {
        id: newDocId(), scope: key, type, title,
        parent_id: input?.parentId ?? null, sort_order: maxOrder + 1,
        content_json: JSON.stringify(initialContent(type, title, now())),
      })
    })
  }

  function readTopoDocument(workDir, scope, documentId) {
    const row = getDocRow(workDir, documentId)
    return jsonParse(row.content_json, {})
  }

  function writeTopoDocument(workDir, scope, documentId, content) {
    const row = getDocRow(workDir, documentId)
    if (row.type === 'html' || Object.values(IMPORT_SPECS).some((spec) => spec.exportExtension && row.type === 'html')) {
      throw new Error('导入型文档是只读卡片，不能写入正文')
    }
    const value = requireObject(content, '结构化文档内容')
    const expected = SCHEMAS[row.type]
    if (expected && value.schema && value.schema !== expected) throw new Error('文档 schema 与类型不匹配')
    const normalized = { ...value }
    if (expected && !normalized.schema) normalized.schema = expected
    if (!Number.isFinite(normalized.version)) normalized.version = 1
    normalized.id = row.id
    const c = conn(workDir)
    return c.transaction(() => {
      c.db.prepare('UPDATE documents SET content_json = ?, version = version + 1, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(normalized), now(), row.id)
      indexDocumentContent(c.db, { id: row.id, scope: row.scope, title: row.title, content_json: JSON.stringify(normalized) })
    })
  }

  function renameTopoDocument(workDir, scope, documentId, title) {
    const row = getDocRow(workDir, documentId)
    const next = String(title ?? '').trim() || '未命名文档'
    db(workDir).prepare('UPDATE documents SET title = ?, updated_at = ?, version = version + 1 WHERE id = ?')
      .run(next, now(), row.id)
    return rowToDocItem(db(workDir).prepare('SELECT * FROM documents WHERE id = ?').get(row.id))
  }

  function updateTopoDocumentMeta(workDir, scope, documentId, patch) {
    const row = getDocRow(workDir, documentId)
    const p = requireObject(patch, '文档元数据补丁')
    const fields = { icon: 'icon', color: 'color', fontSize: 'font_size', fontWeight: 'font_weight', fontStyle: 'font_style' }
    const sets = []
    const values = []
    for (const [key, column] of Object.entries(fields)) {
      if (!(key in p)) continue
      const value = p[key]
      if (value === null || value === '') {
        sets.push(`${column} = NULL`); continue
      }
      if (key === 'color' && !/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(String(value))) continue
      sets.push(`${column} = ?`); values.push(value)
    }
    if (sets.length) {
      db(workDir).prepare(`UPDATE documents SET ${sets.join(', ')}, updated_at = ?, version = version + 1 WHERE id = ?`)
        .run(...values, now(), row.id)
    }
    return rowToDocItem(db(workDir).prepare('SELECT * FROM documents WHERE id = ?').get(row.id))
  }

  function deleteTopoDocument(workDir, scope, documentId) {
    const row = getDocRow(workDir, documentId)
    const c = conn(workDir)
    c.transaction(() => {
      c.db.prepare('UPDATE documents SET deleted_at = ?, updated_at = ? WHERE id = ?').run(now(), now(), row.id)
      c.db.prepare(`INSERT INTO trash_items(id, category, trash_name, original_name, original_path, deleted_at, size, is_directory, meta_json, payload_json)
        VALUES (?, 'topo-documents', ?, ?, ?, ?, ?, 0, ?, ?)`)
        .run(randomUUID(), trashName('topo-documents'), `${row.title}.${DOC_EXTENSIONS[row.type] || 'json'}`,
          row.scope, now(), row.content_bytes?.length ?? 0,
          JSON.stringify({ documentId: row.id, title: row.title, type: row.type, scope: row.scope, cardPath: row.scope }),
          JSON.stringify({ documentId: row.id, scope: row.scope, type: row.type, title: row.title }))
      c.db.prepare('DELETE FROM doc_fts WHERE doc_id = ?').run(row.id)
      c.db.prepare('DELETE FROM doc_links WHERE src_doc_id = ?').run(row.id)
    })
  }

  function listTrashTopoDocuments(workDir, scope) {
    const key = normalizeScope(scope) || '__ROOT__'
    return db(workDir).prepare("SELECT * FROM trash_items WHERE category = 'topo-documents' AND restored_at IS NULL ORDER BY deleted_at DESC").all()
      .map((row) => ({ ...core.trashItems(workDir, 'topo-documents').find((item) => item.trashName === row.trash_name), meta: jsonParse(row.meta_json, {}) }))
      .filter((item) => item?.meta?.scope === key)
  }

  function restoreTrashDocument(workDir, item) {
    const payload = jsonParse(item.payload_json, {})
    const c = conn(workDir)
    return c.transaction(() => {
      c.db.prepare('UPDATE documents SET deleted_at = NULL, updated_at = ? WHERE id = ?').run(now(), payload.documentId)
      c.db.prepare('UPDATE trash_items SET restored_at = ? WHERE id = ?').run(now(), item.id)
      const row = c.db.prepare('SELECT * FROM documents WHERE id = ?').get(payload.documentId)
      if (row) indexDocumentContent(c.db, row)
      // 子文档随父文档一起恢复，并按 original_parent_id 重挂。
      c.db.prepare('UPDATE documents SET deleted_at = NULL WHERE original_parent_id = ?').run(payload.documentId)
      return row ? rowToDocItem(row) : null
    })
  }

  function restoreTrashTopoDocument(workDir, scope, name) {
    const item = db(workDir).prepare("SELECT * FROM trash_items WHERE category = 'topo-documents' AND trash_name = ? AND restored_at IS NULL").get(String(name))
    if (!item) throw new Error('回收站文档不存在')
    return restoreTrashDocument(workDir, item)
  }

  function clearTrashTopoDocuments(workDir, scope) {
    const key = normalizeScope(scope) || '__ROOT__'
    const rows = db(workDir).prepare("SELECT id, payload_json FROM trash_items WHERE category = 'topo-documents'").all()
    const del = db(workDir).prepare('DELETE FROM trash_items WHERE id = ?')
    for (const row of rows) {
      if (jsonParse(row.payload_json, {})?.scope === key) del.run(row.id)
    }
  }

  function moveTopoDocument(workDir, scope, documentId, newParentId, newSortOrder) {
    const row = getDocRow(workDir, documentId)
    if (newParentId && String(newParentId) === String(documentId)) throw new Error('文档不能成为自己的父文档')
    let parent = newParentId ?? null
    const seen = new Set([row.id])
    while (parent) {
      if (seen.has(parent)) throw new Error('文档父子链存在环')
      seen.add(parent)
      parent = db(workDir).prepare('SELECT parent_id FROM documents WHERE id = ?').get(parent)?.parent_id ?? null
    }
    db(workDir).prepare('UPDATE documents SET parent_id = ?, sort_order = ?, updated_at = ?, version = version + 1 WHERE id = ?')
      .run(newParentId ?? null, Number.isFinite(newSortOrder) ? newSortOrder : row.sort_order, now(), row.id)
    return rowToDocItem(db(workDir).prepare('SELECT * FROM documents WHERE id = ?').get(row.id))
  }

  /** 跨节点移动文档：SQL 事务搬迁整棵子文档树 + COS 附件复制（scope 冻结，key 不重算）。 */
  async function moveTopoDocumentToCard(workDir, sourceScope, documentId, targetScope) {
    const from = normalizeScope(sourceScope) || '__ROOT__'
    const to = normalizeScope(targetScope) || '__ROOT__'
    const row = getDocRow(workDir, documentId)
    const c = conn(workDir)
    const descendants = collectDescendants(c.db, documentId)
    const ids = new Set([row.id, ...descendants.map((item) => item.id)])
    const rows = c.db.prepare(`SELECT * FROM documents WHERE id IN (${Array.from(ids).map(() => '?').join(',')})`).all(...ids)
    const storage = await requireStorage(workDir)
    const copyMap = new Map()
    let attachmentCount = 0
    for (const doc of rows) {
      for (const ref of collectAttachmentRefs(doc.content_json)) {
        const sourceKey = storageKeyFor(from, ref)
        const buffer = await storage.download(sourceKey).catch(() => null)
        if (!buffer) continue
        const targetKey = storageKeyFor(to, ref)
        await storage.upload(targetKey, buffer)
        copyMap.set(ref, ref)
        attachmentCount += 1
        c.db.prepare(`INSERT INTO attachment_refs(scope, ref, blob_key, size, mime, mtime, deleted_at)
          VALUES (?, ?, ?, ?, ?, ?, NULL)
          ON CONFLICT(scope, ref) DO UPDATE SET blob_key=excluded.blob_key, size=excluded.size, mtime=excluded.mtime, deleted_at=NULL`)
          .run(to, ref, targetKey, buffer.length, null, now())
      }
    }
    const moved = c.transaction(() => {
      for (const doc of rows) {
        c.db.prepare('UPDATE documents SET scope = ?, original_parent_id = COALESCE(original_parent_id, parent_id), updated_at = ? WHERE id = ?')
          .run(to, now(), doc.id)
        indexDocumentContent(c.db, { ...doc, scope: to })
      }
      return rows.map((doc) => rowToDocItem(c.db.prepare('SELECT * FROM documents WHERE id = ?').get(doc.id)))
    })
    return { moved, targetCardPath: to, movedCount: moved.length, attachmentCount, attachmentCleaned: 0, copyMapSize: copyMap.size }
  }

  function collectDescendants(database, rootId) {
    const result = []
    const queue = [rootId]
    const seen = new Set([rootId])
    while (queue.length && result.length < 5000) {
      const parent = queue.shift()
      const children = database.prepare('SELECT * FROM documents WHERE parent_id = ? AND deleted_at IS NULL').all(parent)
      for (const child of children) {
        if (seen.has(child.id)) continue
        seen.add(child.id); result.push(child); queue.push(child.id)
      }
    }
    return result
  }

  function collectAttachmentRefs(contentJson) {
    const refs = new Set()
    const value = jsonParse(contentJson, null)
    const scan = (item, depth) => {
      if (depth > 24 || item == null) return
      if (Array.isArray(item)) { item.forEach((v) => scan(v, depth + 1)); return }
      if (typeof item !== 'object') return
      if (typeof item.url === 'string' && /^_attach\//.test(item.url)) refs.add(item.url)
      for (const v of Object.values(item)) if (typeof v === 'object') scan(v, depth + 1)
    }
    scan(value, 0)
    return Array.from(refs)
  }

  function repairTopoDocuments(workDir, scope) {
    const documents = listTopoDocuments(workDir, scope)
    return { repaired: false, corrupted: false, added: 0, removed: 0, documents }
  }

  function exportTopoDocument(workDir, scope, documentId) {
    const row = getDocRow(workDir, documentId)
    const spec = IMPORT_SPECS[row.type]
    if (spec) {
      const bytes = row.content_bytes ? Buffer.from(row.content_bytes) : Buffer.alloc(0)
      return {
        fileName: `${safeFileName(row.title)}${spec.exportExtension}`,
        type: row.type, mimeType: spec.mimeType,
        content: '', contentBase64: bytes.toString('base64'),
      }
    }
    return {
      fileName: `${safeFileName(row.title)}.${DOC_EXTENSIONS[row.type] || 'json'}`,
      type: row.type, mimeType: 'application/json',
      content: JSON.stringify(jsonParse(row.content_json, {}), null, 2),
    }
  }

  function openTopoDocumentFolder(workDir, scope, documentId) {
    getDocRow(workDir, documentId)
    // 无目录语义：文档只存在于 SQLite，导出到系统文件管理器由调用方另行决定。
    return false
  }

  function readImportedDocument(workDir, scope, documentId) {
    const row = getDocRow(workDir, documentId)
    const spec = IMPORT_SPECS[row.type]
    if (!spec) throw new Error('文档不是导入型只读卡片')
    const sourceName = row.source_name || `${safeFileName(row.title)}${spec.exportExtension}`
    const bytes = row.content_bytes ? Buffer.from(row.content_bytes) : null
    return {
      documentId: row.id,
      type: row.type,
      kind: row.type,
      title: row.title,
      sourceName,
      size: bytes?.length ?? 0,
      mimeType: row.mime || spec.mimeType,
      importedAt: row.created_at,
      missing: !bytes || bytes.length === 0,
      // local-file://tm-db/ 是 SQLite 字节协议，不对应任何物理目录（见 main.js protocol.handle）。
      url: `local-file://tm-db/${encodeURIComponent(row.id)}/${encodeURIComponent(sourceName)}`,
    }
  }

  /** 外部本地文件导入（读取用户选中的源文件，不是知识库目录语义）。 */
  async function importLocalDocuments(workDir, scope, input) {
    const key = normalizeScope(scope) || '__ROOT__'
    const type = String(input?.type ?? '')
    const spec = IMPORT_SPECS[type]
    if (!spec) throw new Error(`不支持的文件类型: ${type}`)
    let paths = Array.isArray(input?.sourcePaths) ? input.sourcePaths.filter((p) => typeof p === 'string') : []
    if (!paths.length && core.showDialog) paths = await core.showDialog({ properties: ['openFile', 'multiSelections'], filters: [{ name: '文档', extensions: spec.extensions.map((e) => e.slice(1)) }] })
    if (paths.length > MAX_IMPORT_FILES) throw new Error('最多导入 20 个文件')
    const prepared = []
    for (const source of paths) {
      const abs = nodePath.resolve(String(source))
      const ext = nodePath.extname(abs).toLowerCase()
      if (!spec.extensions.includes(ext)) throw new Error('不支持的文件类型: ' + ext)
      if (!nodeFs.existsSync(abs) || !nodeFs.statSync(abs).isFile()) throw new Error('源文件不存在: ' + abs)
      const stat = nodeFs.statSync(abs)
      if (stat.size > spec.maxFileBytes) throw new Error('文件超过 20MB 上限')
      const bytes = nodeFs.readFileSync(abs)
      const payloadName = `${randomUUID().replace(/-/g, '')}${ext}`
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      const title = nodePath.basename(abs, ext)
      prepared.push({ bytes, payloadName, sha256, title, sourceName: nodePath.basename(abs), ext })
    }
    const c = conn(workDir)
    const parentId = input?.parentId ? String(input.parentId) : null
    if (parentId && !c.db.prepare('SELECT 1 FROM documents WHERE id = ? AND scope = ? AND deleted_at IS NULL').get(parentId, key)) {
      throw new Error('父文档不存在')
    }
    return c.transaction(() => {
      let order = c.db.prepare('SELECT COALESCE(MAX(sort_order), -1) n FROM documents WHERE scope = ? AND deleted_at IS NULL').get(key).n
      const result = []
      for (const item of prepared) {
        const id = newDocId()
        const timestamp = now()
        const descriptor = {
          schema: SCHEMAS[type], version: 1, kind: type, title: item.title,
          payload: { path: `_files/${item.payloadName}`, sha256: item.sha256, size: item.bytes.length, name: item.sourceName },
          importedAt: timestamp, missing: false,
        }
        order += 1
        result.push(insertDocument(c.db, {
          id, scope: key, type, title: item.title, parent_id: parentId, sort_order: order,
          content_json: JSON.stringify(descriptor), content_bytes: item.bytes,
          mime: spec.mimeType, source_name: item.sourceName, created_at: timestamp, updated_at: timestamp,
        }))
      }
      return result
    })
  }

  /** Markdown 取文件：只读源文本，落盘由渲染层转换成 smart 文档后完成。 */
  async function readLocalMarkdownFiles(workDir, scope, input) {
    let paths = Array.isArray(input?.sourcePaths) ? input.sourcePaths.filter((p) => typeof p === 'string') : []
    if (!paths.length && core.showDialog) paths = await core.showDialog({ properties: ['openFile', 'multiSelections'], filters: [{ name: 'Markdown', extensions: MARKDOWN_SPECS.extensions.map((e) => e.slice(1)) }] })
    if (paths.length > MARKDOWN_SPECS.maxFiles) throw new Error('最多导入 20 个 Markdown 文件')
    const files = []
    for (const source of paths) {
      const abs = nodePath.resolve(String(source))
      const ext = nodePath.extname(abs).toLowerCase()
      if (!MARKDOWN_SPECS.extensions.includes(ext)) throw new Error('不支持的文件类型: ' + ext)
      if (!nodeFs.existsSync(abs)) throw new Error('源文件不存在')
      const stat = nodeFs.statSync(abs)
      if (stat.size > MARKDOWN_SPECS.maxFileBytes) throw new Error('Markdown 文件超过 8MB 上限')
      const text = nodeFs.readFileSync(abs, 'utf8')
      files.push({ fileName: nodePath.basename(abs), title: nodePath.basename(abs, ext), text, sizeBytes: stat.size })
    }
    return { files }
  }

  /** 跨房间移动节点：assetScope 冻结（只改 room_id），SQL 事务重分配内部连线。 */
  function moveTopoNodesToRoom(workDir, sourceRoomPath, nodeIds, targetRoomPath, options = {}) {
    const source = normalizeRoomKey(sourceRoomPath)
    const target = normalizeRoomKey(targetRoomPath)
    const ids = (Array.isArray(nodeIds) ? nodeIds : []).map(String)
    const c = conn(workDir)
    const result = c.transaction(() => {
      const rows = []
      for (const id of ids) {
        const row = c.db.prepare('SELECT * FROM nodes WHERE room_id = ? AND node_id = ? AND deleted_at IS NULL').get(source, id)
        if (!row) throw new Error(`节点不存在: ${id}`)
        rows.push(row)
      }
      const idSet = new Set(ids)
      const edges = c.db.prepare('SELECT * FROM edges WHERE room_id = ?').all(source)
      const kept = edges.filter((edge) => idSet.has(edge.source_id) && idSet.has(edge.target_id))
      const dropped = edges.length - kept.length
      c.db.prepare('DELETE FROM edges WHERE room_id = ? AND (source_id NOT IN (SELECT node_id FROM nodes WHERE room_id = ?) OR 1)').run(source, source)
      const positions = {}
      const renamed = {}
      for (const row of rows) {
        const existing = c.db.prepare('SELECT 1 FROM nodes WHERE room_id = ? AND node_id = ? AND scope <> ?').get(target, row.node_id, row.scope)
        if (existing) renamed[row.node_id] = row.node_id
        positions[row.node_id] = row.position_x != null && row.position_y != null ? { x: row.position_x, y: row.position_y } : null
        if (options?.positionsByNode && Object.prototype.hasOwnProperty.call(options.positionsByNode, row.node_id)) {
          const pos = options.positionsByNode[row.node_id]
          c.db.prepare('UPDATE nodes SET room_id = ?, kb_id = ?, position_x = ?, position_y = ?, updated_at = ? WHERE scope = ?')
            .run(target, target.split('/')[0] || null, pos?.x ?? null, pos?.y ?? null, now(), row.scope)
        } else {
          c.db.prepare('UPDATE nodes SET room_id = ?, kb_id = ?, updated_at = ? WHERE scope = ?')
            .run(target, target.split('/')[0] || null, now(), row.scope)
        }
      }
      const insertEdge = c.db.prepare(`INSERT OR IGNORE INTO edges(id, room_id, source_id, target_id, relation, relation_label, weight, styles_json, created_at)
        VALUES (@id, @room_id, @source_id, @target_id, @relation, @relation_label, @weight, @styles_json, @created_at)`)
      for (const edge of kept) insertEdge.run({ ...edge, room_id: target })
      // 子节点随父房间一起迁移（只改 room_id，scope 冻结）。
      for (const row of rows) {
        c.db.prepare('UPDATE nodes SET room_id = ?, kb_id = ?, updated_at = ? WHERE room_id = ? AND deleted_at IS NULL')
          .run(row.scope, row.scope.split('/')[0], now(), row.scope)
      }
      return { moved: rows.map((row) => row.node_id), keptEdges: kept.length, droppedEdges: dropped,
        targetRoomPath: target, sourceRoomPath: source, renamed, positions }
    })
    return result
  }

  return {
    listTopoDocuments, createTopoDocument, importLocalDocuments, readImportedDocument,
    readLocalMarkdownFiles, readTopoDocument, writeTopoDocument, renameTopoDocument,
    updateTopoDocumentMeta, deleteTopoDocument, listTrashTopoDocuments,
    restoreTrashTopoDocument, restoreTrashDocument, clearTrashTopoDocuments,
    moveTopoDocument, moveTopoDocumentToCard, moveTopoNodesToRoom,
    repairTopoDocuments, exportTopoDocument, openTopoDocumentFolder,
    insertDocument, initialContent, collectAttachmentRefs,
  }
}
