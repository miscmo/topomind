/**
 * SQLite 唯一真源：文档与节点移动能力（v3 纯 ID 模型，SQL 事务，零目录语义）。
 *
 * 导入型文档（html）= 元数据行 + 引用 JSON（content_json）+ 原样字节（content_bytes）；
 * 字节通过 local-file://tm-db/<docId>/<name> 协议从 SQLite 直接流出，不再有
 * `_docs/_files/` 目录。COS 附件字节仍由 blob_key 指向，见 attachments.js。
 * 过渡期入参 `scope` 仍是逻辑路径串，由 core.resolveDocScope 解析为 node_id / legacy_scope。
 */
import nodeFs from 'node:fs'
import nodePath from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import {
  now, newDocId, jsonParse, jsonString, isPlainObject, requireObject,
  safeFileName, rowToDocItem, indexDocumentContent, DOC_EXTENSIONS,
} from './util.js'
import { normalizePathRef, collectNodeSubtree } from './room-ids.js'
import { removeDocumentFts } from './schema.js'

const SCHEMAS = {
  smart: 'topomind.smart-document',
  mindmap: 'topomind.mindmap-document',
  excalidraw: 'topomind.excalidraw-document',
  cardspec: 'topomind.card-spec',
  image: 'topomind.image-document',
  html: 'topomind.imported-document',
  flowchart: 'topomind.flowchart-document',
  sketch: 'topomind.sketch-document',
  htmlcard: 'topomind.htmlcard-document',
}
const CREATABLE = new Set(['smart', 'mindmap', 'excalidraw', 'cardspec', 'image', 'sketch', 'htmlcard'])
const IMPORT_SPECS = {
  html: { extensions: ['.html', '.htm'], mimeType: 'text/html', exportExtension: '.html', maxFileBytes: 20 * 1024 * 1024 },
}
const MARKDOWN_SPECS = { extensions: ['.md', '.markdown', '.mdown', '.mkd'], maxFileBytes: 8 * 1024 * 1024, maxFiles: 20 }
const MAX_IMPORT_FILES = 20

/** 文档清单只取元数据列：避免 SELECT * 把大字段 content_json / content_bytes 整行读进内存。 */
const DOC_ITEM_COLUMNS = `id, type, title, parent_id, sort_order, created_at, updated_at, version,
  icon, color, font_size, font_weight, font_style, original_parent_id, original_document_id`

