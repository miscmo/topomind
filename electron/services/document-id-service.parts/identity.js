/**
 * document-id-service 伴生模块 · 文档身份、关联记录与路径格式化的纯函数层。
 *
 * 从 electron/services/document-id-service.js 拆出：不接触 _docs 索引工厂的
 * 闭包依赖，可独立测试；入口 barrel 保留全部导出名。
 */
import { randomUUID } from 'crypto'
import {
  DOCUMENT_EXTENSIONS,
  DOCUMENT_ID_PATTERN,
  DOCUMENT_ID_PREFIX,
  DOCUMENT_PATH_MAX_DEPTH,
  MAX_LINKED_DOCUMENTS,
  TOPO_DOCUMENT_DIR,
  TOPO_DOCUMENT_MANIFEST,
  isPlainObject,
} from './constants.js'

export function newDocumentId() {
  return DOCUMENT_ID_PREFIX + randomUUID().replace(/-/g, '')
}

export function isDocumentId(value) {
  return DOCUMENT_ID_PATTERN.test(String(value ?? ''))
}

/** 从正文文件名反推 docId：`doc_xxx.tdoc.json` → `doc_xxx`。 */
export function documentIdFromContentPath(filePath, extensions = Object.values(DOCUMENT_EXTENSIONS)) {
  const base = String(filePath ?? '').split(/[\\/]/).pop() || ''
  for (const ext of extensions) {
    if (ext && base.endsWith(ext)) return base.slice(0, -ext.length)
  }
  return ''
}

/**
 * 给结构化正文补顶层自描述 id。已存在但不匹配时以文件名为准（自愈），
 * 读侧不依赖该字段，因此旧档零迁移、外部编辑也不会造成读取失败。
 */
export function withSelfDescribingDocumentId(content, filePath, extensions) {
  if (!isPlainObject(content)) return content
  const id = documentIdFromContentPath(filePath, extensions)
  if (!id || content.id === id) return content
  return { ...content, id }
}

/**
 * 只为「目标已存在同 id」的文档分配新 id；其余一律保留原 id。
 * 历史上跨节点移动无条件 idRemap，导致任何引用该文档的记录一次移动就全部失效。
 * @returns {{ [oldId: string]: string }} 只包含真正被改名的项
 */
export function planDocumentIdRemap(ids, existingIds, generateId = newDocumentId) {
  const used = new Set((existingIds ?? []).map(String))
  const assigned = new Set()
  /** @type {{ [oldId: string]: string }} */
  const remap = {}
  for (const rawId of ids ?? []) {
    const id = String(rawId ?? '')
    if (!id) continue
    if (!used.has(id)) {
      used.add(id)
      continue
    }
    let next
    do {
      next = String(generateId())
    } while (!next || used.has(next) || assigned.has(next))
    remap[id] = next
    assigned.add(next)
    used.add(next)
  }
  return remap
}

/** 关联记录只允许 { docId, cardRef, title } 三项，按 docId 去重并限制数量。 */
export function normalizeLinkedDocuments(raw, max = MAX_LINKED_DOCUMENTS) {
  if (!Array.isArray(raw)) return []
  const seen = new Set()
  const result = []
  for (const item of raw) {
    if (!isPlainObject(item)) continue
    const docId = String(item.docId ?? '').trim()
    if (!docId || seen.has(docId)) continue
    seen.add(docId)
    result.push({
      docId,
      cardRef: typeof item.cardRef === 'string' ? item.cardRef.trim().replace(/\\/g, '/') : '',
      title: typeof item.title === 'string' ? item.title.slice(0, 200) : '',
    })
    if (result.length >= max) break
  }
  return result
}

/**
 * 关联记录写库：在主进程内 read-modify-write，避免渲染层「读全图 → 写回」
 * 与画布保存互相覆盖。readGraphMeta/writeGraphMeta 必须由 graphMetaService 注入，
 * 这样 v2 分片房间也不会被误读成空图。
 */
