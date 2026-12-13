/**
 * SQLite 唯一真源：附件「引用」与容器媒体能力。
 *
 * 分工（用户决策）：附件二进制继续存 COS，SQLite 持有唯一引用真源
 * `attachment_refs(scope, ref, blob_key)`。COS key 由 storage-key.js 的
 * path-v1 规则生成，scope 是冻结的 assetScope，3942 个已上云对象零搬迁。
 */
import nodeFs from 'node:fs'
import nodePath from 'node:path'
import { createHash } from 'node:crypto'
import { isStorageError, StorageErrorCode, storageError } from '../services/storage/storage-error.js'
import { normalizeStorageKey } from '../services/storage/storage-key.js'
import { normalizeCardAssetRelPath, cardAssetCategory, CARD_ASSET_RULES } from '../services/card-asset-path.js'
import { now, safeFileName } from './util.js'

const IMAGE_EXTS = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'bmp']
const MIME_BY_EXT = { jpg: 'image/jpeg', jpeg: 'image/png', png: 'image/png', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp' }

export function createAttachmentRepository(core) {
  const { db, conn, normalizeScope, trashName, requireStorage, storageKeyFor, cardKeyFor } = core
  const requireSize = (size) => {
    if (size > core.MAX_ATTACHMENT_BYTES) throw new Error('附件超过 20MB 上限')
  }

  /** 唯一引用：先查 SQLite 引用真源，再兜底 COS exists，绝不覆盖既有对象。 */
  async function uploadUnique(workDir, scope, fileName, buffer) {
    const storage = await requireStorage(workDir)
    const safe = safeFileName(fileName)
    const dot = safe.lastIndexOf('.')
    const base = dot > 0 ? safe.slice(0, dot) : safe
    const ext = dot > 0 ? safe.slice(dot) : ''
    let candidate = safe
    let index = 1
    const existsInDb = db(workDir).prepare('SELECT 1 FROM attachment_refs WHERE scope = ? AND ref = ? AND deleted_at IS NULL')
    while (existsInDb.get(scope, `_attach/${candidate}`) || await storage.exists(storageKeyFor(scope, `_attach/${candidate}`))) {
      candidate = `${base}-${index}${ext}`
      index += 1
    }
    const ref = `_attach/${candidate}`
    const key = storageKeyFor(scope, ref)
    await storage.upload(key, buffer)
    const timestamp = now()
    db(workDir).prepare(`INSERT INTO attachment_refs(scope, ref, blob_key, size, mime, sha256, mtime, deleted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(scope, ref) DO UPDATE SET blob_key=excluded.blob_key, size=excluded.size,
        mime=excluded.mime, sha256=excluded.sha256, mtime=excluded.mtime, deleted_at=NULL`)
      .run(scope, ref, key, buffer.length, MIME_BY_EXT[ext.replace(/^\./, '').toLowerCase()] || null,
        createHash('sha256').update(buffer).digest('hex'), timestamp)
    return ref
  }

  function listAttachments(workDir, scope) {
    const key = normalizeScope(scope) || '__ROOT__'
    return db(workDir).prepare('SELECT * FROM attachment_refs WHERE scope = ? AND deleted_at IS NULL ORDER BY mtime DESC').all(key)
      .map((row) => {
        const name = row.ref.replace(/^_attach\//, '')
        const ext = nodePath.extname(name).slice(1).toLowerCase()
        return { name, path: row.ref, isImage: IMAGE_EXTS.includes(ext), size: row.size, mtime: row.mtime }
      })
  }

  async function importAttachment(workDir, scope, sourceFilePath, targetFileName) {
    const key = normalizeScope(scope) || '__ROOT__'
    const source = nodePath.resolve(String(sourceFilePath ?? ''))
    if (!nodeFs.existsSync(source) || !nodeFs.statSync(source).isFile()) throw new Error('源文件不存在: ' + source)
    requireSize(nodeFs.statSync(source).size)
    return uploadUnique(workDir, key, targetFileName || nodePath.basename(source), nodeFs.readFileSync(source))
  }

  async function deleteAttachment(workDir, scope, attachmentRef) {
    const key = normalizeScope(scope) || '__ROOT__'
    const ref = String(attachmentRef ?? '').includes('/') ? String(attachmentRef) : `_attach/${attachmentRef}`
    const database = db(workDir)
    const row = database.prepare('SELECT * FROM attachment_refs WHERE scope = ? AND ref = ? AND deleted_at IS NULL').get(key, ref)
    if (!row) return
    const c = conn(workDir)
    c.transaction(() => {
      c.db.prepare('UPDATE attachment_refs SET deleted_at = ? WHERE scope = ? AND ref = ?').run(now(), key, ref)
      c.db.prepare(`INSERT INTO trash_items(id, category, trash_name, original_name, original_path, deleted_at, size, is_directory, meta_json, payload_json)
        VALUES (lower(hex(randomblob(16))), 'attachments', ?, ?, ?, ?, ?, 0, ?, ?)`)
        .run(trashName('attachments'), nodePath.basename(ref), row.blob_key, now(), row.size,
          JSON.stringify({ cardPath: key, scope: key, attachmentRef: ref }),
          JSON.stringify({ scope: key, ref, blobKey: row.blob_key, size: row.size }))
    })
  }

  function listTrashAttachments(workDir, scope) {
    const key = normalizeScope(scope) || '__ROOT__'
    return core.trashItems(workDir, 'attachments').filter((item) => item.meta?.scope === key)
  }

  function restoreTrashAttachmentById(workDir, item) {
    const payload = JSON.parse(item.payload_json || '{}')
    const c = conn(workDir)
    return c.transaction(() => {
      c.db.prepare(`INSERT INTO attachment_refs(scope, ref, blob_key, size, mtime, deleted_at)
        VALUES (?, ?, ?, ?, ?, NULL)
        ON CONFLICT(scope, ref) DO UPDATE SET blob_key=excluded.blob_key, size=excluded.size, mtime=excluded.mtime, deleted_at=NULL`)
        .run(payload.scope, payload.ref, payload.blobKey, payload.size ?? 0, now())
      c.db.prepare('UPDATE trash_items SET restored_at = ? WHERE id = ?').run(now(), item.id)
      return payload.ref
    })
  }

  function restoreTrashAttachment(workDir, scope, name) {
    const item = db(workDir).prepare("SELECT * FROM trash_items WHERE category = 'attachments' AND trash_name = ? AND restored_at IS NULL").get(String(name))
    if (!item) throw new Error('回收站附件不存在')
    return restoreTrashAttachmentById(workDir, item)
  }

  async function clearTrashAttachments(workDir, scope) {
    const key = normalizeScope(scope) || '__ROOT__'
    const database = db(workDir)
    const rows = database.prepare("SELECT * FROM trash_items WHERE category = 'attachments' AND restored_at IS NULL").all()
      .filter((row) => JSON.parse(row.payload_json || '{}').scope === key)
    const storage = await requireStorage(workDir)
    for (const row of rows) {
      const payload = JSON.parse(row.payload_json || '{}')
      try { await storage.remove(payload.blobKey) } catch { /* 云端已删不影响回收站清理 */ }
      database.prepare('DELETE FROM attachment_refs WHERE scope = ? AND ref = ?').run(payload.scope, payload.ref)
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
    const key = normalizeScope(scope) || '__ROOT__'
    const ref = String(attachmentRef ?? '')
    const storage = await requireStorage(workDir)
    return storage.getAccessUrl(storageKeyFor(key, ref))
  }

  async function writeAttachmentBase64(workDir, scope, fileName, mimeType, base64) {
    const key = normalizeScope(scope) || '__ROOT__'
    const ext = String(mimeType || '').split('/')[1]?.split(';')[0] || 'png'
    let safe = safeFileName(fileName || `image.${ext}`)
    if (!safe.includes('.')) safe += `.${ext}`
    const buffer = Buffer.from(String(base64 || ''), 'base64')
    requireSize(buffer.length)
    return uploadUnique(workDir, key, safe, buffer)
  }

  async function downloadAttachment(workDir, scope, url, targetFileName) {
    const key = normalizeScope(scope) || '__ROOT__'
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
    return uploadUnique(workDir, key, name, buffer)
  }

  async function readAttachmentDataUrl(workDir, scope, attachmentRef) {
    const key = normalizeScope(scope) || '__ROOT__'
    const storage = await requireStorage(workDir)
    const buffer = await storage.download(storageKeyFor(key, String(attachmentRef ?? '')))
      .catch((error) => {
        if (isStorageError(error) && error.code === StorageErrorCode.NOT_FOUND) return null
        throw error
      })
    if (!buffer) return ''
    requireSize(buffer.length)
    const ext = nodePath.extname(normalizeStorageKey(String(attachmentRef))).slice(1).toLowerCase()
    return `data:${MIME_BY_EXT[ext] || 'application/octet-stream'};base64,${buffer.toString('base64')}`
  }

  /** 容器媒体：CardSpec / 图片容器的 assets/<name> 引用 → COS key → 稳定 local-file:// 地址。 */
  async function resolveCardAssetUrl(workDir, scope, relPath) {
    let rel
    try { rel = normalizeCardAssetRelPath(relPath) } catch { return null }
    const key = normalizeScope(scope) || '__ROOT__'
    const storage = await requireStorage(workDir)
    const storageKey = cardKeyFor(key, rel)
    try {
      if (!await storage.exists(storageKey)) return null
      return await storage.getAccessUrl(storageKey)
    } catch { return null }
  }

  async function importCardAsset(workDir, scope, sourceAbsPath, imageOnly = false) {
    const key = normalizeScope(scope) || '__ROOT__'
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
    const storage = await requireStorage(workDir)
    await storage.upload(cardKeyFor(key, rel), nodeFs.readFileSync(abs))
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
