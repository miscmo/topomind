/**
 * 附件引用路径的规范工具（单一真源）。
 *
 * 文档中真正持久化的是相对引用 `attachmentRef`（形如 `_attach/foo.png`），
 * `url` 在落盘时会被删除。运行时 image 块的 `url` 仍是该相对引用（由
 * BlockNote 的 resolveFileUrl 解析成 local-file:// 显示），file 块则是
 * `local-file://` 绝对地址。这里统一把各种形态收敛成规范引用。
 */

export function normalizeAttachmentRef(value: string): string {
  const normalized = value.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/^\/+/, '')
  return normalized.startsWith('_attach/') ? normalized : `_attach/${normalized.split('/').pop() || normalized}`
}

export function getAttachmentFileNameFromRef(value: string): string {
  const normalized = normalizeAttachmentRef(value)
  return normalized.split('/').pop() || normalized
}

function extractAttachmentFileNameFromUrl(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  const withoutQuery = trimmed.split('#')[0]?.split('?')[0] || ''
  const normalized = withoutQuery.replace(/^local-file:\/\//i, '').replace(/^file:\/\//i, '')
  const rawName = normalized.split(/[/\\]/).pop() || ''
  if (!rawName) return null
  try {
    return decodeURIComponent(rawName)
  } catch {
    return rawName
  }
}

export function canDeriveAttachmentRefFromUrl(value: string): boolean {
  const trimmed = value.trim()
  return /^local-file:\/\//i.test(trimmed)
    || /^file:\/\//i.test(trimmed)
    || /^\.?\/?_attach[\\/]/i.test(trimmed)
}

const ATTACHMENT_BLOCK_TYPES = new Set(['image', 'file', 'audio', 'video'])

/**
 * 文档是否可能存在需要预解析的本地附件引用（候选判定，保守放行旧档）。
 *
 * 编辑器挂载前曾无条件调用 listAttachments 并等待所有附件绝对地址，绝大多数
 * 纯文本文档没有任何附件却被这次 IPC 与加载态卡住（node_select P95 被拖慢）。
 * 这里只做纯对象扫描：显式 attachmentRef、可由本地/相对 URL 推导的引用，
 * 或媒体块仅带 name 的旧档形态 -> 需要预加载；其余文档直接跳过附件 bootstrap。
 */
export function blocksMayReferenceAttachments(blocks: unknown): boolean {
  const scan = (value: unknown, depth: number): boolean => {
    if (depth > 64 || !value || typeof value !== 'object') return false
    if (Array.isArray(value)) return value.some((item) => scan(item, depth + 1))
    const block = value as Record<string, unknown>
    const type = typeof block.type === 'string' ? block.type : ''
    const props = block.props && typeof block.props === 'object' && !Array.isArray(block.props)
      ? block.props as Record<string, unknown>
      : null
    if (props) {
      if (typeof props.attachmentRef === 'string' && props.attachmentRef.trim()) return true
      if (typeof props.url === 'string' && canDeriveAttachmentRefFromUrl(props.url)) return true
      // 旧档媒体块可能只有 name、attachmentRef/url 均在运行时补齐：按类型保守放行。
      if (ATTACHMENT_BLOCK_TYPES.has(type) && typeof props.name === 'string' && props.name.trim()) return true
    }
    if (Array.isArray(block.children) && scan(block.children, depth + 1)) return true
    return false
  }
  return scan(blocks, 0)
}

/**
 * 从块 props 抽取规范引用。优先级：attachmentRef > 可解析的 url > 已知附件名。
 * `knownAttachmentNames` 只在编辑器上下文里可得；展示场景可传 `new Set([props.name])`
 * 来兼容仅有 name 的旧块。
 */
export function getAttachmentRefFromBlockProps(
  props: Record<string, unknown>,
  knownAttachmentNames: Set<string>
): string | null {
  if (typeof props.attachmentRef === 'string' && props.attachmentRef.trim()) {
    return normalizeAttachmentRef(props.attachmentRef)
  }
  if (typeof props.url === 'string') {
    if (!canDeriveAttachmentRefFromUrl(props.url)) return null
    const fileName = extractAttachmentFileNameFromUrl(props.url)
    if (fileName) {
      return normalizeAttachmentRef(fileName)
    }
  }
  if (typeof props.name === 'string' && knownAttachmentNames.has(props.name)) {
    return normalizeAttachmentRef(props.name)
  }
  return null
}
