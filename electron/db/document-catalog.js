/**
 * 文档检索内存目录（主进程常驻，按 SQLite 连接缓存）。
 *
 * P0-3：统一搜索不再走「虚拟目录树 + meta.unified_tree_index 派生索引」：
 *  - 首次查询时从 SQLite 一次装载全部 live 文档（约 2k 条）到内存目录，
 *    预存卡片路径 / 节点名 / 面包屑 / 节点内文档路径及对应小写检索键；
 *  - 查询只在内存里过滤 + 排序（rank → 标题 → 面包屑），命中上限提前截断；
 *  - 正文命中仍交给 FTS5（doc_fts MATCH），命中项从目录补全字段；
 *  - 失效判定用 `PRAGMA data_version`（其他连接提交）+ `total_changes()`（本连接写入）
 *    组合戳：任何写路径都不必手工挂钩，也不会读到陈旧结果；`force` 强制重建目录。
 *
 * 字段口径与 repository.docCandidates 保持一致（nodes.name 不过滤软删节点，
 * 与 resolveDocumentById / listDocumentBacklinks 同源），因此旧树索引里
 * 「节点软删后降级为节点 id」与「签名碰撞导致漏文档」的陈旧结果一并被修正。
 */
import { formatDocumentInNodePath, formatDocumentSource } from '../services/document-id-service.js'
import { ROOT_ASSET_SCOPE } from './util.js'
import { lastSegment } from './room-ids.js'

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200
/** 与 unified-document-tree-service 的 compareLabel 同口径（localeCompare(..., 'zh-CN')）。 */
const zhCollator = new Intl.Collator('zh-CN')
/** database → { stamp, entries, byId, 预编译语句 }；连接关闭后随对象回收。 */
const catalogs = new WeakMap()

function createHolder(database) {
  return {
    stamp: '',
    entries: [],
    byId: new Map(),
    pragma: database.prepare('PRAGMA data_version'),
    changes: database.prepare('SELECT total_changes() AS n'),
    fts: database.prepare('SELECT doc_id FROM doc_fts WHERE doc_fts MATCH ? LIMIT ?'),
  }
}

function stampOf(holder) {
  return `${holder.pragma.get()?.data_version ?? 0}:${holder.changes.get()?.n ?? 0}`
}

