/**
 * document-id-service 伴生模块 · 正文 docLink 行内引用的递归遍历与改写。
 *
 * 纯函数，直接吃正文 JSON；入口 barrel 保留全部导出名，路径对调用方透明。
 */
import { DOC_LINK_INLINE_TYPE, LINK_SCAN_MAX_DEPTH, isPlainObject } from './constants.js'

/**
 * 统计正文中指向 docId 的 docLink 行内引用数量。
 * 正文是 BlockNote 的 blocks 数组，引用可能嵌在 columnList / 表格 / 列表的任意层级，
 * 因此必须递归遍历而不是只看顶层 content。JSON 无环，仍用深度上限兜住异常档。
 */
export function countDocumentLinks(content, docId, depth = 0) {
  if (!content || depth > 64) return 0
  if (Array.isArray(content)) {
    return content.reduce((total, item) => total + countDocumentLinks(item, docId, depth + 1), 0)
  }
  if (!isPlainObject(content)) return 0
  let total = 0
  if (
    content.type === DOC_LINK_INLINE_TYPE &&
    isPlainObject(content.props) &&
    content.props.docId === docId
  ) {
    total += 1
  }
  for (const child of Object.values(content)) {
    total += countDocumentLinks(child, docId, depth + 1)
  }
  return total
}

/**
 * 一次遍历提取正文里全部 docLink 目标：{ [docId]: { count, title } }。
 * 关系索引构建用这个而不是对每个目标各跑一次 countDocumentLinks，避免 O(N*M)。
 * title 是 chip 上的显示快照，目标文档被删除后仍能显示「当时引用的是什么」。
 * 与 countDocumentLinks 一样递归到 columnList / column / 表格 / children 任意层级。
 */
export function collectDocumentLinkTargets(content, depth = 0) {
  const targets = {}
  const visit = (node, currentDepth) => {
    if (!node || currentDepth > LINK_SCAN_MAX_DEPTH) return
    if (Array.isArray(node)) {
      for (const item of node) visit(item, currentDepth + 1)
      return
    }
    if (!isPlainObject(node)) return
    if (
      node.type === DOC_LINK_INLINE_TYPE &&
      isPlainObject(node.props) &&
      typeof node.props.docId === 'string'
    ) {
      const id = node.props.docId.trim()
      if (id) {
        const previous = targets[id]
        const rawTitle = node.props.title
        const title = typeof rawTitle === 'string' ? rawTitle.trim().slice(0, 200) : ''
        targets[id] = {
          count: (previous?.count ?? 0) + 1,
          title: previous?.title || title,
        }
      }
    }
    for (const child of Object.values(node)) visit(child, currentDepth + 1)
  }
  visit(content, depth)
  return targets
}

/**
 * 批量改写正文里的 docLink 目标 id（docId 因冲突被重新分配时使用）。
 * 整体展开、只改命中项，绝不按字段白名单重建正文；无改动时返回原对象引用。
 */
export function mapDocumentLinkIds(content, mapper, depth = 0) {
  if (!content || depth > 64) return content
  if (Array.isArray(content)) {
    let changed = false
    const next = content.map((item) => {
      const mapped = mapDocumentLinkIds(item, mapper, depth + 1)
      if (mapped !== item) changed = true
      return mapped
    })
    return changed ? next : content
  }
  if (!isPlainObject(content)) return content
  let changed = false
  const next = {}
  for (const [key, child] of Object.entries(content)) {
    const mapped = mapDocumentLinkIds(child, mapper, depth + 1)
    if (mapped !== child) changed = true
    next[key] = mapped
  }
  if (
    content.type === DOC_LINK_INLINE_TYPE &&
    isPlainObject(next.props) &&
    typeof next.props.docId === 'string'
  ) {
    const mappedId = mapper(next.props.docId)
    if (mappedId && mappedId !== next.props.docId) {
      next.props = { ...next.props, docId: mappedId }
      changed = true
    }
  }
  return changed ? next : content
}
