/**
 * Markdown → 智能文档 blocks。
 *
 * 目标：和「新建一篇智能文档，再把 md 源码复制粘贴进去」得到完全一样的结构。
 * 因此这里**不自己写 Markdown 解析器**，而是复用粘贴链路的两段真源：
 *   1) convertMarkdownWithMathToHtml() —— 项目粘贴处理器在识别到 markdown 时
 *      调用的同一个 md→HTML 函数（含公式、表格、围栏缩进、未知 HTML 标签转义）；
 *   2) BlockNoteEditor.tryParseHTMLToBlocks() —— editor.pasteHTML() 内部第一步
 *      用的同一个 HTML→blocks 解析器，schema 就是智能文档真实使用的 schema。
 *
 * 解析用一个不挂载 DOM 的单例 editor：BlockNoteEditor.create({ element: null })
 * 只用来拿 pmSchema 与解析器，不渲染、不接 UI、不占文档列表。
 */
import { BlockNoteEditor } from '@blocknote/core'
import { smartDocumentSchema } from '../SmartDocumentEditor/smartDocumentSchema'
import { convertMarkdownWithMathToHtml } from '../SmartDocumentEditor/mathPaste'
import { ensureStableBlockIds, type BlockNoteBlock } from '../SmartDocumentEditor/smartDocumentTypes'
import { assertConvertedSmartBlocks, MarkdownImportError, validateMarkdownSource } from './markdownImportValidation'

function createParserEditor() {
  return BlockNoteEditor.create({ schema: smartDocumentSchema })
}

type MarkdownParserEditor = ReturnType<typeof createParserEditor>

let parserEditor: MarkdownParserEditor | null = null

function getParserEditor(): MarkdownParserEditor {
  if (!parserEditor) parserEditor = createParserEditor()
  return parserEditor
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 把（已通过校验 / 兼容规范化的）Markdown 转成可直接落盘的 BlockNote blocks。
 * 任何一步失败都抛 MarkdownImportError，由调用方停止整批导入并提示报错。
 */
export function convertMarkdownToSmartBlocks(markdown: string, fileName: string): BlockNoteBlock[] {
  let html: string
  try {
    html = convertMarkdownWithMathToHtml(markdown)
  } catch (error) {
    throw new MarkdownImportError(fileName, 0, `Markdown 语法解析失败：${errorMessage(error)}`)
  }
  if (!html.trim()) {
    throw new MarkdownImportError(fileName, 0, 'Markdown 未能生成任何可转换的内容')
  }

  let blocks: BlockNoteBlock[]
  try {
    blocks = getParserEditor().tryParseHTMLToBlocks(html) as unknown as BlockNoteBlock[]
  } catch (error) {
    throw new MarkdownImportError(fileName, 0, `转换为智能文档格式失败：${errorMessage(error)}`)
  }
  assertConvertedSmartBlocks(blocks, fileName)
  // 落盘前补齐稳定块 id：与编辑器读入 / AI 写入用的是同一套补齐规则。
  return ensureStableBlockIds(blocks)
}

/**
 * 真机验证探针：GUI 夹具直接在页面里跑「校验 + 转换」，断言生成的块类型，
 * 不依赖原生文件选择框。只读纯函数入口，不触碰任何文档数据。
 */
if (typeof window !== 'undefined') {
  const target = window as unknown as Record<string, unknown>
  target.__tmMarkdownImportProbe = {
    validate: validateMarkdownSource,
    convert: convertMarkdownToSmartBlocks,
  }
}
