import DOMPurify from 'dompurify'

const SANITIZE_OPTIONS = {
  ALLOWED_TAGS: [
    'a',
    'audio',
    'blockquote',
    'br',
    'caption',
    'code',
    'col',
    'colgroup',
    'details',
    'div',
    'embed',
    'em',
    'figcaption',
    'figure',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'hr',
    'i',
    'img',
    // BlockNote 的待办块（checkListItem）复制时序列化为
    // `<li><input type="checkbox" checked="">...</li>`，必须放行这个 input，
    // 否则复选框会在粘贴时被 DOMPurify 剥掉、待办退化成普通段落。
    'input',
    'li',
    'ol',
    'p',
    'pre',
    's',
    'source',
    'span',
    'strong',
    'sub',
    'summary',
    'sup',
    'table',
    'tbody',
    'td',
    'th',
    'thead',
    'tr',
    'track',
    'u',
    'ul',
    'video',
  ],
  ALLOWED_ATTR: [
    'alt',
    // 待办复选框的 type/checked/disabled 三个属性缺一不可：
    // checked 决定勾选态，type 决定 BlockNote 能否识别成 checkListItem。
    'checked',
    'colspan',
    'controls',
    'data-content-type',
    // 文档双链：BlockNote 把 propSchema 的 docId/title 序列化成这两个属性，
    // 少放行一个粘贴后引用就会退化成普通文本或丢掉目标 docId。
    'data-doc-id',
    'data-doc-title',
    'data-title',
    'data-expression',
    'data-inline-content-type',
    'data-language',
    'data-latex',
    'disabled',
    'height',
    'href',
    'loop',
    'muted',
    // details/summary（折叠列表、可折叠标题）的展开态。
    'open',
    'poster',
    'preload',
    'rel',
    'rowspan',
    'src',
    // BlockNote 的 textColor/backgroundColor 用 inline style 序列化颜色，
    // style 的具体取值由 sanitizeEditorHtml 的 hook 收紧（见下）。
    'style',
    'target',
    'title',
    'type',
    'width',
  ],
  KEEP_CONTENT: true,
  ADD_DATA_URI_TAGS: ['img'],
  ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|tel|local-file):|data:image\/(?:bmp|gif|jpeg|jpg|png|svg\+xml|webp);base64,|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i,
}

// `style` 只为保住 BlockNote 的文字色/背景色才放行。DOMPurify 只校验属性名，
// 不校验 CSS 取值，因此这里把 style 收紧成一份纯白名单（属性 + 取值），
// 挡住网页剪贴板里的 url(javascript:)、expression()、position:fixed 等。
// DOMPurify 默认放行所有 data-* 属性，所以本 hook 不需要处理自定义块属性。
const SAFE_COLOR_VALUE = /^(?:#[\da-f]{3,8}|(?:rgb|rgba|hsl|hsla)\(\s*[\d.,%\s]+\s*\)|[a-z]+(?:-[a-z]+)*)$/i
const SAFE_TEXT_ALIGN_VALUE = /^(?:left|right|center|justify|start|end)$/i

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
    }
  }
  return kept.join('; ')
}

export function sanitizeEditorHtml(html: string): string {
  // hook 同步 add/remove，避免污染全局 DOMPurify 实例（本项目只有此处用它）。
  DOMPurify.addHook('uponSanitizeAttribute', (_node, data) => {
    if (data.attrName !== 'style') return
    const safe = restrictInlineStyle(data.attrValue)
    if (safe) {
      data.attrValue = safe
    } else {
      data.keepAttr = false
    }
  })
  try {
    return DOMPurify.sanitize(html, SANITIZE_OPTIONS)
  } finally {
    DOMPurify.removeHook('uponSanitizeAttribute')
  }
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}
