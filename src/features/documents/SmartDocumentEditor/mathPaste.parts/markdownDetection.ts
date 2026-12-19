import { stripClipboardMetaTags } from './clipboardNoise.ts'

/**
 * 下面三个「粘贴内容探测」以前用带跨行惰性量词的正则：
 *   /(^|\n)\s*\$\$[\s\S]*?\$\$\s*($|\n)/m
 *   /(\*\*|__)(?!\s)[\s\S]+?(?<!\s)\1/
 *   /\[[^\]]+\]\([^)]+\)/
 * 只要文本里出现大量「有开头、没有合法闭合」的片段（从网页 / 日志粘来的
 * $$ 行、未闭合的 [ 等），每个起点都会一路扫到文末 → O(n²)。实测 240KB
 * 的 "$$abc\n" 重复耗时 7.7s、"**abc\n" 重复 3.3s、"[abc" 重复 3.1s，
 * 且都在 pasteHandler 的同步路径上。改成单次线性扫描，语义保持一致。
 */
const WHITESPACE_CHAR = /\s/

function isInlineSpace(ch: string | undefined): boolean {
  return ch !== undefined && ch !== '\n' && WHITESPACE_CHAR.test(ch)
}

/** `$$...$$`：开标记须在行首、闭标记须在行尾，单次扫描 O(n) */
function containsBlockMathDelimiter(text: string): boolean {
  let open = false
  let index = 0
  while (index < text.length) {
    if (text[index] !== '$' || text[index + 1] !== '$') {
      index += 1
      continue
    }
    let before = index - 1
    while (isInlineSpace(text[before])) before -= 1
    const atLineStart = before < 0 || text[before] === '\n'
    let after = index + 2
    while (isInlineSpace(text[after])) after += 1
    const atLineEnd = after >= text.length || text[after] === '\n'
    if (open) {
      if (atLineEnd) return true
    } else if (atLineStart) {
      open = true
    }
    index += 2
  }
  return false
}

function hasPairedEmphasisMarker(text: string, marker: string): boolean {
  let open = false
  let index = 0
  while (index < text.length) {
    if (!text.startsWith(marker, index)) {
      index += 1
      continue
    }
    const next = text[index + marker.length]
    const previous = text[index - 1]
    if (open && previous !== undefined && !WHITESPACE_CHAR.test(previous)) return true
    open = next !== undefined && !WHITESPACE_CHAR.test(next)
    index += marker.length
  }
  return false
}

/** `**...**` / `__...__`：两种标记各自扫一遍，仍是 O(n) */
function containsEmphasisDelimiter(text: string): boolean {
  return hasPairedEmphasisMarker(text, '**') || hasPairedEmphasisMarker(text, '__')
}

/** `[label](target)`：状态机只扫一遍，不依赖跨行惰性匹配 */
function containsMarkdownLink(text: string): boolean {
  let labelStart = -1
  let targetStart = -1
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]
    if (targetStart >= 0) {
      if (ch === ')' && index > targetStart + 1) return true
      if (ch === '[') {
        targetStart = -1
        labelStart = index
      }
      continue
    }
    if (labelStart >= 0) {
      if (ch === ']') {
        if (index > labelStart + 1 && text[index + 1] === '(') targetStart = index + 1
        else labelStart = -1
      } else if (ch === '[') {
        labelStart = index
      }
      continue
    }
    if (ch === '[') labelStart = index
  }
  return false
}

export function containsMathDelimiters(text: string): boolean {
  if (!text) return false
  return containsBlockMathDelimiter(text) || /(^|[^\\])\$[^$\n]+\$(?!\$)/m.test(text)
}

/**
 * GFM 管道表格的分隔行：`| --- | :---: | ---: |`，也兼容无外框的 `--- | ---`。
 * 判据与 @blocknote/core 的 markdownToHTML/tryParseTable 保持一致：至少一个
 * `|`，每格是「可选冒号 + 至少一条短横 + 可选冒号」，其余只允许空白 / 竖线。
 */
const MARKDOWN_TABLE_SEPARATOR_LINE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/

