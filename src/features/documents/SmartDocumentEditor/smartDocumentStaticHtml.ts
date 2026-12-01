/**
 * 智能文档「静态只读渲染」的唯一真源。
 *
 * 目标：节点正文预览与右栏编辑器渲染出**同一个 DOM**、吃**同一份 CSS**。
 * 不再手写 blocks -> DOM 的映射，也不再维护第二套标题/对齐/行内样式规则 ——
 * 那些正是「标题没变大」「居中不生效」这类缝补的根因。
 *
 * 做法：BlockNote 官方的 `blocksToFullHTML()` 会把 blocks 序列化成与编辑器
 * 渲染到 DOM 完全相同的 HTML（官方注释：用于 server-side render，客户端不加载
 * 编辑器也能展示）。它包含 .bn-block-content / data-content-type /
 * data-text-alignment / .bn-inline-content 等全部结构，因此只要给容器套上
 * `.smart-document-content .bn-container .bn-editor.bn-default-styles`，
 * SmartDocumentEditor.css 与 @blocknote/core 的样式就原样生效。
 *
 * 为什么不直接挂第二个可写编辑器：一个 ProseMirror EditorView 只能挂一个 DOM，
 * N 个节点各挂一个实例会争抢全局单例、共用选区与撤销栈，性能也不可接受。
 * `BlockNoteEditor.create()` 内部把 tiptap 的 `element` 硬编码为 null，创建的是
 * **headless、无 EditorView、无 DOM、不可编辑**的转换器；本模块全应用只共享一个，
 * 且只用于序列化，不注册任何 handler、不上报选中态、不写盘。
 *
 * 边界：自定义 React 块（图片/流程图/公式/双链等）在静态序列化时会走
 * `renderToDOMSpec` 拉起一个临时 React root，缺 Provider 会崩且会在节点里裂图。
 * 这类块统一降级成一段普通段落占位；标准文本块则 100% 由官方序列化器输出。
 */
import { BlockNoteEditor } from '@blocknote/core'
import { zh as defaultEditorDictionary } from '@blocknote/core/locales'
import { locales as multiColumnLocales } from '@blocknote/xl-multi-column'
import DOMPurify from 'dompurify'
import { smartDocumentSchema } from './smartDocumentSchema'

/** 只暴露本模块真正用到的能力，避开 BlockNote 三层 schema 泛型外泄。 */
interface StaticHtmlSerializer {
  blocksToFullHTML: (blocks: unknown[]) => string
}

/**
 * 能安全静态序列化的标准块。其余（image/video/audio/file、excalidraw、math、
 * mermaid、column/columnList、table、docLink…）一律降级为文字占位。
 * 注意：这里只是「哪些块可以交给官方序列化器」的白名单，不是排版映射表 ——
 * 所有字号、对齐、颜色、列表、层级规则仍只来自编辑器那一套 CSS。
 */
const STATIC_SAFE_BLOCK_TYPES = new Set([
  'paragraph', 'heading', 'bulletListItem', 'numberedListItem',
  'checkListItem', 'quote', 'codeBlock', 'divider',
])

const BLOCK_PLACEHOLDER: Record<string, string> = {
  image: '[图片]', video: '[视频]', audio: '[音频]', file: '[附件]',
  table: '[表格]', excalidraw: '[手绘流程图]', mermaid: '[图表]', math: '[公式]',
  column: '[分栏]', columnList: '[分栏]', pageBreak: '[分页]', docLink: '[文档链接]',
}

const MAX_CHILD_BLOCKS = 8

