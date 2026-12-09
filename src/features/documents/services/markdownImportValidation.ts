/**
 * Markdown → 智能文档导入的格式校验与兼容规范化（纯函数，零 DOM 依赖）。
 *
 * 设计口径：
 * - 这不是 HTML 导入。HTML 导入是「原样字节复制 + 只读引用卡片」；这里的产物必须是
 *   软件认可的 smart 文档（BlockNote blocks），导入后可自由编辑、自动保存。
 * - 转换前先整体校验：**任何**文件出现致命格式错误就停止整批导入，一篇都不创建。
 * - 兼容性优先：CRLF / BOM / 全角空格 / 无空格的标题与列表 / 缩进围栏 / 错列 GFM
 *   表格 / 多余空行等都在本层就地修复，只记 warning，不阻断。
 * - 致命的只有真正会让内容整片丢失或根本不是文本的情况：空文件、控制字符 / 非
 *   UTF-8、未闭合的代码围栏、转换结果为空、转换后仍残留大量未解析的 md 标记。
 *
 * 围栏判定刻意与 SmartDocumentEditor 的粘贴链路保持一致
 * （convertMarkdownWithMathToHtml / splitPlainTextLinesIntoBlocks 都用同一套规则），
 * 避免「校验说没问题、转换时却把半篇文章吞进代码块」这种静默丢格式。
 */
// 与粘贴链路共用同一份围栏修正；Node 门禁脚本直跑 .ts，值导入带后缀。
import { normalizeFenceIndentation } from '../SmartDocumentEditor/fenceNormalize.ts'

const MB = 1024 * 1024

/** 与主进程 electron/file-service.js 的 TOPO_MARKDOWN_IMPORT 由验证脚本断言一致。 */
export const MARKDOWN_IMPORT_LIMITS = {
  extensions: ['md', 'markdown', 'mdown', 'mkd'] as readonly string[],
  maxFileBytes: 8 * MB,
  maxFiles: 20,
  maxTotalBytes: 40 * MB,
} as const

export interface MarkdownImportIssue {
  fileName: string
  /** 0 = 文件级问题，没有具体行号 */
  line: number
  message: string
}

export interface MarkdownImportStats {
  lines: number
  characters: number
  codeFences: number
  tables: number
}

export interface MarkdownImportValidation {
  fileName: string
  /** 兼容规范化后的 Markdown，交给 md→HTML→blocks 转换器 */
  markdown: string
  fatal: MarkdownImportIssue[]
  warnings: MarkdownImportIssue[]
  stats: MarkdownImportStats
}

/** 转换阶段抛出的、带文件名与行号的致命错误。 */
export class MarkdownImportError extends Error {
  readonly fileName: string
  readonly line: number

  constructor(fileName: string, line: number, message: string) {
    super(message)
    this.name = 'MarkdownImportError'
    this.fileName = fileName
    this.line = line
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function lineNumberOf(text: string, offset: number): number {
  let line = 1
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1
  }
  return line
}

/** 按 GFM 规则拆表格行，识别转义的 `\|`。 */
export function splitMarkdownTableRow(line: string): string[] {
  let body = line.trim()
  if (body.startsWith('|')) body = body.slice(1)
  if (body.endsWith('|')) body = body.slice(0, -1)
  const cells: string[] = []
  let current = ''
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]
    if (ch === '\\' && body[i + 1] === '|') {
      current += '|'
      i += 1
      continue
    }
    if (ch === '|') {
      cells.push(current)
      current = ''
      continue
    }
    current += ch
  }
  cells.push(current)
  return cells
}

/** 含 `|` 且每格都是 `-` / `:` 的分隔行；单独一行 `---` 是水平线，不算表格。 */
export function isMarkdownTableSeparator(line: string): boolean {
  if (!line.includes('|')) return false
  const cells = splitMarkdownTableRow(line)
  return cells.length > 0 && cells.every((cell) => /^:?-{1,}:?$/.test(cell.trim()))
}

function padTableRow(line: string, columns: number, separator: boolean): string {
  const trimmed = line.trim()
  const leading = trimmed.startsWith('|')
  const trailing = trimmed.endsWith('|')
  const cells = splitMarkdownTableRow(trimmed)
  while (cells.length < columns) cells.push(separator ? '---' : '')
  const filled = cells.map((cell) => (separator ? '---' : cell.trim()))
  if (leading || trailing) {
    return `${leading ? '|' : ''}${filled.map((cell) => ` ${cell} `).join('|')}${trailing ? '|' : ''}`
  }
  return filled.join(' | ')
}

function emptyTableHeader(columns: number): string {
  return `|${Array.from({ length: columns }, () => '  ').join('|')}|`
}

