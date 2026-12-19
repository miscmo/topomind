// HTML tags that legitimately appear in rendered markdown or rich text. Any
// other <xxx> is almost certainly literal code/text (e.g. <iostream>,
// <Component>, <xxx>) and must be escaped before DOM parsing, or the parser
// strips it as unknown markup.
//
// html/head/body/meta/style/script/link/title are document-structure tags that
// clipboard serializers (Tencent Docs, Word, web pages) wrap content in. They
// must stay REAL tags here so the later DOMPurify pass can strip them; escaping
// them into literal text is what previously leaked "<html> <body> ..." noise
// into pasted documents.
const KNOWN_HTML_TAGS = new Set([
  'a', 'abbr', 'address', 'article', 'aside', 'audio', 'b', 'blockquote', 'br', 'body',
  'caption', 'cite', 'code', 'col', 'colgroup', 'dd', 'del', 'details', 'dfn', 'div',
  'dl', 'dt', 'em', 'embed', 'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3',
  'h4', 'h5', 'h6', 'head', 'header', 'hr', 'html', 'i', 'img', 'ins',
  'kbd', 'li', 'link', 'main', 'mark', 'meta', 'nav', 'ol', 'p', 'pre',
  'q', 's', 'samp', 'script', 'section', 'small', 'source', 'span', 'strong', 'style',
  'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'time',
  'title', 'tr', 'track', 'u', 'ul', 'var', 'video',
])

/**
 * Escapes `<xxx>` sequences that are NOT legitimate HTML tags so DOM parsing
 * keeps them as literal text instead of stripping them. A sequence is a real
 * tag only when the tag name is a known HTML tag AND is followed by a valid
 * delimiter (whitespace, `>`, or `/`). This protects code pasted as markdown
 * or as partially-escaped rich-text HTML:
 *   `#include<iostream>` → `#include&lt;iostream&gt;`  (unknown tag)
 *   `if( s&(1<<i) )`     → `if( s&(1&lt;&lt;i) )`       (`<i` not a tag start)
 *   `<b>bold</b>`        → unchanged                     (known tag)
 */
export function escapeUnknownHtmlTags(html: string): string {
  // Escape a standalone `<` first (e.g. the first character of `<<`). Keep
  // comparison text such as `a < b` unchanged; HTML parsing preserves that
  // form, while `<<i` would otherwise let the second `<i` look like a tag.
  const escapedOperators = html.replace(/<(?![\s/>!?a-zA-Z])/g, '&lt;')
  return escapedOperators.replace(
    /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)/g,
    (match, slash: string, tagName: string, offset: number, full: string) => {
      const after = full.slice(offset + match.length)
      const isTagBoundary = after.length === 0 || /^[\s>/]/.test(after)
      // BlockNote 复制待办块时写出 `<input type="checkbox" checked="">`。
      // input 不在 KNOWN_HTML_TAGS 里，若一并转义，复选框会变成字面文本
      // 「<input type="checkbox" checked="">」且待办块退化。这里只放行
      // checkbox 形态；`<input type="text">` 等仍按未知标签转义，避免
      // 粘贴 HTML 源码示例时把标签吞成真实表单元素。
      const isCheckboxInput = slash === '' && tagName.toLowerCase() === 'input' && (() => {
        const tagEnd = after.indexOf('>')
        const attributes = tagEnd === -1 ? after : after.slice(0, tagEnd)
        return /\btype\s*=\s*(?:"checkbox"|'checkbox'|checkbox\b)/i.test(attributes)
      })()
      if (isTagBoundary && (KNOWN_HTML_TAGS.has(tagName.toLowerCase()) || isCheckboxInput)) {
        return match
      }
      return `&lt;${slash}${tagName}`
    },
  )
}

/**
 * True when the HTML carries real rich-text structure (blocks, lists, tables,
 * images, math). Tencent Docs / WeChat copies are the opposite: a full
 * `<html><body>` document whose body is only inline text plus an internal
 * `<sc-clipboard>` metadata block. For those we prefer text/plain (markdown)
 * over the wrapper HTML, so links and paragraphs paste cleanly instead of
 * leaking document-structure noise.
 */
export function hasMeaningfulHtmlStructure(html: string): boolean {
  if (!html) return false
  const stripped = stripClipboardMetaTags(html)
  // 媒体 / 折叠 / 待办标签也算「有结构」：否则只含 <video> 或
  // <details> 的剪贴板 HTML 会被误判成纯 inline 文本，改走 text/plain
  // 的 markdown 分支，媒体块和折叠结构直接消失。
  return /<(?:p|div|h[1-6]|ul|ol|li|table|tr|td|th|blockquote|pre|img|hr|br|strong|b|em|i|u|s|del|a|code|mark|sub|sup|span|video|audio|embed|figure|figcaption|details|summary|input)\b/i.test(stripped)
}

/**
 * Removes Tencent Docs' internal `<sc-clipboard ...>...</sc-clipboard>` blocks
 * from clipboard HTML. Their `block-data` attribute repeats the copied text as
 * JSON, so keeping them leaks duplicated raw text (and attribute noise) into
 * the document. The real content is already serialized as normal nodes in the
 * same HTML body, so the block can be dropped entirely.
 *
 * Handles both self-closing and paired forms and matches on a full tag-name
 * boundary (`<sc-clipboard>` vs the hypothetical `<sc-clipboardX>`).
 */
export function stripClipboardMetaTags(html: string): string {
  if (!html) return html
  const selfClosing = html.replace(/<sc-clipboard\b[^>]*\/>/gi, '')
  return selfClosing.replace(/<sc-clipboard\b[^>]*>[\s\S]*?<\/sc-clipboard\s*>/gi, '')
}

/**
 * Recovers user-facing text from clipboard HTML whose only real content is
 * text (typical for Tencent Docs / WeChat copies): strips document-structure
 * wrappers (`<html>/<body>`...) and internal meta tags (`<sc-clipboard>`),
 * then falls back to plain text. Used when the renderer must NOT trust
 * `text/html` (no real formatting) and `text/plain` may itself carry the
 * wrapper noise.
 */
export function stripClipboardHtmlNoise(html: string): string {
  if (!html) return ''
  const withoutMeta = stripClipboardMetaTags(html)
    .replace(/<(?:br\s*\/?)>/gi, '\n')
    .replace(/<\/?(?:p|div|li|blockquote|h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<\/?(?:html|head|body|meta|style|script|link|title|font)\b[^>]*>/gi, '')
  return withoutMeta
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line, index, lines) => line.length > 0 || (index > 0 && index < lines.length - 1))
    .join('\n')
    .trim()
}