function isMarkdownTableSeparatorLine(line: string): boolean {
  return line.includes('|') && MARKDOWN_TABLE_SEPARATOR_LINE.test(line)
}

function isMarkdownTableStart(lines: string[], index: number): boolean {
  if (index + 1 >= lines.length) return false
  return lines[index].includes('|') && isMarkdownTableSeparatorLine(lines[index + 1])
}

/**
 * 剪贴板文本里是否含 GFM 表格源码。之前 containsMarkdownDelimiters 只认
 * 标题 / 列表 / 加粗 / 链接，粘贴 `| 名称 | 说明 |\n| --- | --- |` 会落到
 * defaultPasteHandler，用户看到的就是一堆表格源码。按行线性扫描，避免大段
 * 剪贴板文本在 pasteHandler 的同步路径上退化成 O(n²)。
 */
export function containsMarkdownTable(text: string): boolean {
  if (!text || !text.includes('|')) return false
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  for (let index = 0; index + 1 < lines.length; index += 1) {
    if (isMarkdownTableStart(lines, index)) return true
  }
  return false
}

/**
 * 标记属于同一个 GFM 表格的连续行（表头 + 分隔行 + 数据行），并跳过代码
 * 围栏内部。splitPlainTextLinesIntoBlocks 会给相邻纯文本行之间插空行以拆成
 * 多个段落，那会把表格拆散，markdownToHTML 就再也认不出表格：表格行必须
 * 原样保持连续。
 */
export function markMarkdownTableLines(lines: string[]): boolean[] {
  const flags = lines.map(() => false)
  let inFence = false
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    if (/^ {0,3}(`{3,}|~{3,})/.test(line)) {
      inFence = !inFence
      index += 1
      continue
    }
    if (inFence || !isMarkdownTableStart(lines, index)) {
      index += 1
      continue
    }
    flags[index] = true
    let cursor = index + 1
    while (cursor < lines.length && lines[cursor].includes('|')) {
      flags[cursor] = true
      cursor += 1
    }
    index = cursor
  }
  return flags
}

/** 剪贴板 HTML 自身是否已经带渲染好的表格（而非 markdown 源码的外壳）。 */
export function hasRenderedHtmlTable(html: string): boolean {
  return /<table\b/i.test(stripClipboardMetaTags(html))
}

/**
 * 挑选本次粘贴要按 markdown 解析成表格的源文本；返回 null 表示不该接管。
 * 典型来源：AI 回答的「复制 markdown」、md 文件 / VSCode / 网页里选中源码，
 * 这些剪贴板常只有 text/plain，或 text/html 只是 <pre>/<p>/<span> 包着源码。
 * 若 HTML 里本来就是渲染好的 <table>，必须留给富文本路径，否则列宽、
 * 合并单元格等会丢失。
 */
export function getMarkdownTablePasteSource(
  markdown: string,
  plainText: string,
  html: string,
): string | null {
  if (html && hasRenderedHtmlTable(html)) return null
  if (containsMarkdownTable(markdown)) return markdown
  if (containsMarkdownTable(plainText)) return plainText
  return null
}

export function containsMarkdownDelimiters(text: string): boolean {
  if (!text) return false
  return (
    // Bold / Italic (e.g. **bold** or __bold__)
    containsEmphasisDelimiter(text) ||
    // GFM 管道表格（| a | b | + | --- | --- |）
    containsMarkdownTable(text) ||
    // Headings
    /(^|\n)#{1,6}\s/.test(text) ||
    // Lists
    /(^|\n)\s*([*+-]|\d+\.)\s/.test(text) ||
    // Blockquote
    /(^|\n)>\s/.test(text) ||
    // Code block or inline code
    /`{1,3}[^`]+`{1,3}/.test(text) ||
    // Links
    containsMarkdownLink(text)
  )
}

export function containsStrictMarkdownDelimiters(text: string): boolean {
  if (!text) return false
  return (
    // Bold / Italic (e.g. **bold** or __bold__)
    containsEmphasisDelimiter(text) ||
    // Code block or inline code
    /`{1,3}[^`]+`{1,3}/.test(text) ||
    // Links
    containsMarkdownLink(text)
  )
}