/** 从当前数据库快照重建目录（纯读，不写库；批量为一次全表轻量列读取，避免逐文档 N 次查询）。 */
function buildCatalog(database) {
  const kbRows = database.prepare('SELECT id, name, legacy_id, deleted_at FROM kbs').all()
  const kbById = new Map(kbRows.map((row) => [row.id, row]))
  const kbSegment = (kb) => (kb ? String(kb.name ?? kb.legacy_id ?? kb.id ?? '') : '')
  // 与 documentPlace 的 SQL 同口径：legacy_id / name 命中，未删优先，其余按表内顺序。
  const lookupLegacyKb = (legacy) => {
    let fallback = null
    for (const row of kbRows) {
      if (row.legacy_id !== legacy && row.name !== legacy) continue
      if (row.deleted_at == null) return row
      if (!fallback) fallback = row
    }
    return fallback
  }
  // 列取舍直接影响装载耗时：legacy_scope 排在 content_json / content_bytes 之后，
  // 全表读取它会迫使 SQLite 取整行负载（实测 40–60ms）；它只对孤儿文档（node_id IS NULL）
  // 有意义，因此主查询不取，孤儿行走 idx_docs_orphan 单独补取。
  const liveRows = database.prepare('SELECT id, node_id, type, title, parent_id, sort_order, created_at FROM documents WHERE deleted_at IS NULL').all()
  const orphanRows = database.prepare('SELECT id, legacy_scope FROM documents WHERE deleted_at IS NULL AND node_id IS NULL').all()
  const orphanScopeById = new Map(orphanRows.map((row) => [row.id, row.legacy_scope]))

  // 只装载路径计算真正需要的节点：live 文档归属节点 ∪ 全部房间的 owner 节点（按主键取，不扫 6k+ 节点全表）。
  const roomRows = database.prepare('SELECT id, kb_id, parent_node_id FROM rooms').all()
  const roomById = new Map(roomRows.map((row) => [row.id, row]))
  const neededNodeIds = new Set()
  for (const row of liveRows) if (row.node_id) neededNodeIds.add(row.node_id)
  for (const row of roomRows) if (row.parent_node_id) neededNodeIds.add(row.parent_node_id)
  const nodeById = new Map()
  if (neededNodeIds.size) {
    const ids = [...neededNodeIds]
    const placeholders = ids.map(() => '?').join(',')
    for (const row of database.prepare(`SELECT id, name, room_id, kb_id FROM nodes WHERE id IN (${placeholders})`).all(...ids)) {
      nodeById.set(row.id, row)
    }
  }

  // 逻辑路径：逐级复刻 logicalRoomPath / logicalCardPath 的房间→节点链（guard 128 一致）。
  const roomPathCache = new Map()
  const roomPathOf = (roomId) => {
    if (!roomId) return ''
    const cached = roomPathCache.get(roomId)
    if (cached !== undefined) return cached
    const segments = []
    let room = roomById.get(roomId) || null
    let kbId = room?.kb_id ?? null
    let guard = 0
    while (room && room.parent_node_id && guard < 128) {
      guard += 1
      const node = nodeById.get(room.parent_node_id)
      if (!node) break
      segments.unshift(node.id)
      if (!kbId) kbId = node.kb_id
      room = node.room_id ? roomById.get(node.room_id) || null : null
    }
    if (!kbId && room?.kb_id) kbId = room.kb_id
    const head = kbSegment(kbId ? kbById.get(kbId) : null)
    const result = [head, ...segments].filter(Boolean).join('/')
    roomPathCache.set(roomId, result)
    return result
  }
  const cardPathCache = new Map()
  const cardPathOfNode = (nodeId) => {
    if (cardPathCache.has(nodeId)) return cardPathCache.get(nodeId)
    const node = nodeById.get(nodeId)
    const result = node ? (() => {
      const roomPath = node.room_id ? roomPathOf(node.room_id) : ''
      return roomPath ? `${roomPath}/${node.id}` : String(node.id)
    })() : ''
    cardPathCache.set(nodeId, result)
    return result
  }

  const pathOrder = []
  const pathInfo = new Map()
  for (const row of liveRows) {
    let cardPath
    let nodeName
    if (row.node_id) {
      cardPath = cardPathOfNode(row.node_id) || String(row.node_id)
      nodeName = nodeById.get(row.node_id)?.name || lastSegment(cardPath)
    } else {
      const legacyScope = orphanScopeById.get(row.id)
      const legacy = legacyScope && legacyScope !== ROOT_ASSET_SCOPE ? String(legacyScope) : ''
      const kb = legacy ? lookupLegacyKb(legacy) : null
      cardPath = kb ? kbSegment(kb) : ROOT_ASSET_SCOPE
      nodeName = ''
    }
    // 同一 cardPath 的面包屑只格式化一次（2264 文档 → 约 266 个节点）。
    let info = pathInfo.get(cardPath)
    if (!info) {
      info = { nodeName, breadcrumb: formatDocumentSource(cardPath, nodeName), documents: {}, rows: [] }
      pathInfo.set(cardPath, info)
      pathOrder.push(cardPath)
    }
    info.rows.push(row)
  }

  // 房间内顺序复刻旧索引 docsOf 的 `ORDER BY sort_order, created_at`，保证并列条目顺序一致；
  // 房间顺序按首次出现排列，与旧索引 flattenIndex 的 rooms 插入序同源。
  const entries = []
  const byId = new Map()
  for (const cardPath of pathOrder) {
    const info = pathInfo.get(cardPath)
    info.rows.sort((a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0)
      || (Number(a.created_at) || 0) - (Number(b.created_at) || 0))
    // 先建全房间文档映射，再算节点内路径（父文档可能排在子文档之后）。
    for (const row of info.rows) info.documents[row.id] = { title: row.title, parentId: row.parent_id }
    for (const row of info.rows) {
      const documentPathLabel = formatDocumentInNodePath(info.documents, row.id)
      const title = String(row.title || '未命名文档').trim() || '未命名文档'
      const type = String(row.type || 'smart')
      entries.push({
        docId: row.id,
        title,
        type,
        cardPath,
        nodeName: info.nodeName,
        breadcrumb: info.breadcrumb,
        documentPathLabel,
        // 旧链路里 FTS 独有命中来自 docCandidates，title / type 保留原始列值，逐字段对拍一致。
        rawTitle: row.title,
        rawType: row.type,
        titleLower: title.toLowerCase(),
        breadcrumbLower: info.breadcrumb.toLowerCase(),
        pathLabelLower: documentPathLabel.toLowerCase(),
      })
      byId.set(row.id, entries[entries.length - 1])
    }
  }
  return { entries, byId }
}

