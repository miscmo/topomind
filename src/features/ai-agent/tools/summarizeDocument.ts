/**
 * 文档摘要（document.read 的输出口径）：渲染层工具运行时与主进程 WorkspacePort 共用。
 *
 * 真源只有这一份：主进程经 `electron/agent-runtime.generated.js`
 * （scripts/gen-agent-runtime.mts）复用同一实现，禁止在主进程另写副本。
 * 纯函数、无 React / store / IO 依赖，可被门禁无头打包真跑。
 */
import { ensureStableBlockIds, type BlockNoteBlock } from '@/features/documents/public'

const MAX_DOCUMENT_TEXT = 8000
const MAX_BLOCKS = 200
/** HTML 卡片源码整篇回灌给模型的上限：卡片源码是「原地修改」的唯一输入，不能只给摘要。 */
const MAX_HTMLCARD_SOURCE = 24000

/** 白名单提取文档摘要：绝不把原始载体（可能含 base64 媒体）整包发给模型。 */
export function summarizeDocument(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    return { content: raw.slice(0, MAX_DOCUMENT_TEXT), truncated: raw.length > MAX_DOCUMENT_TEXT, blockCount: 0, blocks: [] }
  }
  if (!raw || typeof raw !== 'object') return { content: '', blockCount: 0, blocks: [] }
  const source = raw as Record<string, unknown>
  // HTML 卡片载荷是整篇源码（html + summary），没有 blocks。旧口径只认 blocks，
  // 于是 document.read 一律返回空正文 —— 模型读不到原文，「原地修改」只能瞎写或放弃。
  if (source.schema === 'topomind.htmlcard-document' || typeof source.html === 'string') {
    const html = typeof source.html === 'string' ? source.html : ''
    const summary = typeof source.summary === 'string' ? source.summary.slice(0, 500) : ''
    return {
      cardKind: 'htmlcard',
      title: typeof source.title === 'string' ? source.title.slice(0, 200) : undefined,
      summary,
      // 原文整篇给模型（截断时明确标注），它必须基于现有源码改写而不是重写。
      html: html.slice(0, MAX_HTMLCARD_SOURCE),
      htmlLength: html.length,
      truncated: html.length > MAX_HTMLCARD_SOURCE,
      // 卡片源码没有可视化编辑器：只读查看 + 整篇覆盖写入（card.html）。
      readOnly: true,
      content: summary,
      blockCount: 0,
      blocks: [],
    }
  }
  // 导入型文档的落盘物只是「引用 JSON」：没有 blocks 正文，载荷也不该进 AI 上下文。
  // 显式标记为只读，避免模型误判成空文档后发起写入（写盘侧还有主进程闸门兜底）。
  if (source.schema === 'topomind.imported-document') {
    return {
      title: typeof source.title === 'string' ? source.title.slice(0, 200) : undefined,
      content: '',
      blockCount: 0,
      blocks: [],
      imported: true,
      readOnly: true,
    }
  }
  const blocksRaw = Array.isArray(source.blocks) ? source.blocks : []
  // 摘要里的 id 必须与 AI 写入时的 base.blocks、编辑器内存里的 id 完全一致；
  // 旧档缺 id 时用同一套确定性补齐，保证模型拿到的 blockId 真的能定位到目标。
  const blocksWithIds = ensureStableBlockIds(blocksRaw as BlockNoteBlock[])
  const blocks = blocksWithIds.slice(0, MAX_BLOCKS).map((block) => {
    if (!block || typeof block !== 'object') return { type: 'unknown', text: '' }
    const item = block as Record<string, unknown>
    const text = typeof item.text === 'string'
      ? item.text
      : typeof item.content === 'string'
        ? item.content
        : Array.isArray(item.content)
          ? item.content.map((part) => (part && typeof part === 'object' ? String((part as Record<string, unknown>).text ?? '') : '')).join('')
          : ''
    return {
      id: typeof item.id === 'string' ? item.id : undefined,
      type: typeof item.type === 'string' ? item.type : 'unknown',
      text: text.slice(0, 1000),
    }
  })
  const content = blocks.map((block) => block.text).filter(Boolean).join('\n').slice(0, MAX_DOCUMENT_TEXT)
  return {
    title: typeof source.title === 'string' ? source.title.slice(0, 200) : undefined,
    content,
    blockCount: blocksRaw.length,
    truncated: blocksRaw.length > MAX_BLOCKS,
    blocks,
  }
}
