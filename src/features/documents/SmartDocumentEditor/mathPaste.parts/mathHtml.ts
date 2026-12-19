import { escapeHtml } from './htmlSanitize.ts'

export function createInlineMathHtml(latex: string): string {
  return `<span data-inline-content-type="inlineMath" data-latex="${escapeHtml(latex)}"></span>`
}

export function createBlockMathHtml(expression: string): string {
  return `<div data-content-type="math" data-expression="${escapeHtml(expression)}"></div>`
}

export function replaceInlineMathInText(text: string): string {
  return text.replace(/(^|[^\\$])\$([^$\n]+?)\$(?!\$)/g, (_match, prefix: string, latex: string) => {
    return `${prefix}${createInlineMathHtml(latex)}`
  })
}

export function replaceInlineMathInMarkdownLine(line: string): string {
  const segments = line.split(/(`+[^`]*?`+)/g)
  return segments.map((segment) => {
    if (/^`+[^`]*?`+$/.test(segment)) {
      return segment
    }
    return replaceInlineMathInText(segment)
  }).join('')
}