/** 标题 1~6 级补空格；7 级及以上折成 6 级并保留多余的 # 作为文本，不丢字。 */
function normalizeHeadingMarker(line: string): string {
  const tooDeep = line.match(/^(#{7,})\s*(.*)$/)
  if (tooDeep) return `###### ${tooDeep[1].slice(6)} ${tooDeep[2]}`.trimEnd()
  return line.replace(/^(#{1,6})([^#\s])/, '$1 $2')
}

/** `-项目` / `1.项目` / `>引用` 这类常见紧凑写法补一个空格，但不碰 `---` 水平线。 */
function normalizeBlockMarker(line: string): string {
  const bullet = line.match(/^( {0,3})([-+*])([^\s\-+*])/)
  if (bullet) return `${bullet[1]}${bullet[2]} ${line.slice(bullet[1].length + 1)}`
  const ordered = line.match(/^( {0,3})(\d+[.)])([^\s])/)
  if (ordered) return `${ordered[1]}${ordered[2]} ${line.slice(ordered[1].length + ordered[2].length)}`
  const quote = line.match(/^( {0,3}>+)([^\s>])/)
  if (quote) return `${quote[1]} ${line.slice(quote[1].length)}`
  return line
}

interface WarningCollector {
  add(line: number, message: string): void
}

function createWarningCollector(fileName: string): { warnings: MarkdownImportIssue[], collector: WarningCollector } {
  const warnings: MarkdownImportIssue[] = []
  const seen = new Set<string>()
  return {
    warnings,
    collector: {
      add(line, message) {
        const key = message
        if (seen.has(key)) return
        seen.add(key)
        if (warnings.length >= 12) return
        warnings.push({ fileName, line, message })
      },
    },
  }
}

/**
 * 把「没有表头 / 列数不齐」的 GFM 表格补成解析器能识别的形状。
 * BlockNote 的 markdownToHTML 只在表头与分隔行列数一致时才生成 <table>，
 * 缺列会直接把整段表格降级成普通段落 —— 这正是人工粘贴时最常见的格式丢失。
 */
function repairMarkdownTables(
  lines: string[],
  warn: WarningCollector,
  onTable: () => void,
): string[] {
  const out: string[] = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    if (!isMarkdownTableSeparator(line)) {
      out.push(line)
      index += 1
      continue
    }
    onTable()
    let header = out[out.length - 1]
    if (!header || !header.includes('|')) {
      // 只记下要补的表头：下面统一 out.push(补列后的表头)，避免重复插入两行。
      header = emptyTableHeader(splitMarkdownTableRow(line).length)
      warn.add(index + 1, '表格缺少表头行，已自动补一行空表头')
    } else {
      out.pop()
    }
    const dataRows: string[] = []
    let cursor = index + 1
    while (cursor < lines.length && lines[cursor].includes('|') && lines[cursor].trim()) {
      dataRows.push(lines[cursor])
      cursor += 1
    }
    const columns = Math.max(
      splitMarkdownTableRow(header).length,
      splitMarkdownTableRow(line).length,
      ...dataRows.map((row) => splitMarkdownTableRow(row).length),
    )
    const headerColumns = splitMarkdownTableRow(header).length
    if (headerColumns !== splitMarkdownTableRow(line).length) {
      warn.add(index + 1, '表格分隔行列数与表头不一致，已自动补齐')
    }
    if (dataRows.some((row) => splitMarkdownTableRow(row).length !== headerColumns)) {
      warn.add(index + 2, '表格数据行列数不齐，已按最大列数补齐空单元格')
    }
    out.push(padTableRow(header, columns, false))
    out.push(padTableRow(line, columns, true))
    for (const row of dataRows) out.push(padTableRow(row, columns, false))
    index = cursor
  }
  return out
}

/** 粗略统计未闭合的块级 HTML 标签；md 里内联 HTML 合法，只提示不阻断。 */
function warnUnclosedHtmlTags(text: string, warn: WarningCollector, lines: string[]): void {
  const tags = new Set(['div', 'table', 'thead', 'tbody', 'tr', 'ul', 'ol', 'blockquote', 'pre', 'details', 'section', 'article'])
  const counts = new Map<string, number>()
  const pattern = /<\/?([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*>/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    const tag = match[1].toLowerCase()
    if (!tags.has(tag)) continue
    const closing = match[0].startsWith('</')
    const selfClosing = match[0].endsWith('/>')
    if (closing || selfClosing) continue
    counts.set(tag, (counts.get(tag) ?? 0) + 1)
  }
  const closePattern = /<\/([a-zA-Z][a-zA-Z0-9-]*)\s*>/g
  while ((match = closePattern.exec(text)) !== null) {
    const tag = match[1].toLowerCase()
    if (!tags.has(tag)) continue
    counts.set(tag, Math.max(0, (counts.get(tag) ?? 0) - 1))
  }
  const unclosed = [...counts.values()].reduce((sum, value) => sum + value, 0)
  if (unclosed > 0) {
    const at = lines.findIndex((line) => /<[a-zA-Z][a-zA-Z0-9-]*\b[^>]*>/i.test(line))
    warn.add(at + 1, `检测到 ${unclosed} 处可能未闭合的 HTML 标签，已按 Markdown 原样保留`)
  }
}

/**
 * 校验 + 规范化单个 Markdown 源文本。**不会抛异常**：致命问题以 fatal 返回，
 * 由调用方汇总后决定是否中止整批导入。
 */
export function validateMarkdownSource(rawText: string, fileName: string): MarkdownImportValidation {
  const fatal: MarkdownImportIssue[] = []
  const { warnings, collector: warn } = createWarningCollector(fileName)
  const source = typeof rawText === 'string' ? rawText : ''
  const emptyResult = (): MarkdownImportValidation => ({
    fileName, markdown: '', fatal, warnings,
    stats: { lines: 0, characters: source.length, codeFences: 0, tables: 0 },
  })

  if (!/\S/.test(source)) {
    fatal.push({ fileName, line: 0, message: '文件为空或只含空白字符' })
    return emptyResult()
  }

  // 二进制 / 错误编码：控制字符与大量 U+FFFD 会让后续解析吞掉整篇正文。
  // eslint-disable-next-line no-control-regex -- 格式校验：有意检测非法控制字符
  const controlMatch = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.exec(source)
  if (controlMatch) {
    fatal.push({
      fileName,
      line: lineNumberOf(source, controlMatch.index),
      message: '含非法控制字符，文件可能不是纯文本 Markdown',
    })
    return emptyResult()
  }
  let replacementCount = 0
  for (let i = 0; i < source.length; i += 1) {
    if (source.charCodeAt(i) === 0xfffd) replacementCount += 1
  }
  if (replacementCount >= 8 || (replacementCount >= 3 && replacementCount / source.length > 0.002)) {
    fatal.push({
      fileName, line: 0,
      message: '疑似非 UTF-8 编码（存在大量乱码替换符），请先将文件另存为 UTF-8 再导入',
    })
    return emptyResult()
  }

  // ===== 全文级兼容 =====
  let normalized = source.replace(/^\uFEFF/, '')
  if (normalized !== source) warn.add(1, '已移除 UTF-8 BOM')
  const crlf = /\r\n?/.test(normalized)
  normalized = normalized.replace(/\r\n?/g, '\n')
  if (crlf) warn.add(1, '已把 CRLF / CR 换行统一为 LF')
  if (normalized.includes('\u3000')) {
    normalized = normalized.replace(/\u3000/g, ' ')
    warn.add(1, '已把全角空格归一为普通空格')
  }
  // 与粘贴链路共用围栏缩进修正：列表项下面 4+ 空格缩进的 ``` 提升到顶层，
  // 否则校验和转换会对同一段文字给出不同结论。
  const dedented = normalizeFenceIndentation(normalized)
  if (dedented !== normalized) warn.add(1, '已修正代码块围栏的缩进')
  normalized = dedented

  // ===== 逐行扫描：围栏状态、紧凑标记、Tab、空行 =====
  const rawLines = normalized.split('\n')
  const scanned: string[] = []
  let inFence = false
  let activeFence = ''
  let fenceStartLine = 0
  let codeFences = 0
  let consecutiveBlank = 0
  let sawTab = false
  let sawDeepHeading = false
  let sawLongLine = false
  let standaloneMathLines = 0

  for (let index = 0; index < rawLines.length; index += 1) {
    let line = rawLines[index]
    const lineNumber = index + 1
    const fence = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/)
    if (fence) {
      if (!inFence) {
        inFence = true
        activeFence = fence[1][0]
        fenceStartLine = lineNumber
        codeFences += 1
      } else if (fence[1][0] === activeFence) {
        inFence = false
        activeFence = ''
      }
      scanned.push(line)
      consecutiveBlank = 0
      continue
    }
    if (inFence) {
      // 代码块内一个字符都不改：Tab、#、-、表格竖线都是代码正文。
      scanned.push(line)
      consecutiveBlank = 0
      continue
    }

    if (line.includes('\t')) {
      sawTab = true
      line = line.replace(/\t/g, '  ')
    }
    if (/^\s*\$\$\s*$/.test(line)) standaloneMathLines += 1
    if (/^#{7,}/.test(line)) sawDeepHeading = true
    if (line.length > 2000) sawLongLine = true

    const heading = normalizeHeadingMarker(line)
    line = heading === line ? normalizeBlockMarker(line) : heading

    if (!line.trim()) {
      consecutiveBlank += 1
      if (consecutiveBlank > 2) continue
    } else {
      consecutiveBlank = 0
    }
    scanned.push(line)
  }

  if (inFence) {
    fatal.push({
      fileName,
      line: fenceStartLine,
      message: `第 ${fenceStartLine} 行开始的代码块围栏（\`\`\` / ~~~）没有闭合，继续导入会让后面整篇内容被吞进代码块`,
    })
    return {
      fileName, markdown: scanned.join('\n'), fatal, warnings,
      stats: { lines: scanned.length, characters: source.length, codeFences, tables: 0 },
    }
  }

  if (sawTab) warn.add(1, '已把正文中（代码块外）的 Tab 转为空格，避免破坏列表与表格')
  if (sawDeepHeading) warn.add(1, '存在 7 级以上的标题标记，已按 6 级标题兼容处理')
  if (sawLongLine) warn.add(1, '存在超长单行，导入后建议手动分段以便编辑')
  if (standaloneMathLines % 2 === 1) warn.add(1, '存在未配对的 $$ 公式定界符，已按普通文本兼容处理')
  if (/^---\s*$/.test(scanned[0] ?? '') && scanned.slice(1, 30).some((line) => /^---\s*$/.test(line))) {
    warn.add(1, '文件含 YAML frontmatter，将作为普通文本保留在正文里')
  }
  const localImages = source.match(/!\[[^\]]*\]\((?!https?:|data:|#|\/)[^)\s]+/g)
  if (localImages && localImages.length > 0) {
    warn.add(1, `含 ${localImages.length} 处本地图片引用，导入后相对路径可能失效，请检查后再另存附件`)
  }
  warnUnclosedHtmlTags(normalized, warn, scanned)
  if (source.length > 200_000) warn.add(1, '文件较大，转换可能需要几秒钟')

  // ===== 表格兼容（第二遍，保持与 markdownToHTML 的列数约定一致） =====
  let tableCount = 0
  const repaired = repairMarkdownTables(scanned, warn, () => { tableCount += 1 })
  // 尾部连续空行只留一个，避免生成一堆空段落块。
  while (repaired.length > 1 && !repaired[repaired.length - 1].trim() && !repaired[repaired.length - 2].trim()) {
    repaired.pop()
  }

  return {
    fileName,
    markdown: repaired.join('\n'),
    fatal,
    warnings,
    stats: {
      lines: repaired.length,
      characters: source.length,
      codeFences,
      tables: tableCount,
    },
  }
}

/** 汇总整批的致命问题，供调用方在写盘之前一次性判定「停止导入」。 */
export function collectFatalIssues(validations: readonly MarkdownImportValidation[]): MarkdownImportIssue[] {
  return validations.flatMap((validation) => validation.fatal)
}

/** toast 文案：致命错误逐条列出（带文件名与行号），最多若干条，避免撑爆浮层。 */
export function formatMarkdownImportIssues(issues: readonly MarkdownImportIssue[], limit = 6): string {
  const shown = issues.slice(0, limit).map((issue) => (
    `· ${issue.fileName}${issue.line ? ` 第 ${issue.line} 行` : ''}：${issue.message}`
  ))
  if (issues.length > limit) shown.push(`…另有 ${issues.length - limit} 处问题`)
  return shown.join('\n')
}

function blockPlainText(block: Record<string, unknown>): string {
  const content = block.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((part) => (isRecord(part) && typeof part.text === 'string' ? part.text : '')).join('')
  }
  return typeof block.text === 'string' ? block.text : ''
}

/**
 * 转换后的最后一道闸：结果为空、或大量块里仍留着没被吃掉的 Markdown 语法，
 * 说明这份文件根本没转成智能文档，必须当作致命错误停止导入（不能默默落一份烂数据）。
 */
export function assertConvertedSmartBlocks(blocks: unknown, fileName: string): void {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    throw new MarkdownImportError(fileName, 0, '转换结果为空，未能生成任何智能文档内容块')
  }
  let checked = 0
  let leaked = 0
  for (const block of blocks.slice(0, 400)) {
    if (!isRecord(block) || block.type === 'codeBlock') continue
    const text = blockPlainText(block)
    if (!text.trim()) continue
    checked += 1
    if (/^(?:#{1,6}\s|```|~~~|\s*[-+*]\s+\S|\s*\d+[.)]\s+\S|\s*\|[^\n]*\|)/.test(text)) {
      leaked += 1
    }
  }
  if (checked >= 3 && leaked / checked > 0.5) {
    throw new MarkdownImportError(
      fileName, 0,
      '转换后仍有大量块保留着 Markdown 标记，无法保证格式完整，已停止导入',
    )
  }
}
