import { escapeHtml, sanitizeEditorHtml } from './htmlSanitize.ts'
import { escapeUnknownHtmlTags, stripClipboardMetaTags } from './clipboardNoise.ts'
import { containsMathDelimiters } from './markdownDetection.ts'
import { createBlockMathHtml, replaceInlineMathInText } from './mathHtml.ts'

function createTemplateFragment(html: string): DocumentFragment {
  const template = document.createElement('template')
  template.innerHTML = html
  return template.content
}

function replaceInlineMathInHtmlDocument(root: ParentNode) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const textNodes: Text[] = []

  while (walker.nextNode()) {
    const current = walker.currentNode
    if (!(current instanceof Text)) continue
    const parentElement = current.parentElement
    if (!parentElement) continue
    if (parentElement.closest('code, pre, [data-inline-content-type], [data-content-type="math"]')) continue
    textNodes.push(current)
  }

  for (const textNode of textNodes) {
    const originalText = textNode.textContent || ''
    if (!containsMathDelimiters(originalText)) continue

    const html = replaceInlineMathInText(originalText)
    if (html === originalText) continue

    textNode.replaceWith(createTemplateFragment(html))
  }
}

function isMathMarkerElement(element: Element): boolean {
  if (element.closest('code, pre, [data-content-type="math"]')) return false
  return (element.textContent || '').replace(/\r\n?/g, '\n').trim() === '$$'
}

function isIgnorableMathGap(node: ChildNode): boolean {
  if (node.nodeType === Node.TEXT_NODE) {
    return !(node.textContent || '').trim()
  }
  if (!(node instanceof HTMLElement)) return false
  if (node.closest('code, pre, [data-content-type="math"]')) return false
  return !(node.textContent || '').trim()
}

function collectContainerText(elements: HTMLElement[]): string {
  return elements
    .map((element) => (element.textContent || '').replace(/\r\n?/g, '\n').trim())
    .filter(Boolean)
    .join('\n')
}

function replaceSplitBlockMathSequences(container: ParentNode) {
  const childNodes = Array.from(container.childNodes)
  for (let index = 0; index < childNodes.length; index += 1) {
    const startNode = childNodes[index]
    if (!(startNode instanceof HTMLElement) || !isMathMarkerElement(startNode)) continue

    const expressionNodes: HTMLElement[] = []
    let cursor = index + 1
    let closingNode: HTMLElement | null = null

    while (cursor < childNodes.length) {
      const currentNode = childNodes[cursor]
      if (currentNode instanceof HTMLElement && isMathMarkerElement(currentNode)) {
        closingNode = currentNode
        break
      }

      if (isIgnorableMathGap(currentNode)) {
        cursor += 1
        continue
      }

      if (!(currentNode instanceof HTMLElement)) {
        expressionNodes.length = 0
        break
      }

      if (currentNode.querySelector('[data-content-type="math"]')) {
        expressionNodes.length = 0
        break
      }

      expressionNodes.push(currentNode)
      cursor += 1
    }

    if (!closingNode || expressionNodes.length === 0) continue

    const expression = collectContainerText(expressionNodes)
    if (!expression) continue

    const fragment = createTemplateFragment(createBlockMathHtml(expression))
    const insertionAnchor = closingNode.nextSibling

    for (let removeIndex = index; removeIndex <= cursor; removeIndex += 1) {
      childNodes[removeIndex]?.parentNode?.removeChild(childNodes[removeIndex])
    }

    container.insertBefore(fragment, insertionAnchor)
    return replaceSplitBlockMathSequences(container)
  }
}

function replaceSingleElementBlockMath(root: ParentNode) {
  const candidates = Array.from(root.querySelectorAll('p, div, li, blockquote'))
  for (const candidate of candidates) {
    if (candidate.closest('code, pre, [data-content-type="math"]')) continue
    if (candidate.querySelector('p, div, li, blockquote')) continue

    const text = (candidate.textContent || '').replace(/\r\n?/g, '\n').trim()
    const blockMatch = text.match(/^\$\$\s*([\s\S]*?)\s*\$\$$/)
    if (!blockMatch) continue

    candidate.replaceWith(createTemplateFragment(createBlockMathHtml(blockMatch[1] || '')))
  }
}

function replaceBlockMathInHtmlDocument(root: ParentNode) {
  replaceSplitBlockMathSequences(root)
  if (root instanceof Element) {
    for (const container of root.querySelectorAll('blockquote, li')) {
      replaceSplitBlockMathSequences(container)
    }
  }
  replaceSingleElementBlockMath(root)
}

