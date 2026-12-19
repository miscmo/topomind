import { markdownToHTML } from '@blocknote/core'
import { normalizeFenceIndentation } from '../fenceNormalize.ts'
import { escapeUnknownHtmlTags } from './clipboardNoise.ts'
import { createBlockMathHtml, replaceInlineMathInMarkdownLine } from './mathHtml.ts'
import { markMarkdownTableLines } from './markdownDetection.ts'

function splitPlainTextLinesIntoBlocks(lines: string[]): string[] {
  const result: string[] = []
  let previousKind: 'plain' | 'quote' | 'list' | 'block' | 'blank' | 'table' = 'blank'
  let inFence = false
  const tableLines = markMarkdownTableLines(lines)

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const trimmed = line.trim()
    const fence = line.match(/^ {0,3}(`{3,}|~{3,})/)
    if (fence) inFence = !inFence

    const kind: 'plain' | 'quote' | 'list' | 'block' | 'blank' | 'table' = tableLines[index]
      ? 'table'
      : !trimmed
        ? 'blank'
        : inFence || fence
          ? 'block'
          : /^ {0,3}>/.test(line)
            ? 'quote'
            : /^(?: {0,3})(?:[-+*]|\d+[.)])\s+/.test(line) || /^\s{2,}\S/.test(line)
              ? 'list'
              : /^<(?:div|p|hr)\b/i.test(trimmed)
                ? 'block'
                : 'plain'

    // 表格块前补一个空行：markdownToHTML 的段落扫描只在「带外框的表格行」
    // 处收尾，无外框写法（项目 | 状态）会被上一段落吞掉。
    if (kind === 'table' && previousKind === 'plain' && result[result.length - 1] !== '') {
      result.push('')
    }
    if (kind === 'plain' && previousKind === 'plain' && result[result.length - 1] !== '') {
      result.push('')
    }
    result.push(line)
    previousKind = kind
  }

  return result
}

export function convertMarkdownWithMathToHtml(markdown: string): string {
  const normalizedInput = normalizeFenceIndentation(markdown)
  const normalized = normalizedInput.replace(/\r\n?/g, '\n')
  const lines = splitPlainTextLinesIntoBlocks(normalized.split('\n'))
  const convertedLines: string[] = []
  let inCodeFence = false
  let activeFence = ''

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/)
    if (fenceMatch) {
      const fence = fenceMatch[1]
      if (!inCodeFence) {
        inCodeFence = true
        activeFence = fence[0]
      } else if (fence[0] === activeFence) {
        inCodeFence = false
        activeFence = ''
      }
      convertedLines.push(line)
      continue
    }

    if (inCodeFence) {
      convertedLines.push(line)
      continue
    }

    const trimmed = line.trim()
    const singleLineBlockMatch = trimmed.match(/^\$\$\s*([\s\S]*?)\s*\$\$$/)
    if (singleLineBlockMatch) {
      convertedLines.push('')
      convertedLines.push(createBlockMathHtml(singleLineBlockMatch[1] || ''))
      convertedLines.push('')
      continue
    }

    if (trimmed === '$$') {
      const expressionLines: string[] = []
      let cursor = index + 1
      while (cursor < lines.length && lines[cursor].trim() !== '$$') {
        expressionLines.push(lines[cursor])
        cursor += 1
      }

      if (cursor < lines.length) {
        convertedLines.push('')
        convertedLines.push(createBlockMathHtml(expressionLines.join('\n').trim()))
        convertedLines.push('')
        index = cursor
        continue
      }
    }

    convertedLines.push(replaceInlineMathInMarkdownLine(line))
  }

  return escapeUnknownHtmlTags(markdownToHTML(convertedLines.join('\n')))
}