/** 获取新鲜目录：戳未变直接复用；force 或任何写入后重建（跨语句快照不稳时最多重试 3 次）。 */
function catalogFor(database, force) {
  let holder = catalogs.get(database)
  if (!holder) {
    holder = createHolder(database)
    catalogs.set(database, holder)
  }
  const current = stampOf(holder)
  if (!force && holder.stamp && holder.stamp === current) return holder
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const start = stampOf(holder)
    const built = buildCatalog(database)
    if (stampOf(holder) === start) {
      holder.entries = built.entries
      holder.byId = built.byId
      holder.stamp = start
      return holder
    }
  }
  // 持续写入的极端情况：本次仍返回刚建好的目录，但不记戳，下一次查询会重新装载。
  const fallback = buildCatalog(database)
  holder.entries = fallback.entries
  holder.byId = fallback.byId
  holder.stamp = ''
  return holder
}

/** 显式丢弃某连接的目录缓存（测试 / 重置用；正常运行靠组合戳自动失效）。 */
export function invalidateDocumentCatalog(database) {
  if (database) catalogs.delete(database)
}

/**
 * 统一文档检索：目录字段匹配（标题 / 面包屑 / 节点内文档路径）+ FTS5 正文命中补齐。
 * 返回形状、排序（rank → 标题 → 面包屑）与数量截断口径与旧实现完全一致。
 */
export function searchDocumentCatalog(database, query, options = {}) {
  const q = String(query ?? '').trim()
  if (!q) return []
  const rawLimit = options.limit ?? DEFAULT_LIMIT
  const treeLimit = Math.max(1, Math.min(MAX_LIMIT, Number(rawLimit) || 80))
  const holder = catalogFor(database, Boolean(options.force))
  const needle = q.toLowerCase()
  const matched = []
  for (const entry of holder.entries) {
    if (entry.titleLower.includes(needle) || entry.breadcrumbLower.includes(needle)
      || entry.pathLabelLower.includes(needle)) matched.push(entry)
  }
  if (matched.length > 1) {
    const rankOf = (entry) => (entry.titleLower.startsWith(needle) ? 0 : entry.titleLower.includes(needle) ? 1 : 2)
    matched.sort((a, b) => rankOf(a) - rankOf(b)
      || zhCollator.compare(a.title, b.title)
      || zhCollator.compare(a.breadcrumb, b.breadcrumb))
  }
  const result = new Map()
  for (let i = 0; i < matched.length && i < treeLimit; i += 1) {
    const entry = matched[i]
    result.set(entry.docId, {
      docId: entry.docId,
      title: entry.title,
      type: entry.type,
      cardPath: entry.cardPath,
      nodeName: entry.nodeName,
      breadcrumb: entry.breadcrumb,
      documentPathLabel: entry.documentPathLabel,
    })
  }
  try {
    for (const row of holder.fts.all(q, rawLimit)) {
      if (result.has(row.doc_id)) continue
      const entry = holder.byId.get(row.doc_id)
      if (!entry) continue
      result.set(entry.docId, {
        docId: entry.docId,
        title: entry.rawTitle,
        type: entry.rawType,
        cardPath: entry.cardPath,
        nodeName: entry.nodeName,
        breadcrumb: entry.breadcrumb,
        documentPathLabel: entry.documentPathLabel,
      })
    }
  } catch { /* FTS 查询串非法时退化为清单检索，绝不连带失败 */ }
  return Array.from(result.values()).slice(0, rawLimit)
}