function replaceBlockMarkdownInHtmlDocument(root: ParentNode) {
  if (!(root instanceof Element)) return

  // 1. Fix <pre> blocks without <code> (common in many rich text editors)
  const pres = Array.from(root.querySelectorAll('pre'))
  for (const pre of pres) {
    if (!pre.querySelector('code')) {
      const code = document.createElement('code')
      code.textContent = pre.textContent || ''
      pre.innerHTML = ''
      pre.appendChild(code)
    }
  }

  // 2. Detect literal block markdown like ``` in paragraphs and convert to <pre><code>
  const blockElements = Array.from(root.querySelectorAll('p, div'))
  for (let i = 0; i < blockElements.length; i++) {
    const startEl = blockElements[i]
    if (!startEl.parentElement) continue

    const text = (startEl.textContent || '').trim()
    const match = text.match(/^(`{3,})(\w*)$/)
    if (!match) continue

    const fence = match[1]
    const language = match[2]

    let j = i + 1
    let closingEl: Element | null = null
    const contentElements: Element[] = []

    while (j < blockElements.length) {
      const nextEl = blockElements[j]
      if (nextEl.parentElement !== startEl.parentElement) break
      const nextText = (nextEl.textContent || '').trim()
      if (nextText === fence) {
        closingEl = nextEl
        break
      }
      contentElements.push(nextEl)
      j++
    }

    if (closingEl) {
      const pre = document.createElement('pre')
      const code = document.createElement('code')
      if (language) code.setAttribute('data-language', language)

      code.textContent = contentElements.map(el => el.textContent || '').join('\n')
      pre.appendChild(code)

      startEl.replaceWith(pre)
      closingEl.remove()
      contentElements.forEach(el => el.remove())

      i = j
    }
  }
}

function replaceInlineMarkdownInHtmlDocument(root: ParentNode) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const textNodes: Text[] = []

  while (walker.nextNode()) {
    const current = walker.currentNode
    if (!(current instanceof Text)) continue
    const parentElement = current.parentElement
    if (!parentElement) continue
    if (parentElement.closest('code, pre, [data-inline-content-type], [data-content-type]')) continue
    textNodes.push(current)
  }

  for (const textNode of textNodes) {
    const originalText = textNode.textContent || ''
    if (!originalText.trim()) continue

    let newHtml = escapeHtml(originalText)
    let changed = false

    // Inline code
    if (/`([^`\n]+)`/.test(newHtml)) {
      newHtml = newHtml.replace(/`([^`\n]+)`/g, '<code>$1</code>')
      changed = true
    }

    // Bold
    if (/\*\*([^*\n]+)\*\*/.test(newHtml)) {
      newHtml = newHtml.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      changed = true
    }
    if (/__([^_\n]+)__/.test(newHtml)) {
      newHtml = newHtml.replace(/__([^_\n]+)__/g, '<strong>$1</strong>')
      changed = true
    }

    // Italic
    if (/(?<!\*)\*([^*\n]+)\*(?!\*)/.test(newHtml)) {
      newHtml = newHtml.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '<em>$1</em>')
      changed = true
    }
    if (/(?<!_)_([^_\n]+)_(?!_)/.test(newHtml)) {
      newHtml = newHtml.replace(/(?<!_)_([^_\n]+)_(?!_)/g, '<em>$1</em>')
      changed = true
    }

    if (changed) {
      const template = document.createElement('template')
      template.innerHTML = newHtml
      textNode.replaceWith(template.content)
    }
  }
}

export function convertMixedHtmlToHtml(html: string): string {
  // Drop Tencent Docs' <sc-clipboard> metadata BEFORE escaping: its block-data
  // JSON contains the copied text again, and its attribute braces/quotes would
  // otherwise survive as literal noise in the pasted document.
  const strippedHtml = stripClipboardMetaTags(html)

  // Protect literal code angle brackets (<iostream>, <xxx>) from being
  // stripped by DOMPurify/DOM parsing: escape any tag that is not a known
  // HTML tag before sanitizing, so it survives as text.
  const sanitizedHtml = sanitizeEditorHtml(escapeUnknownHtmlTags(strippedHtml))
  const parser = new DOMParser()
  const doc = parser.parseFromString(sanitizedHtml, 'text/html')

  // 1. 深度解析并转换 HTML 中的 Markdown 语法（块级与行内）
  replaceBlockMarkdownInHtmlDocument(doc.body)
  replaceInlineMarkdownInHtmlDocument(doc.body)

  // 2. 深度解析并转换 HTML 中的数学公式
  replaceBlockMathInHtmlDocument(doc.body)
  replaceInlineMathInHtmlDocument(doc.body)

  return sanitizeEditorHtml(doc.body.innerHTML)
}