export function createDocumentRepository(core) {
  const { db, conn, trashName, getDocRow, requireStorage,
    resolveDocScope, docWhere, resolveRoomId, documentPlace } = core

  /** 逻辑路径 → 文档作用域 WHERE 片段（不含 deleted_at）。 */
  const scopeCondition = (workDir, scope) => docWhere(resolveDocScope(workDir, scope))
  /** 新文档落库时的 legacy_scope：有节点归属时纯 ID（NULL），无归属时标记虚拟目录。 */
  const legacyScopeOf = (target) => target.nodeId ? null
    : (target.kind === 'root' ? '__ROOT__' : target.legacyScope)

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
      // sketch 的块 id 必须由创建时生成：normalize 路径刻意不补 id（随机 id 会让
      // 同一份落盘内容每次读盘都得到不同版本号），所以新建时就要给一个稳定 id。
      case 'sketch': return { ...base, blocks: [{
        id: `blk_${randomUUID().replace(/-/g, '')}`,
        type: 'sketch',
        props: { width: 960, height: 600, background: '#ffffff', gridSize: 0, elements: [] },
      }], metadata: { createdAt: timestamp, updatedAt: timestamp, editor: 'sketch' } }
      case 'html': return { ...base, kind: 'html', payload: null, importedAt: timestamp, missing: true }
      // htmlcard 的源码由模型整篇编写，新建时只能是空的：宿主不提供可视化编辑器，
      // 空 html 会渲染成「空白卡片」占位，等 AI 通道（card.html）或源码编辑写入。
      case 'htmlcard': return { ...base, html: '', summary: '',
        metadata: { createdAt: timestamp, updatedAt: timestamp, generatedBy: 'user' } }
      default: throw new Error('不支持的文档类型: ' + type)
    }
  }

  function listTopoDocuments(workDir, scope) {
    const { sql, params } = scopeCondition(workDir, scope)
    return db(workDir).prepare(`SELECT ${DOC_ITEM_COLUMNS} FROM documents WHERE ${sql} AND deleted_at IS NULL ORDER BY sort_order, created_at`)
      .all(...params).map(rowToDocItem)
  }

  function insertDocument(database, row) {
    database.prepare(`INSERT INTO documents (
      id, node_id, legacy_scope, type, title, parent_id, sort_order, icon, color, font_size, font_weight, font_style,
      version, created_at, updated_at, content_json, content_bytes, mime, source_name,
      original_parent_id, original_document_id, deleted_at
    ) VALUES (
      @id, @node_id, @legacy_scope, @type, @title, @parent_id, @sort_order, @icon, @color, @font_size, @font_weight, @font_style,
      @version, @created_at, @updated_at, @content_json, @content_bytes, @mime, @source_name,
      @original_parent_id, @original_document_id, @deleted_at
    )`).run({
      id: row.id, node_id: row.node_id ?? null, legacy_scope: row.legacy_scope ?? null,
      type: row.type, title: row.title, parent_id: row.parent_id ?? null,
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

  function maxSortOrder(database, condition) {
    return database.prepare(`SELECT COALESCE(MAX(sort_order), -1) n FROM documents WHERE ${condition.sql} AND deleted_at IS NULL`)
      .get(...condition.params).n
  }

  function createTopoDocument(workDir, scope, input) {
    const target = resolveDocScope(workDir, scope)
    const type = String(input?.type ?? '')
    if (!CREATABLE.has(type)) throw new Error(`不支持的文档类型: ${type}`)
    const title = String(input?.title ?? '').trim() || '未命名文档'
    const c = conn(workDir)
    return c.transaction(() => insertDocument(c.db, {
      id: newDocId(), node_id: target.nodeId, legacy_scope: legacyScopeOf(target), type, title,
      parent_id: input?.parentId ?? null, sort_order: maxSortOrder(c.db, docWhere(target)) + 1,
      content_json: JSON.stringify(initialContent(type, title, now())),
    }))
  }

  function readTopoDocument(workDir, scope, documentId) {
    const row = getDocRow(workDir, documentId)
    return jsonParse(row.content_json, {})
  }

  /** 写正文前只取元数据与内容指纹，不把整篇 content_json 读回内存。 */
  const WRITE_DOC_META_SQL = `SELECT d.id, d.type, d.node_id, d.title, m.content_hash
    FROM documents d LEFT JOIN doc_fts_map m ON m.doc_id = d.id
    WHERE d.id = ? AND d.deleted_at IS NULL`

  function writeTopoDocument(workDir, scope, documentId, content) {
    const database = db(workDir)
    const row = database.prepare(WRITE_DOC_META_SQL).get(String(documentId))
    if (!row) throw new Error(`文档不存在: ${documentId}`)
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
    // 正文只序列化一次，且直接拿 normalized 作为已解析值交给索引（避免再次 parse）。
    const serialized = JSON.stringify(normalized)
    const contentHash = createHash('sha256').update(serialized).digest('hex')
    const updatedAt = now()
    // 内容 hash 未变（等价于旧的逐字节比较）：只推进 version / updated_at，跳过正文重写与 FTS/双链。
    if (row.content_hash && row.content_hash === contentHash) {
      database.prepare('UPDATE documents SET version = version + 1, updated_at = ? WHERE id = ?')
        .run(updatedAt, row.id)
      return
    }
    const c = conn(workDir)
    return c.transaction(() => {
      c.db.prepare('UPDATE documents SET content_json = ?, version = version + 1, updated_at = ? WHERE id = ?')
        .run(serialized, updatedAt, row.id)
      indexDocumentContent(c.db, { id: row.id, node_id: row.node_id, title: row.title, content_json: serialized }, normalized, contentHash)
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
    const place = documentPlace(db(workDir), row)
    const c = conn(workDir)
    c.transaction(() => {
      c.db.prepare('UPDATE documents SET deleted_at = ?, updated_at = ? WHERE id = ?').run(now(), now(), row.id)
      c.db.prepare(`INSERT INTO trash_items(id, category, trash_name, original_name, original_path, deleted_at, size, is_directory, meta_json, payload_json)
        VALUES (?, 'topo-documents', ?, ?, ?, ?, ?, 0, ?, ?)`)
        .run(randomUUID(), trashName('topo-documents'), `${row.title}.${DOC_EXTENSIONS[row.type] || 'json'}`,
          place.cardPath, now(), row.content_bytes?.length ?? 0,
          JSON.stringify({ documentId: row.id, title: row.title, type: row.type,
            nodeId: row.node_id ?? null, legacyScope: row.legacy_scope ?? null, cardPath: place.cardPath }),
          JSON.stringify({ documentId: row.id, nodeId: row.node_id ?? null,
            legacyScope: row.legacy_scope ?? null, type: row.type, title: row.title }))
      removeDocumentFts(c.db, row.id)
      c.db.prepare('DELETE FROM doc_links WHERE src_doc_id = ?').run(row.id)
    })
  }

  /** 回收站条目的归属键：兼容 v3 payload（nodeId / legacyScope）与迁移前旧档（scope / cardPath）。 */
  function trashPlaceOf(payload, meta) {
    const nodeId = payload?.nodeId ?? meta?.nodeId ?? null
    const legacyScope = payload?.legacyScope ?? payload?.scope ?? meta?.scope ?? meta?.cardPath ?? null
    return { nodeId: nodeId || null, legacyScope: legacyScope || null }
  }
  function trashMatches(place, target) {
    if (target.nodeId) return place.nodeId === target.nodeId
    if (target.kind === 'root') return place.nodeId == null && (place.legacyScope == null || place.legacyScope === '__ROOT__')
    if (place.nodeId) return false
    return place.legacyScope === target.legacyScope || place.legacyScope === target.cardPath
  }

  function listTrashTopoDocuments(workDir, scope) {
    const target = resolveDocScope(workDir, scope)
    const database = db(workDir)
    return database.prepare("SELECT * FROM trash_items WHERE category = 'topo-documents' AND restored_at IS NULL ORDER BY deleted_at DESC").all()
      .map((row) => {
        const item = core.trashItems(workDir, 'topo-documents').find((entry) => entry.trashName === row.trash_name)
        return item ? { ...item, meta: jsonParse(row.meta_json, {}), payload: jsonParse(row.payload_json, {}) } : null
      })
      .filter((item) => item && trashMatches(trashPlaceOf(item.payload, item.meta), target))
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
    const target = resolveDocScope(workDir, scope)
    const rows = db(workDir).prepare("SELECT id, payload_json, meta_json FROM trash_items WHERE category = 'topo-documents'").all()
    const del = db(workDir).prepare('DELETE FROM trash_items WHERE id = ?')
    for (const row of rows) {
      if (trashMatches(trashPlaceOf(jsonParse(row.payload_json, {}), jsonParse(row.meta_json, {})), target)) del.run(row.id)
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

  const ATTACHMENT_MIME_BY_EXT = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
    svg: 'image/svg+xml', bmp: 'image/bmp', avif: 'image/avif', ico: 'image/x-icon',
    mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
    mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4',
    pdf: 'application/pdf', zip: 'application/zip',
  }
  const attachmentMimeOf = (ref) => {
    const name = String(ref ?? '')
    const dot = name.lastIndexOf('.')
    return dot > 0 ? (ATTACHMENT_MIME_BY_EXT[name.slice(dot + 1).toLowerCase()] || null) : null
  }

  /**
   * 跨节点移动文档：SQL 事务内搬迁整棵子文档树，附件只迁「引用行」不搬二进制。
   *
   * v3 的文档只持久化相对引用 `_attach/<name>`，节点通过 attachment_refs 行把它映射到
   * 不透明 blob_key。同一份 blob 可被多个节点行共享：移动时把引用行复制到目标节点并
   * 复用同一个 blob_key（零下载 / 零上传），目标节点解析到的仍是原 COS 对象。
   * 目标无节点归属（根 / KB 根）时无法落行，才退回确定性 path-v1 key（唯一有 IO 的分支）。
   */
  async function moveTopoDocumentToCard(workDir, sourceScope, documentId, targetScope) {
    const from = resolveDocScope(workDir, sourceScope)
    const to = resolveDocScope(workDir, targetScope)
    const row = getDocRow(workDir, documentId)
    const c = conn(workDir)
    const descendants = collectDescendants(c.db, documentId)
    const ids = new Set([row.id, ...descendants.map((item) => item.id)])
    const rows = c.db.prepare(`SELECT * FROM documents WHERE id IN (${Array.from(ids).map(() => '?').join(',')})`).all(...ids)

    // 同一 node_id 内移动不改变附件归属；源无节点归属时目标 key 才需要重定位。
    const sameNode = Boolean(from.nodeId) && from.nodeId === to.nodeId
    const movedRefs = sameNode ? []
      : Array.from(new Set(rows.flatMap((doc) => collectAttachmentRefs(doc.content_json))))

    const findAttach = c.db.prepare('SELECT blob_key, size, mime, sha256, deleted_at FROM attachment_refs WHERE node_id = ? AND ref = ?')
    const upsertAttach = c.db.prepare(`INSERT INTO attachment_refs(node_id, ref, blob_key, size, mime, sha256, mtime, deleted_at, legacy_scope)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
      ON CONFLICT(node_id, ref) DO UPDATE SET blob_key=excluded.blob_key, size=excluded.size,
        mime=excluded.mime, sha256=excluded.sha256, mtime=excluded.mtime, deleted_at=NULL`)
    const reviveAttach = c.db.prepare('UPDATE attachment_refs SET deleted_at = NULL, mtime = ? WHERE node_id = ? AND ref = ?')
    const deleteAttach = c.db.prepare('DELETE FROM attachment_refs WHERE node_id = ? AND ref = ?')

    // 先算清每个引用的目标归宿（含冲突预检），再决定是否需要 IO / 写行。
    const plans = []
    const conflicts = []
    for (const ref of movedRefs) {
      const sourceRow = from.nodeId ? findAttach.get(from.nodeId, ref) : null
      const blobKey = sourceRow?.blob_key || core.storageKeyFor(from.legacyScope || from.cardPath, ref)
      const plan = {
        ref, sourceRow, blobKey,
        size: Number(sourceRow?.size) || 0,
        mime: sourceRow?.mime || attachmentMimeOf(ref),
        sha256: sourceRow?.sha256 || null,
        action: 'insert',
        targetKey: '',
      }
      if (to.nodeId) {
        const targetRow = findAttach.get(to.nodeId, ref)
        if (!targetRow) {
          plan.action = 'insert'
        } else if (targetRow.blob_key === blobKey
          || (plan.sha256 && targetRow.sha256 && plan.sha256 === targetRow.sha256)) {
          // 目标已有同一对象或同内容对象：直接复用目标行（若它在回收站里就复活）。
          plan.action = targetRow.deleted_at == null ? 'reuse' : 'revive'
        } else if (targetRow.deleted_at != null) {
          // 目标同名行已在回收站（当前无有效引用）：由迁移覆盖。
          plan.action = 'insert'
        } else {
          conflicts.push(ref)
          continue
        }
      } else {
        // 目标无节点归属：没有行可落，沿用确定性 path-v1 key；key 相同无需动作。
        plan.targetKey = core.storageKeyFor(to.legacyScope || '__ROOT__', ref)
        plan.action = plan.targetKey === blobKey ? 'in-place' : 'copy'
      }
      plans.push(plan)
    }
    if (conflicts.length) {
      throw new Error(`目标节点已存在同名附件且内容不同，无法移动: ${conflicts.join('、')}`)
    }

    // 唯一需要 IO 的分支：搬到无节点归属（根 / KB 根）且目标 path-v1 key 与源 key 不同的附件。
    if (plans.some((plan) => plan.action === 'copy')) {
      const storage = await requireStorage(workDir)
      for (const plan of plans) {
        if (plan.action !== 'copy') continue
        // 目标 path-v1 key 可能已被其它根文档占用：旧实现会覆盖写入，这里保持一致，
        // 不能静默跳过导致移动后的文档解析到别人的附件。
        try {
          const buffer = await storage.download(plan.blobKey)
          await storage.upload(plan.targetKey, buffer)
        } catch {
          plan.action = 'missing'
        }
      }
    }

    const outcome = c.transaction(() => {
      // 源节点剩余文档（排除随迁子树）仍引用的 ref：包括已进回收站、之后可恢复的文档，
      // 这些源行必须保留，避免恢复时失去共享 blob_key 映射。
      let remainingRefs = null
      const stillReferencedAtSource = (ref) => {
        if (!from.nodeId) return false
        if (remainingRefs === null) {
          remainingRefs = new Set()
          const placeholders = Array.from(ids).map(() => '?').join(',')
          const remainingDocs = c.db.prepare(`SELECT content_json FROM documents WHERE node_id = ? AND id NOT IN (${placeholders})`).all(from.nodeId, ...ids)
          for (const remaining of remainingDocs) {
            for (const kept of collectAttachmentRefs(remaining.content_json)) remainingRefs.add(kept)
          }
        }
        return remainingRefs.has(ref)
      }
      let count = 0
      let cleaned = 0
      for (const plan of plans) {
        if (plan.action === 'missing') continue
        count += 1
        if (to.nodeId) {
          if (plan.action === 'insert') {
            upsertAttach.run(to.nodeId, plan.ref, plan.blobKey, plan.size, plan.mime, plan.sha256, now(), to.legacyScope)
          } else if (plan.action === 'revive') {
            reviveAttach.run(now(), to.nodeId, plan.ref)
          }
        }
        // 源行清理：被移动文档引用、且源节点其他活动文档不再引用 → 删行（blob 不删，可能被其它节点共享）。
        if (from.nodeId && plan.sourceRow && plan.sourceRow.deleted_at == null && !stillReferencedAtSource(plan.ref)) {
          deleteAttach.run(from.nodeId, plan.ref)
          cleaned += 1
        }
      }
      for (const doc of rows) {
        c.db.prepare('UPDATE documents SET node_id = ?, legacy_scope = ?, original_parent_id = COALESCE(original_parent_id, parent_id), updated_at = ? WHERE id = ?')
          .run(to.nodeId, legacyScopeOf(to), now(), doc.id)
        indexDocumentContent(c.db, { ...doc, node_id: to.nodeId, legacy_scope: legacyScopeOf(to) })
      }
      return {
        moved: rows.map((doc) => rowToDocItem(c.db.prepare('SELECT * FROM documents WHERE id = ?').get(doc.id))),
        attachmentCount: count,
        attachmentCleaned: cleaned,
      }
    })
    return { ...outcome, targetCardPath: to.cardPath, movedCount: outcome.moved.length }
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
    const add = (value) => {
      if (typeof value === 'string' && /^_attach\//.test(value)) refs.add(value)
    }
    const value = jsonParse(contentJson, null)
    const scan = (item, depth) => {
      if (depth > 24 || item == null) return
      if (Array.isArray(item)) { item.forEach((v) => scan(v, depth + 1)); return }
      if (typeof item !== 'object') return
      // 媒体块持久化只写 attachmentRef（file/video/audio 块删掉了 url），图片块写 url；两处都要扫描。
      add(item.url)
      add(item.attachmentRef)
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
    const target = resolveDocScope(workDir, scope)
    const condition = docWhere(target)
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
    if (parentId && !c.db.prepare(`SELECT 1 FROM documents WHERE id = ? AND ${condition.sql} AND deleted_at IS NULL`).get(parentId, ...condition.params)) {
      throw new Error('父文档不存在')
    }
    return c.transaction(() => {
      let order = maxSortOrder(c.db, condition)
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
          id, node_id: target.nodeId, legacy_scope: legacyScopeOf(target), type, title: item.title,
          parent_id: parentId, sort_order: order,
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

  /**
   * 跨房间移动节点：v3 只改 nodes.room_id（+ 跨 KB 时同步子树 kb_id），
   * SQL 事务重分配内部连线；子房间层级由 rooms.parent_node_id 表达，自动跟随。
   *
   * options.positionsByNode：撤销时按节点 id 精确写回原坐标。
   * options.groupIds：整组移动时把组定义（rooms.groups_json）一起迁到目标房间。
   * options.groupSnapshots：撤销时用移动前冻结的定义重建（保留原 parentGroupId）。
   */
  function moveTopoNodesToRoom(workDir, sourceRoomPath, nodeIds, targetRoomPath, options = {}) {
    const sourceId = resolveRoomId(workDir, sourceRoomPath, false)
    const targetId = resolveRoomId(workDir, targetRoomPath, true)
    if (!sourceId) throw new Error(`节点不存在: ${(Array.isArray(nodeIds) ? nodeIds : [])[0] ?? ''}`)
    if (!targetId) throw new Error(`目标房间不存在: ${targetRoomPath}`)
    const ids = (Array.isArray(nodeIds) ? nodeIds : []).map(String)
    const groupIds = (Array.isArray(options?.groupIds) ? options.groupIds : []).map(String).filter(Boolean)
    const groupSnapshots = isPlainObject(options?.groupSnapshots) ? options.groupSnapshots : null
    const c = conn(workDir)
    const result = c.transaction(() => {
      const sourceRoom = c.db.prepare('SELECT * FROM rooms WHERE id = ?').get(sourceId)
      const targetRoom = c.db.prepare('SELECT * FROM rooms WHERE id = ?').get(targetId)
      const targetKbId = targetRoom.kb_id
      const rows = []
      for (const id of ids) {
        const row = c.db.prepare('SELECT * FROM nodes WHERE room_id = ? AND id = ? AND deleted_at IS NULL').get(sourceId, id)
        if (!row) throw new Error(`节点不存在: ${id}`)
        rows.push(row)
      }
      const idSet = new Set(ids)
      const edges = c.db.prepare('SELECT * FROM edges WHERE room_id = ?').all(sourceId)
      /**
       * 只处理与被移动集合**相关**的边：
       *   - 两端都在集合内 → 随节点迁到目标房间（kept）；
       *   - 恰好一端在集合内 → 跨边界，丢弃（dropped）；
       *   - 两端都与集合无关 → **必须原地保留**。
       * edges.id 是全局主键，所以必须先删后插，迁过去的边才不会被 INSERT OR IGNORE 吞掉。
       */
      const kept = []
      const dropped = []
      const deleteEdge = c.db.prepare('DELETE FROM edges WHERE room_id = ? AND id = ?')
      for (const edge of edges) {
        const sourceIn = idSet.has(edge.source_id)
        const targetIn = idSet.has(edge.target_id)
        if (!sourceIn && !targetIn) continue
        deleteEdge.run(sourceId, edge.id)
        if (sourceIn && targetIn) kept.push(edge)
        else dropped.push(edge)
      }
      const positions = {}
      const renamed = {}
      for (const row of rows) {
        positions[row.id] = row.position_x != null && row.position_y != null ? { x: row.position_x, y: row.position_y } : null
        if (options?.positionsByNode && Object.prototype.hasOwnProperty.call(options.positionsByNode, row.id)) {
          const pos = options.positionsByNode[row.id]
          c.db.prepare('UPDATE nodes SET room_id = ?, kb_id = ?, position_x = ?, position_y = ?, updated_at = ? WHERE id = ?')
            .run(targetId, targetKbId, pos?.x ?? null, pos?.y ?? null, now(), row.id)
        } else {
          c.db.prepare('UPDATE nodes SET room_id = ?, kb_id = ?, updated_at = ? WHERE id = ?')
            .run(targetId, targetKbId, now(), row.id)
        }
      }
      const insertEdge = c.db.prepare(`INSERT OR IGNORE INTO edges(id, room_id, source_id, target_id, relation, relation_label, weight, styles_json, created_at)
        VALUES (@id, @room_id, @source_id, @target_id, @relation, @relation_label, @weight, @styles_json, @created_at)`)
      for (const edge of kept) insertEdge.run({ ...edge, room_id: targetId })

      // 跨 KB：子房间与后代节点的 kb_id 必须同步，否则逻辑路径派生 / 整库范围会错乱。
      let movedSubroomNodes = 0
      let movedSubroomRooms = 0
      if (sourceRoom?.kb_id !== targetKbId) {
        const subtreeNodeIds = new Set()
        const subtreeRoomIds = new Set()
        for (const row of rows) {
          const subtree = collectNodeSubtree(c.db, row.id)
          for (const id of subtree.nodeIds) subtreeNodeIds.add(id)
          for (const id of subtree.roomIds) subtreeRoomIds.add(id)
        }
        const descendants = [...subtreeNodeIds].filter((id) => !idSet.has(id))
        const updateRoomKb = c.db.prepare('UPDATE rooms SET kb_id = ?, updated_at = ? WHERE id = ?')
        for (const id of subtreeRoomIds) updateRoomKb.run(targetKbId, now(), id)
        const updateNodeKb = c.db.prepare('UPDATE nodes SET kb_id = ?, updated_at = ? WHERE id = ?')
        for (const id of descendants) updateNodeKb.run(targetKbId, now(), id)
        movedSubroomNodes = descendants.length
        movedSubroomRooms = subtreeRoomIds.size
      }

      // ── 组定义随节点迁移（整组移动）──────────────────────────────────────
      // 组定义按房间存在 rooms.groups_json；节点归属存在 nodes.group_id。
      let movedGroups = []
      if (groupIds.length) {
        const readGroups = (roomId) => {
          const row = c.db.prepare('SELECT groups_json FROM rooms WHERE id = ?').get(roomId)
          const parsed = jsonParse(row?.groups_json, null)
          return isPlainObject(parsed) ? parsed : {}
        }
        const sourceGroups = readGroups(sourceId)
        const targetGroups = readGroups(targetId)
        const moving = {}
        for (const groupId of groupIds) {
          // 撤销时优先用冻结快照重建（保留移动前的 parentGroupId / 样式 / header 显隐）。
          const snapshot = groupSnapshots && isPlainObject(groupSnapshots[groupId]) ? groupSnapshots[groupId] : null
          const definition = snapshot ?? sourceGroups[groupId]
          if (!isPlainObject(definition)) continue
          moving[groupId] = definition
          delete sourceGroups[groupId]
        }
        const movingIds = new Set(Object.keys(moving))
        if (movingIds.size) {
          for (const [groupId, definition] of Object.entries(moving)) {
            const next = { ...definition, id: groupId }
            const parentId = next.parentGroupId
            // 父组若既不在迁移集合里、也不在目标房间里 → 悬空指针必须摘掉
            // （移动子组时父组留在源房间，目标房间不存在它）。
            if (typeof parentId === 'string' && parentId && !movingIds.has(parentId) && !targetGroups[parentId]) {
              delete next.parentGroupId
            }
            targetGroups[groupId] = next
          }
          // 目标房间已由 resolveRoomIdByRef({create:true}) 物化，直接 UPDATE 两侧即可。
          c.db.prepare('UPDATE rooms SET groups_json = ?, updated_at = ? WHERE id = ?')
            .run(jsonString(sourceGroups), now(), sourceId)
          c.db.prepare('UPDATE rooms SET groups_json = ?, updated_at = ? WHERE id = ?')
            .run(jsonString(targetGroups), now(), targetId)
          movedGroups = [...movingIds]
        }
      }

      return { moved: rows.map((row) => row.id), keptEdges: kept.length, droppedEdges: dropped.length,
        targetRoomPath: normalizePathRef(targetRoomPath), sourceRoomPath: normalizePathRef(sourceRoomPath),
        renamed, positions, movedGroups, movedSubroomNodes, movedSubroomRooms }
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
