/**
 * SQLite 唯一真源：附件「引用」与容器媒体能力（v3 纯 ID 模型）。
 *
 * 分工：附件二进制继续存 COS，SQLite 持有唯一引用真源
 * `attachment_refs(node_id, ref, blob_key)` / `card_assets(node_id, rel, blob_key)`。
 * `blob_key` 是不透明 COS key：旧对象保持 path-v1 形态（零搬迁），
 * 新上传用 `v3/<uuid>` / `v3/card/<uuid>`；path-v1 函数只在行缺失时兜底推导。
 */
import nodeFs from 'node:fs'
import nodePath from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { isStorageError, StorageErrorCode, storageError } from '../services/storage/storage-error.js'
import { normalizeStorageKey } from '../services/storage/storage-key.js'
import { normalizeCardAssetRelPath, cardAssetCategory, CARD_ASSET_RULES } from '../services/card-asset-path.js'
import { now, safeFileName, jsonParse } from './util.js'

const IMAGE_EXTS = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'bmp']
const MIME_BY_EXT = { jpg: 'image/jpeg', jpeg: 'image/png', png: 'image/png', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp' }

export function createAttachmentRepository(core) {
  const { db, conn, trashName, requireStorage, storageKeyFor, cardKeyFor, resolveDocScope } = core
  const requireSize = (size) => {
    if (size > core.MAX_ATTACHMENT_BYTES) throw new Error('附件超过 20MB 上限')
  }
  const targetOf = (workDir, scope) => resolveDocScope(workDir, scope)

  // ---------- 附件访问地址缓存（P1-3） ----------
  // 以 (workDir, blobKey) 缓存 storage.getAccessUrl 结果：
  //  - TTL 取存储配置的 accessUrlTtlSeconds 并提前 60s 过期（签名地址到期前刷新）；
  //  - 并发同键请求合并为一次 in-flight promise，连续渲染同一附件只触发一次底层签发 / 回源；
  //  - 条目记录签发门面实例与其配置对象：存储配置热切换 / 凭证变更 / 工作区切换后自动失效；
  //  - 上传覆盖、删除、回收站清理 / 恢复时按键失效，不返回已删对象的旧地址；
  //  - 本地驱动 getAccessUrl 本身不发起网络请求，同样走缓存以省去重复门面解析。
  const URL_CACHE_TTL_FALLBACK_MS = 5 * 60 * 1000
  const URL_CACHE_SAFETY_MARGIN_MS = 60 * 1000
  const URL_CACHE_MAX_ENTRIES = 500
  const accessUrlCache = new Map()
  const accessUrlInflight = new Map()
  const accessCacheKey = (workDir, blobKey) => `${workDir}\u0000${blobKey}`
  const accessUrlTtlMs = (storage) => {
    const seconds = Number(storage?.config?.common?.accessUrlTtlSeconds)
    const totalMs = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : URL_CACHE_TTL_FALLBACK_MS
    return totalMs > URL_CACHE_SAFETY_MARGIN_MS ? totalMs - URL_CACHE_SAFETY_MARGIN_MS : totalMs
  }
  const invalidateAttachmentUrl = (workDir, blobKey) => {
    if (!blobKey) return
    const key = accessCacheKey(workDir, blobKey)
    accessUrlCache.delete(key)
    accessUrlInflight.delete(key)
  }
  const resolveAttachmentAccessUrl = (workDir, storage, blobKey) => {
    const key = accessCacheKey(workDir, blobKey)
    const cached = accessUrlCache.get(key)
    if (cached && cached.storage === storage && cached.storageConfig === storage?.config
      && cached.expiresAt > Date.now()) {
      return Promise.resolve(cached.url)
    }
    if (cached) accessUrlCache.delete(key)
    const pending = accessUrlInflight.get(key)
    if (pending) return pending
    const task = Promise.resolve().then(() => storage.getAccessUrl(blobKey)).then((url) => {
      // 失效（删除 / 切换工作区）期间完成的旧请求不得回填缓存。
      if (accessUrlInflight.get(key) === task && typeof url === 'string' && url) {
        const ttl = accessUrlTtlMs(storage)
        if (ttl > 0) {
          if (accessUrlCache.size >= URL_CACHE_MAX_ENTRIES) {
            const oldest = accessUrlCache.keys().next().value
            if (oldest != null) accessUrlCache.delete(oldest)
          }
          accessUrlCache.set(key, { url, expiresAt: Date.now() + ttl, storage, storageConfig: storage?.config })
        }
      }
      return url
    }).finally(() => {
      if (accessUrlInflight.get(key) === task) accessUrlInflight.delete(key)
    })
    accessUrlInflight.set(key, task)
    return task
  }

  /** 目标无节点归属时（根 / KB 根 / 孤儿）：沿用确定性 path-v1 key，不做 DB 行。 */
  const rootStorageKey = (target, ref, cardAsset = false) => {
    const scope = target.legacyScope || (target.kind === 'root' ? '__ROOT__' : target.cardPath)
    return cardAsset ? cardKeyFor(scope, ref) : storageKeyFor(scope, ref)
  }

  /** 附件 key：优先库内 blob_key，行缺失时按 legacy_scope / 当前逻辑路径回退 path-v1。 */
  function blobKeyOf(database, target, ref) {
    if (target.nodeId) {
      const row = database.prepare('SELECT blob_key FROM attachment_refs WHERE node_id = ? AND ref = ?').get(target.nodeId, ref)
      if (row?.blob_key) return row.blob_key
    }
    return storageKeyFor(target.legacyScope || (target.kind === 'root' ? '__ROOT__' : target.cardPath), ref)
  }

  /** 唯一引用：先查 SQLite 引用真源，再兜底 COS exists，绝不覆盖既有对象。 */
  async function uploadUnique(workDir, scope, fileName, buffer) {
    const storage = await requireStorage(workDir)
    const database = db(workDir)
    const target = targetOf(workDir, scope)
    const safe = safeFileName(fileName)
    const dot = safe.lastIndexOf('.')
    const base = dot > 0 ? safe.slice(0, dot) : safe
    const ext = dot > 0 ? safe.slice(dot) : ''
    let candidate = safe
    let index = 1
    const existsInDb = target.nodeId
      ? database.prepare('SELECT 1 FROM attachment_refs WHERE node_id = ? AND ref = ? AND deleted_at IS NULL')
      : null
    const candidatesKey = (name) => rootStorageKey(target, `_attach/${name}`)
    while ((existsInDb && existsInDb.get(target.nodeId, `_attach/${candidate}`))
        || await storage.exists(candidatesKey(candidate))) {
      candidate = `${base}-${index}${ext}`
      index += 1
    }
    const ref = `_attach/${candidate}`
    const key = target.nodeId ? `v3/${randomUUID().replace(/-/g, '')}` : rootStorageKey(target, ref)
    await storage.upload(key, buffer)
    invalidateAttachmentUrl(workDir, key)
    const timestamp = now()
    if (target.nodeId) {
      database.prepare(`INSERT INTO attachment_refs(node_id, ref, blob_key, size, mime, sha256, mtime, deleted_at, legacy_scope)
        VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
        ON CONFLICT(node_id, ref) DO UPDATE SET blob_key=excluded.blob_key, size=excluded.size,
          mime=excluded.mime, sha256=excluded.sha256, mtime=excluded.mtime, deleted_at=NULL`)
        .run(target.nodeId, ref, key, buffer.length, MIME_BY_EXT[ext.replace(/^\./, '').toLowerCase()] || null,
          createHash('sha256').update(buffer).digest('hex'), timestamp, target.legacyScope)
    }
    return ref
  }

  function listAttachments(workDir, scope) {
    const database = db(workDir)
    const target = targetOf(workDir, scope)
    const rows = target.nodeId
      ? database.prepare('SELECT * FROM attachment_refs WHERE node_id = ? AND deleted_at IS NULL ORDER BY mtime DESC').all(target.nodeId)
      // 根 / KB 根没有节点归属，历史引用由 legacy_orphans 兜底列出。
      : database.prepare("SELECT ref_id AS ref, blob_key, created_at AS mtime, src_json FROM legacy_orphans WHERE kind = 'attachment_ref' AND legacy_scope = ?")
        .all(target.kind === 'root' ? '__ROOT__' : target.legacyScope)
        .map((row) => ({ ...row, size: Number(jsonParse(row.src_json, {})?.size) || 0 }))
    return rows.map((row) => {
      const name = row.ref.replace(/^_attach\//, '')
      const ext = nodePath.extname(name).slice(1).toLowerCase()
      return { name, path: row.ref, isImage: IMAGE_EXTS.includes(ext), size: row.size, mtime: row.mtime }
    })
  }

  async function importAttachment(workDir, scope, sourceFilePath, targetFileName) {
    const source = nodePath.resolve(String(sourceFilePath ?? ''))
    if (!nodeFs.existsSync(source) || !nodeFs.statSync(source).isFile()) throw new Error('源文件不存在: ' + source)
    requireSize(nodeFs.statSync(source).size)
    return uploadUnique(workDir, scope, targetFileName || nodePath.basename(source), nodeFs.readFileSync(source))
  }

  async function deleteAttachment(workDir, scope, attachmentRef) {
    const target = targetOf(workDir, scope)
    const ref = String(attachmentRef ?? '').includes('/') ? String(attachmentRef) : `_attach/${attachmentRef}`
    const database = db(workDir)
    const row = target.nodeId
      ? database.prepare('SELECT * FROM attachment_refs WHERE node_id = ? AND ref = ? AND deleted_at IS NULL').get(target.nodeId, ref)
      : null
    if (!row) return
    const c = conn(workDir)
    c.transaction(() => {
      c.db.prepare('UPDATE attachment_refs SET deleted_at = ? WHERE node_id = ? AND ref = ?').run(now(), target.nodeId, ref)
      c.db.prepare(`INSERT INTO trash_items(id, category, trash_name, original_name, original_path, deleted_at, size, is_directory, meta_json, payload_json)
        VALUES (lower(hex(randomblob(16))), 'attachments', ?, ?, ?, ?, ?, 0, ?, ?)`)
        .run(trashName('attachments'), nodePath.basename(ref), row.blob_key, now(), row.size,
          JSON.stringify({ cardPath: target.cardPath, nodeId: target.nodeId, legacyScope: target.legacyScope, attachmentRef: ref }),
          JSON.stringify({ nodeId: target.nodeId, legacyScope: target.legacyScope, ref,
            blobKey: row.blob_key, size: row.size, mime: row.mime }))
    })
    invalidateAttachmentUrl(workDir, row.blob_key)
  }

  /** 回收站条目归属：v3 用 nodeId / legacyScope，兼容旧档 scope / cardPath。 */
  function trashTargetOf(payload, meta) {
    const nodeId = payload?.nodeId ?? meta?.nodeId ?? null
    return { nodeId: nodeId || null,
      legacyScope: payload?.legacyScope ?? payload?.scope ?? meta?.scope ?? meta?.cardPath ?? null }
  }
  function trashMatches(place, target) {
    if (target.nodeId) return place.nodeId === target.nodeId
    return place.nodeId == null && (place.legacyScope === target.legacyScope || place.legacyScope === target.cardPath)
  }

  function listTrashAttachments(workDir, scope) {
    const target = targetOf(workDir, scope)
    const database = db(workDir)
    const items = core.trashItems(workDir, 'attachments')
    return items.filter((item) => {
      const row = database.prepare('SELECT payload_json FROM trash_items WHERE trash_name = ?').get(item.trashName)
      return trashMatches(trashTargetOf(jsonParse(row?.payload_json, {}), item.meta), target)
    })
  }

  function restoreTrashAttachmentById(workDir, item) {
    const payload = JSON.parse(item.payload_json || '{}')
    const c = conn(workDir)
    const restoredRef = c.transaction(() => {
      const nodeId = payload.nodeId ?? (payload.scope ? resolveDocScope(workDir, payload.scope).nodeId : null)
      if (nodeId) {
        c.db.prepare(`INSERT INTO attachment_refs(node_id, ref, blob_key, size, mime, mtime, deleted_at, legacy_scope)
          VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
          ON CONFLICT(node_id, ref) DO UPDATE SET blob_key=excluded.blob_key, size=excluded.size,
            mime=excluded.mime, mtime=excluded.mtime, deleted_at=NULL`)
          .run(nodeId, payload.ref, payload.blobKey, payload.size ?? 0, payload.mime ?? null, now(),
            payload.legacyScope ?? payload.scope ?? null)
      }
      c.db.prepare('UPDATE trash_items SET restored_at = ? WHERE id = ?').run(now(), item.id)
      return payload.ref
    })
    invalidateAttachmentUrl(workDir, payload.blobKey)
    return restoredRef
  }

  function restoreTrashAttachment(workDir, scope, name) {
    const item = db(workDir).prepare("SELECT * FROM trash_items WHERE category = 'attachments' AND trash_name = ? AND restored_at IS NULL").get(String(name))
    if (!item) throw new Error('回收站附件不存在')
    return restoreTrashAttachmentById(workDir, item)
  }

  async function clearTrashAttachments(workDir, scope) {
    const target = targetOf(workDir, scope)
    const database = db(workDir)
    const rows = database.prepare("SELECT * FROM trash_items WHERE category = 'attachments' AND restored_at IS NULL").all()
      .filter((row) => trashMatches(trashTargetOf(jsonParse(row.payload_json, {}), jsonParse(row.meta_json, {})), target))
    const storage = await requireStorage(workDir)
    const otherRef = database.prepare(`SELECT 1 FROM attachment_refs WHERE blob_key = ?
      AND NOT (node_id = ? AND ref = ?) LIMIT 1`)
    for (const row of rows) {
      const payload = JSON.parse(row.payload_json || '{}')
      // blob_key 可被多行共享（跨节点移动复用同一 COS 对象）：连已进回收站、
      // 仍可恢复的引用行也算占用，只在没有任何其它行（无论软删与否）时才删对象。
      const shared = payload.nodeId && payload.ref ? Boolean(otherRef.get(payload.blobKey, payload.nodeId, payload.ref)) : false
      if (!shared) {
        try { await storage.remove(payload.blobKey) } catch { /* 云端已删不影响回收站清理 */ }
      }
      invalidateAttachmentUrl(workDir, payload.blobKey)
      if (payload.nodeId) database.prepare('DELETE FROM attachment_refs WHERE node_id = ? AND ref = ?').run(payload.nodeId, payload.ref)
      database.prepare('DELETE FROM trash_items WHERE id = ?').run(row.id)
    }
  }

  function openAttachment() {
    throw storageError(StorageErrorCode.UNSUPPORTED, 'COS 附件不支持用系统程序直接打开')
  }
  function showAttachmentInFolder() {
    throw storageError(StorageErrorCode.UNSUPPORTED, 'COS 附件没有本地文件夹')
  }

  async function getAttachmentAbsoluteUrl(workDir, scope, attachmentRef) {
    const target = targetOf(workDir, scope)
    const ref = String(attachmentRef ?? '')
    const storage = await requireStorage(workDir)
    return resolveAttachmentAccessUrl(workDir, storage, blobKeyOf(db(workDir), target, ref))
  }

  async function writeAttachmentBase64(workDir, scope, fileName, mimeType, base64) {
    const ext = String(mimeType || '').split('/')[1]?.split(';')[0] || 'png'
    let safe = safeFileName(fileName || `image.${ext}`)
    if (!safe.includes('.')) safe += `.${ext}`
    const buffer = Buffer.from(String(base64 || ''), 'base64')
    requireSize(buffer.length)
    return uploadUnique(workDir, scope, safe, buffer)
  }

  async function downloadAttachment(workDir, scope, url, targetFileName) {
    const parsed = new URL(String(url ?? '').trim())
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('只支持 http(s) 图片链接')
    const response = await fetch(parsed.href, { redirect: 'error', signal: AbortSignal.timeout(15000) })
    if (!response.ok) throw new Error('下载失败（HTTP ' + response.status + '）')
    const mime = response.headers.get('content-type') || ''
    if (!/^image\//i.test(mime)) throw new Error('链接不是图片: ' + mime)
    const buffer = Buffer.from(await response.arrayBuffer())
    requireSize(buffer.length)
    const ext = mime.split('/')[1]?.split(';')[0] || 'png'
    let name = targetFileName || nodePath.basename(parsed.pathname) || `image.${ext}`
    if (!String(name).includes('.')) name += `.${ext}`
    return uploadUnique(workDir, scope, name, buffer)
  }

  async function readAttachmentDataUrl(workDir, scope, attachmentRef) {
    const target = targetOf(workDir, scope)
    const ref = String(attachmentRef ?? '')
    const storage = await requireStorage(workDir)
    const buffer = await storage.download(blobKeyOf(db(workDir), target, ref))
      .catch((error) => {
        if (isStorageError(error) && error.code === StorageErrorCode.NOT_FOUND) return null
        throw error
      })
    if (!buffer) return ''
    requireSize(buffer.length)
    const ext = nodePath.extname(normalizeStorageKey(ref)).slice(1).toLowerCase()
    return `data:${MIME_BY_EXT[ext] || 'application/octet-stream'};base64,${buffer.toString('base64')}`
  }

  /** 容器媒体：assets/<name> → card_assets.blob_key（懒回填旧对象）→ 稳定 local-file:// 地址。 */
  async function resolveCardAssetUrl(workDir, scope, relPath) {
    let rel
    try { rel = normalizeCardAssetRelPath(relPath) } catch { return null }
    const database = db(workDir)
    const target = targetOf(workDir, scope)
    const storage = await requireStorage(workDir)
    let storageKey
    if (target.nodeId) {
      storageKey = database.prepare('SELECT blob_key FROM card_assets WHERE node_id = ? AND rel = ? AND deleted_at IS NULL')
        .get(target.nodeId, rel)?.blob_key || null
      if (!storageKey) {
        // 懒回填：历史对象按 legacy_scope 推一次 path-v1 key，命中即写回 card_assets。
        const fallback = rootStorageKey(target, rel, true)
        try {
          if (await storage.exists(fallback)) {
            storageKey = fallback
            database.prepare(`INSERT INTO card_assets(node_id, rel, blob_key, size, mime, sha256, mtime, created_at, deleted_at, legacy_scope)
              VALUES (?, ?, ?, 0, NULL, NULL, ?, ?, NULL, ?)
              ON CONFLICT(node_id, rel) DO UPDATE SET blob_key=excluded.blob_key, deleted_at=NULL`)
              .run(target.nodeId, rel, fallback, now(), now(), target.legacyScope)
          }
        } catch { return null }
      }
    } else {
      storageKey = rootStorageKey(target, rel, true)
    }
    if (!storageKey) return null
    try {
      if (!await storage.exists(storageKey)) return null
      return await storage.getAccessUrl(storageKey)
    } catch { return null }
  }

  async function importCardAsset(workDir, scope, sourceAbsPath, imageOnly = false) {
    const target = targetOf(workDir, scope)
    let source = sourceAbsPath
    if (!source && core.showDialog) {
      const picked = await core.showDialog({ properties: ['openFile'], filters: imageOnly
        ? [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'] }]
        : [{ name: '媒体', extensions: Object.values(CARD_ASSET_RULES).flatMap((r) => r.exts) }] })
      source = Array.isArray(picked) ? picked[0] : picked
    }
    if (!source) return null
    const abs = nodePath.resolve(String(source))
    if (!nodeFs.existsSync(abs) || !nodeFs.statSync(abs).isFile()) return null
    const base = safeFileName(nodePath.basename(abs))
    const category = cardAssetCategory(base)
    if (!category || (imageOnly && category !== 'image')) return null
    const rule = CARD_ASSET_RULES[category]
    const stat = nodeFs.statSync(abs)
    if (stat.size > rule.maxBytes) throw new Error(`媒体文件超过 ${rule.label} 上限`)
    const rel = `assets/${base}`
    const bytes = nodeFs.readFileSync(abs)
    const storage = await requireStorage(workDir)
    const key = target.nodeId ? `v3/card/${randomUUID().replace(/-/g, '')}` : rootStorageKey(target, rel, true)
    await storage.upload(key, bytes)
    if (target.nodeId) {
      db(workDir).prepare(`INSERT INTO card_assets(node_id, rel, blob_key, size, mime, sha256, mtime, created_at, deleted_at, legacy_scope)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
        ON CONFLICT(node_id, rel) DO UPDATE SET blob_key=excluded.blob_key, size=excluded.size,
          mime=excluded.mime, sha256=excluded.sha256, mtime=excluded.mtime, deleted_at=NULL`)
        .run(target.nodeId, rel, key, bytes.length, null, createHash('sha256').update(bytes).digest('hex'), now(), now(), target.legacyScope)
    }
    return { src: rel }
  }

  function importImageAsset(workDir, scope, sourceAbsPath) {
    return importCardAsset(workDir, scope, sourceAbsPath, true)
  }

  return {
    listAttachments, importAttachment, deleteAttachment,
    listTrashAttachments, restoreTrashAttachment, restoreTrashAttachmentById, clearTrashAttachments,
    openAttachment, showAttachmentInFolder, getAttachmentAbsoluteUrl,
    writeAttachmentBase64, downloadAttachment, readAttachmentDataUrl,
    resolveCardAssetUrl, importCardAsset, importImageAsset, uploadUnique,
  }
}