/** 局部 hook 同步 add/remove，避免污染项目里其它使用 DOMPurify 的链路。 */
const SAFE_COLOR_VALUE = /^(?:#[\da-f]{3,8}|(?:rgb|rgba|hsl|hsla)\(\s*[\d.,%\s]+\s*\)|[a-z]+(?:-[a-z]+)*)$/i
const SAFE_TEXT_ALIGN_VALUE = /^(?:left|right|center|justify|start|end)$/i
const SAFE_LENGTH_VALUE = /^-?\d+(?:\.\d+)?(?:px|em|rem|%)$/i

function restrictInlineStyle(value: string): string {
  const kept: string[] = []
  for (const part of value.split(';')) {
    const colon = part.indexOf(':')
    if (colon <= 0) continue
    const property = part.slice(0, colon).trim().toLowerCase()
    const raw = part.slice(colon + 1).trim()
    if ((property === 'color' || property === 'background-color') && SAFE_COLOR_VALUE.test(raw)) {
      kept.push(`${property}: ${raw}`)
    } else if (property === 'text-align' && SAFE_TEXT_ALIGN_VALUE.test(raw)) {
      kept.push(`${property}: ${raw}`)
    } else if (property.startsWith('--') && (SAFE_LENGTH_VALUE.test(raw) || SAFE_COLOR_VALUE.test(raw))) {
      kept.push(`${property}: ${raw}`)
    }
  }
  return kept.join('; ')
}

const SANITIZE_OPTIONS = {
  USE_PROFILES: { html: true },
  FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form', 'button', 'select', 'textarea', 'video', 'audio', 'img'],
  FORBID_ATTR: ['contenteditable', 'draggable', 'srcset', 'onload', 'srcdoc'],
  ALLOW_DATA_ATTR: true,
}

function sanitizeEditorHtml(html: string): string {
  DOMPurify.addHook('uponSanitizeAttribute', (_node, data) => {
    if (data.attrName !== 'style') return
    const safe = restrictInlineStyle(data.attrValue)
    if (safe) data.attrValue = safe
    else data.keepAttr = false
  })
  try {
    return DOMPurify.sanitize(html, SANITIZE_OPTIONS)
  } finally {
    DOMPurify.removeHook('uponSanitizeAttribute')
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

/** 自定义行内内容（inlineMath / docLink）退化成文本，标准 text / link 原样保留。 */
function safeInline(content: unknown): Record<string, unknown>[] {
  if (typeof content === 'string') return [{ type: 'text', text: content, styles: {} }]
  if (!Array.isArray(content)) return []
  const out: Record<string, unknown>[] = []
  for (const raw of content) {
    const item = asRecord(raw)
    if (item.type === 'text') {
      out.push({ ...item })
    } else if (item.type === 'link') {
      out.push({
        type: 'link',
        href: typeof item.href === 'string' ? item.href : '',
        content: safeInline(item.content),
      })
    } else {
      const type = typeof item.type === 'string' ? item.type : ''
      out.push({
        type: 'text',
        text: typeof item.text === 'string' && item.text
          ? item.text
          : BLOCK_PLACEHOLDER[type] ?? '[内容]',
        styles: {},
      })
    }
  }
  return out
}

function safeBlock(raw: unknown): Record<string, unknown> {
  const block = asRecord(raw)
  const type = typeof block.type === 'string' ? block.type : 'paragraph'
  const props = { ...asRecord(block.props) }
  const children = Array.isArray(block.children)
    ? block.children.slice(0, MAX_CHILD_BLOCKS).map(safeBlock)
    : []
  const identity = typeof block.id === 'string' ? { id: block.id } : {}

  if (!STATIC_SAFE_BLOCK_TYPES.has(type)) {
    return {
      ...identity,
      type: 'paragraph',
      props: {},
      content: [{ type: 'text', text: BLOCK_PLACEHOLDER[type] ?? '[内容]', styles: {} }],
      children,
    }
  }
  return { ...identity, type, props, content: safeInline(block.content), children }
}

let sharedSerializer: StaticHtmlSerializer | null = null

function getSerializer(): StaticHtmlSerializer {
  if (!sharedSerializer) {
    // dictionary 必须与右栏编辑器一致：withMultiColumn 会读 multi_column 词条，
    // 缺失会在创建时抛 "Multi-column dictionary not found"。
    const editor = BlockNoteEditor.create({
      schema: smartDocumentSchema,
      dictionary: {
        ...defaultEditorDictionary,
        multi_column: multiColumnLocales.zh,
      },
    })
    sharedSerializer = editor as unknown as StaticHtmlSerializer
  }
  return sharedSerializer
}

/** blocks 数组按引用缓存：读盘/保存各生成一次新数组，渲染期不重复序列化。 */
const htmlCache = new WeakMap<object, string>()

/**
 * 把 SmartDocumentContent.blocks 转成编辑器同款 HTML。
 * 任何异常都降级为空串（调用方显示错误/空态），绝不让画布节点因此白屏。
 */
export function renderBlocksToEditorHtml(blocks: unknown): string {
  const list = Array.isArray(blocks) ? blocks : []
  if (list.length === 0) return ''
  const cacheKey = list as unknown as object
  const cached = htmlCache.get(cacheKey)
  if (cached !== undefined) return cached

  let html = ''
  try {
    const safe = list.map(safeBlock)
    html = sanitizeEditorHtml(getSerializer().blocksToFullHTML(safe))
  } catch {
    html = ''
  }
  htmlCache.set(cacheKey, html)
  return html
}