export function createLinkedDocumentWriter({ readGraphMeta, writeGraphMeta }) {
  return {
    updateNodeLinkedDocuments(rootDir, nodePath, links, max = MAX_LINKED_DOCUMENTS) {
      const normalizedPath = normalizeCardPath(nodePath)
      if (!normalizedPath || normalizedPath === '__ROOT__') throw new Error('节点路径不合法')
      const slash = normalizedPath.lastIndexOf('/')
      const parentPath = slash >= 0 ? normalizedPath.slice(0, slash) : ''
      const key = slash >= 0 ? normalizedPath.slice(slash + 1) : normalizedPath
      const meta = readGraphMeta(rootDir, parentPath)
      const children = (meta && meta.children && typeof meta.children === 'object' && !Array.isArray(meta.children))
        ? { ...meta.children }
        : {}
      if (!children[key]) throw new Error('节点不存在: ' + normalizedPath)
      const nextLinks = normalizeLinkedDocuments(links, max)
      const child = { ...children[key] }
      if (nextLinks.length) child.linkedDocuments = nextLinks
      else delete child.linkedDocuments
      children[key] = child
      writeGraphMeta(rootDir, parentPath, { ...meta, children })
      return nextLinks
    },
  }
}

export function normalizeCardPath(value) {
  return String(value ?? '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/')
}

/**
 * 文档来源的唯一格式化规则：末段是节点 id，必须换成可读节点名。
 * 选择器候选面包屑与右栏「来源」共用本函数，避免两处各写一份 slice(0,-1) 把末段丢掉。
 */
export function formatDocumentSource(cardPath, nodeName) {
  const normalized = normalizeCardPath(cardPath)
  if (!normalized || normalized === '__ROOT__') return '根节点'
  const parts = normalized.split('/').filter(Boolean)
  const leaf = String(nodeName ?? '').trim() || parts[parts.length - 1]
  return [...parts.slice(0, -1), leaf].join(' / ') || '根节点'
}

/**
 * 节点内文档树路径的唯一格式化规则：沿 tree.json 的 parentId 上溯，
 * 返回「祖先文档标题链」（根 → 直接父级，不含自身），用 ' / ' 连接。
 *
 * 选择器是全库扫描，一份坏档不能拖死整次检索，因此和渲染层 buildDocumentTree /
 * DocumentBreadcrumb 一样做三重保护：父节点缺失、自环/互相成环、超深一律截断。
 * 顶层文档没有节点内路径，返回空串（渲染层据此不显示多余一行）。
 * 不含自身是因为标题已在候选项首行单独展示，避免同名文档再重复一遍标题。
 *
 * @param documents tree.json 的 documents 映射（键为 docId，值含 title / parentId）
 * @param docId 目标文档 id
 */
export function formatDocumentInNodePath(documents, docId) {
  if (!isPlainObject(documents)) return ''
  const startId = String(docId ?? '')
  if (!startId || !isPlainObject(documents[startId])) return ''
  const titles = []
  const visited = new Set([startId])
  let currentId = startId
  for (let depth = 0; depth < DOCUMENT_PATH_MAX_DEPTH; depth += 1) {
    const item = documents[currentId]
    const parentId = isPlainObject(item) && typeof item.parentId === 'string'
      ? item.parentId.trim() : ''
    if (!parentId || visited.has(parentId)) break
    const parent = documents[parentId]
    if (!isPlainObject(parent)) break
    visited.add(parentId)
    titles.unshift(String(parent.title || '未命名文档').trim() || '未命名文档')
    currentId = parentId
  }
  return titles.join(' / ')
}

/** 递归找出所有 _docs 目录（含 tree.json 才算有文档）。统一文档树服务也复用本函数。 */
export function collectDocsDirs(fs, path, startDir, maxDepth = 32) {
  // SQLite 虚拟 fs 的增量快路：文档作用域一条 SQL 枚举，避免逐节点目录 readdir。
  // 真实 fs（旧档契约夹具）无该能力，走下面的目录遍历。
  if (typeof fs.listDocsDirs === 'function') {
    try {
      const scopes = fs.listDocsDirs(startDir)
      if (Array.isArray(scopes)) return scopes
    } catch { /* 退化到目录遍历 */ }
  }
  const found = []
  const skip = new Set(['.trash', '_graph', '_attach', 'node_modules', '.git'])
  const walk = (dir, depth) => {
    if (depth > maxDepth) return
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (!entry.isDirectory() || skip.has(entry.name)) continue
      const child = path.join(dir, entry.name)
      if (entry.name === TOPO_DOCUMENT_DIR) {
        try {
          if (fs.existsSync(path.join(child, TOPO_DOCUMENT_MANIFEST))) found.push(child)
        } catch { /* best-effort：单项探测/修复失败按「不存在」处理，不阻断整次扫描 */ }
        continue
      }
      walk(child, depth + 1)
    }
  }
  walk(startDir, 0)
  return found
}
