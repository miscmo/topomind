import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { lightDefaultTheme, darkDefaultTheme } from '@blocknote/mantine'
import { useCreateBlockNote } from '@blocknote/react'
import { zh as defaultEditorDictionary } from '@blocknote/core/locales'
import { multiColumnDropCursor, locales as multiColumnLocales } from '@blocknote/xl-multi-column'
import { useThemeStore, isDarkTheme } from '../../../../stores/themeStore'
import { useGraphUiStore } from '../../../../stores/graphUiStore'
import { createDefaultBlockNoteBlocks, withSmartDocumentUpdatedAt } from '../smartDocumentTypes'
import { buildPastedImageHtml, getClipboardMarkdownImage, getCodeBlockPlainTextFromHtml, getCodeBlockPlainTextPaste, getEditorTopInset, getSmartDocumentOutlineAndStats, getStandaloneCodeBlockPasteHtml, getUploadedFileUrl, isSameSmartDocumentStats, isSameSmartDocumentToc } from '../smartDocumentUtils'
import { containsMarkdownFence } from '../fenceNormalize'
import { inlineMathInputRuleExtension, mathBlockShortcutExtension, quoteEnterExtension } from '../mathSupport'
import { docLinkInputRuleExtension } from '../docLinkSupport'
import { containsMathDelimiters, containsMarkdownDelimiters, convertMixedHtmlToHtml, convertMarkdownWithMathToHtml, getMarkdownTablePasteSource, hasMeaningfulHtmlStructure, stripClipboardHtmlNoise } from '../mathPaste'
import { smartDocumentSchema } from '../smartDocumentSchema'
import { currentBlockHighlightExtension } from '../currentBlockHighlightExtension'
import { blockLastModifiedExtension } from '../blockLastModifiedExtension'
import { editorDestroyFastPathExtension } from '../editorDestroyFastPathExtension'
import { SmartDocumentSideMenuExtension } from './smartSideMenuExtension'
import { resolveBlockLastModified } from '../blockLastModifiedTime'
import { emitEditorLinkClick, shouldInterceptLink } from '../editorLinkInterceptor'
import type { SmartDocumentEditorProps } from '../types'
import type { SmartDocumentBlock, SmartDocumentEditor } from '../smartDocumentEditorTypes'
import type { TocItem } from '../../types/workspaceTypes'
import type { SmartDocumentDerivedBlockCache } from '../smartDocumentUtils'
import { resolveEditorFontFamily } from '../../../../domain/style/styleDefaults'
import type { DefaultEditorStyle } from '../../../../domain/style/styleTypes'
import { useStorage } from '../../../../core/storage'
import { logger } from '../../../../core/logger'
import { normalizeEditorLayout, type EditorLayout } from '../editorLayout'
import {
  computeHeadingNumbers,
  isSameHeadingNumbers,
  normalizeHeadingNumbering,
  type HeadingNumberingConfig,
} from '../headingNumbering'

/**
 * 读取「当前选中块」的最后修改时间。
 * 优先用 getSelection()（对图片等节点块选区同样有效），失败再退回文本光标位置；
 * 都没有（例如刚失焦、空文档）时返回 null。
 */
function readCurrentBlockLastModified(editor: SmartDocumentEditor): number | null {
  let block: SmartDocumentBlock | null | undefined
  try {
    block = editor.getSelection()?.blocks?.[0] ?? null
  } catch {
    block = null
  }
  if (!block) {
    try {
      block = editor.getTextCursorPosition()?.block ?? null
    } catch {
      block = null
    }
  }
  if (!block) {
    return null
  }
  return resolveBlockLastModified((block.props as Record<string, unknown> | undefined)?.lastModified)
}

type SelectionInfo = Parameters<NonNullable<SmartDocumentEditorProps['onSelectionChange']>>[0]

/** 从 BlockNote 块里取纯文本短片段，只给模型理解上下文，绝不作为定位依据。 */
function readBlockExcerpt(block: SmartDocumentBlock): string {
  const content = (block as unknown as Record<string, unknown>)?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (!part || typeof part !== 'object') return ''
      const text = (part as Record<string, unknown>).text
      return typeof text === 'string' ? text : ''
    }).join('')
  }
  const text = (block as unknown as Record<string, unknown>)?.text
  return typeof text === 'string' ? text : ''
}

/**
 * 读取当前选区 / 光标所在块 id。多选块取全部，否则退回光标块，
 * 这样「拖选一段文字」和「光标停在某个块里」都能成为 AI 的可寻址目标。
 */
function readEditorSelection(editor: SmartDocumentEditor): SelectionInfo {
  let blocks: SmartDocumentBlock[] = []
  let hasTextSelection = false
  try {
    const selected = editor.getSelection()?.blocks
    if (selected?.length) blocks = selected as SmartDocumentBlock[]
    hasTextSelection = editor.prosemirrorState?.selection?.empty === false
  } catch {
    blocks = []
  }
  if (!blocks.length) {
    try {
      const block = editor.getTextCursorPosition()?.block
      if (block) blocks = [block as SmartDocumentBlock]
    } catch {
      blocks = []
    }
  }
  const ids: string[] = []
  for (const block of blocks) {
    const id = (block as unknown as Record<string, unknown>)?.id
    if (typeof id !== 'string' || !id || ids.includes(id)) continue
    ids.push(id)
    if (ids.length >= 40) break
  }
  const excerpt = blocks.map(readBlockExcerpt).join('\n').trim().slice(0, 400)
  return { blockIds: ids, excerpt, hasTextSelection }
}

export function useSmartDocumentEditorModel({
  value,
  onChange,
  onTocChange,
  onWordCountChange,
  onBlockLastModifiedChange,
  onSelectionChange,
  onTocItemClickReady,
  uploadFile,
  importRemoteImage,
  resolveFileUrl,
}: SmartDocumentEditorProps) {
  const theme = useThemeStore((state) => state.theme)
  const defaultEditorStyle = useGraphUiStore((state) => state.defaultEditorStyle)
  const resolvedFontFamily = useMemo(() => resolveEditorFontFamily(defaultEditorStyle.fontFamily), [defaultEditorStyle.fontFamily])
  const storage = useStorage()
  // 版面滑杆拖动期间只存这份预览（改 CSS 变量），松手才写 store + 落盘。
  const [layoutPreview, setLayoutPreview] = useState<EditorLayout | null>(null)
  // 文档级编号配置。旧文档没有该字段时归一化成「关闭」，不影响既有内容。
  const headingNumbering = useMemo(() => normalizeHeadingNumbering(value.numbering), [value.numbering])
  const headingNumberingRef = useRef(headingNumbering)
  const valueRef = useRef(value)
  const onChangeRef = useRef(onChange)
  const onTocChangeRef = useRef(onTocChange)
  const onWordCountChangeRef = useRef(onWordCountChange)
  const onBlockLastModifiedChangeRef = useRef(onBlockLastModifiedChange)
  const onSelectionChangeRef = useRef(onSelectionChange)
  const onTocItemClickReadyRef = useRef(onTocItemClickReady)
  const editorSessionActiveRef = useRef(true)

  // 回调读取的最新 props 镜像：在提交后的 layout 阶段同步（早于任何用户事件与 passive effect）。
  useLayoutEffect(() => {
    headingNumberingRef.current = headingNumbering
  }, [headingNumbering])
  useLayoutEffect(() => {
    valueRef.current = value
    onChangeRef.current = onChange
    onTocChangeRef.current = onTocChange
    onWordCountChangeRef.current = onWordCountChange
    onBlockLastModifiedChangeRef.current = onBlockLastModifiedChange
    onSelectionChangeRef.current = onSelectionChange
    onTocItemClickReadyRef.current = onTocItemClickReady
  }, [
    value,
    onChange,
    onTocChange,
    onWordCountChange,
    onBlockLastModifiedChange,
    onSelectionChange,
    onTocItemClickReady,
  ])

  useEffect(() => {
    editorSessionActiveRef.current = true
    return () => {
      editorSessionActiveRef.current = false
    }
  }, [])

  const initialContent = useMemo(() => {
    // If the document has no blocks at all (new document), let BlockNote use its default empty paragraph
    // instead of forcing a heading or any other structure.
    const blocks = createDefaultBlockNoteBlocks(value.blocks)
    return blocks.length > 0 ? blocks : undefined
    // Only compute once on mount; value.blocks is intentionally not a dependency
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const editor = useCreateBlockNote({
    schema: smartDocumentSchema,
    // xl-multi-column 的 slash 菜单项会读取 editor.dictionary.multi_column，
    // 但 withMultiColumn 不会自动把多语言字典并入编辑器字典（useCreateBlockNote
    // 也不会像 <BlockNote> 组件那样做 locale/dict 合并）。必须手动把中文
    // 词典（@blocknote/core/locales 的 zh）与多栏中文词典合并后通过 dictionary
    // 传入，否则会在创建时抛 "Multi-column dictionary not found" 导致编辑器整体渲染失败。
    dictionary: {
      ...defaultEditorDictionary,
      multi_column: multiColumnLocales.zh,
    },
    // 启用多栏拖放指示：拖动块到另一块侧边时显示垂直光标，落成一排（分栏）。
    dropCursor: multiColumnDropCursor,
    initialContent,
    uploadFile,
    resolveFileUrl,
    pasteHandler: ({ event, editor, defaultPasteHandler }) => {
      const clipboardData = event.clipboardData
      if (!clipboardData) {
        return defaultPasteHandler()
      }

      // 应用内复制：BlockNote 会把 ProseMirror 的内部 slice 写进自定义 MIME
      // `blocknote/html`。默认处理器优先消费它，能原样还原块类型与属性
      // （包括待办块 checkListItem 的 checked 状态）。绝不能把这份 HTML
      // 交给下面的 DOMPurify / 未知标签转义链：待办块的
      // `<input type="checkbox">` 会被当成非 HTML 标签转义成字面文本，
      // 复选框丢失、待办退化成普通段落。
      // 系统剪贴板若丢掉自定义 MIME，下面的 checkbox 放行逻辑继续兜底。
      if (clipboardData.types.includes('blocknote/html')) {
        return defaultPasteHandler()
      }

      const hasHtml = clipboardData.types.includes('text/html')
      const hasExplicitMarkdown = clipboardData.types.includes('text/markdown')
      const isVsCode = clipboardData.types.includes('vscode-editor-data')
      
      const html = hasHtml ? clipboardData.getData('text/html') : ''
      const markdown = hasExplicitMarkdown ? clipboardData.getData('text/markdown') : ''
      const plainText = clipboardData.getData('text/plain')

      // Keep BlockNote's code-block paste invariant when overriding its default
      // handler: code nodes accept literal text only. Sending clipboard HTML
      // through DOM parsing would interpret source such as <Component> or
      // <xxx>...</xxx> as markup and strip it before it reaches the code block.
      // Detect a code-block context with several signals: a whole-block
      // NodeSelection, both selection ends inside a `code` node, or the cursor
      // block being a codeBlock. Relying only on the parent-node spec fails when
      // the block is selected as a node or when the resolved parent is not the
      // code node, which is what let <xxx> slip through to HTML parsing.
      const isSelectionInCodeBlock =
        editor.transact(
          (transaction) => {
            const selection = transaction.selection as unknown as {
              node?: { type: { spec: { code?: boolean } } }
              $from: { parent: { type: { spec: { code?: boolean } } } }
              $to: { parent: { type: { spec: { code?: boolean } } } }
            }
            if (selection.node?.type.spec.code === true) return true
            return (
              selection.$from.parent.type.spec.code === true &&
              selection.$to.parent.type.spec.code === true
            )
          },
        ) ||
        editor.getTextCursorPosition().block.type === 'codeBlock' ||
        (event.target instanceof HTMLElement &&
          !!event.target.closest('[data-content-type="codeBlock"]'))
      const codeBlockPlainText = getCodeBlockPlainTextPaste(isSelectionInCodeBlock, plainText)
      if (codeBlockPlainText !== undefined) {
        editor.pasteText(codeBlockPlainText)
        return true
      }

      // Fall back when the source exposes no text/plain (e.g. code copied
      // from certain web pages / rich-text apps). Prefer the raw text/markdown
      // payload when present: there angle brackets are literal, so <xxx> and
      // 1<<i survive without any HTML interpretation.
      if (isSelectionInCodeBlock && markdown.length > 0) {
        editor.pasteText(markdown)
        return true
      }

      // Last resort: recover literal text from the HTML textContent (entities
      // like &lt;xxx&gt; are decoded by the DOM parser) instead of feeding the
      // raw HTML through pasteHTML where <xxx> would be stripped as markup.
      if (isSelectionInCodeBlock && html.length > 0) {
        const codeBlockHtmlText = getCodeBlockPlainTextFromHtml(html)
        if (codeBlockHtmlText.length > 0) {
          editor.pasteText(codeBlockHtmlText)
          return true
        }
      }

      // text/plain itself contains a code fence (including the 4+ space
      // indentation produced when a fenced block is nested under a list item):
      // parse it as Markdown FIRST. normalizeFenceIndentation() will lift the
      // nested fence to a top-level block before markdown-it runs. Limiting
      // this check to 0-3 spaces bypassed that normalization when both the
      // opening and closing fences were indented.
      if (containsMarkdownFence(plainText)) {
        editor.pasteHTML(convertMarkdownWithMathToHtml(plainText))
        return true
      }

      // 外部粘贴的 Markdown 表格源码（AI 回答的「复制 markdown」、md 文件、
      // VSCode / 网页里选中的源码）：这类剪贴板常只有 text/plain，或
      // text/html 只是 <pre>/<p>/<span> 包着的源码、没有真正的 <table>。
      // 默认处理器不认管道表格，会把 `| --- | --- |` 原样写进文档；独立
      // <pre> 保护分支也会把它做成代码块，所以必须排在那条分支之前。
      // HTML 自带渲染表格时返回 null，继续走富文本路径以保留列宽等结构。
      const markdownTableSource = getMarkdownTablePasteSource(markdown, plainText, html)
      if (markdownTableSource) {
        editor.pasteHTML(convertMarkdownWithMathToHtml(markdownTableSource))
        return true
      }

      // A standalone <pre> pasted OUTSIDE a code block should still create a
      // codeBlock with literal angle brackets intact. Do not take over mixed
      // rich text or inline <code>: replacing those payloads with one <pre>
      // would discard headings/paragraphs or promote inline code to a block.
      if (hasHtml) {
        const codeBlockHtml = getStandaloneCodeBlockPasteHtml(html)
        if (codeBlockHtml.length > 0) {
          editor.pasteHTML(codeBlockHtml)
          return true
        }
      }

      // Tencent Docs and similar editors expose the original image URL in
      // text/plain as Markdown, but rendering that remote URL directly is
      // blocked by our CSP and would leave the document dependent on a
      // third-party CDN. Import it through the main process, which validates
      // and downloads the image into this document's _attach/ directory.
      const clipboardImage = getClipboardMarkdownImage(plainText)
      if (clipboardImage && importRemoteImage) {
        void importRemoteImage(clipboardImage.url)
          .then((result) => {
            if (!editorSessionActiveRef.current) return
            const attachmentUrl = getUploadedFileUrl(result)
            if (!attachmentUrl) throw new Error('图片已下载，但未返回附件引用')
            editor.pasteHTML(buildPastedImageHtml(attachmentUrl, clipboardImage.alt))
          })
          .catch((error) => {
            if (!editorSessionActiveRef.current) return
            logger.warn('SmartDocumentEditor', 'Failed to paste remote clipboard image', error)
            // Do not insert the CSP-blocked external URL on failure. Preserve
            // the source as visible text so the user can retry or save it.
            editor.pasteText(plainText)
          })
        return true
      }

      const hasMath = containsMathDelimiters(plainText) || containsMathDelimiters(markdown)
      const hasMarkdown = containsMarkdownDelimiters(plainText) || containsMarkdownDelimiters(markdown)

      // 1. 显式 Markdown 格式 (如从 Typora、Obsidian 等专门 MD 编辑器复制)
      if (hasExplicitMarkdown && (hasMath || hasMarkdown)) {
        editor.pasteHTML(convertMarkdownWithMathToHtml(markdown))
        return true
      }

      // 2. 从代码编辑器 (如 VSCode) 复制，带有一层无用的代码高亮 HTML 外壳
      // 此时我们剥离 HTML，直接将纯文本作为 Markdown 解析
      if (isVsCode && (hasMath || hasMarkdown)) {
        editor.pasteHTML(convertMarkdownWithMathToHtml(plainText))
        return true
      }

      // 3. 常规富文本 (如网页、Word、Excel 等)
      // 优先信任并保留 HTML 格式，防止丢失图片、表格和排版。同时扫描并转换其中的数学公式和夹杂的 Markdown 语法。
      if (hasHtml) {
        // Tencent Docs / WeChat copies wrap inline-only text in a full
        // <html><body> document plus <sc-clipboard> metadata; the real content
        // is duplicated in text/plain. Prefer that clean text whenever the
        // HTML carries no real structure (even without markdown delimiters):
        // convertMixedHtmlToHtml would run inline-markdown replacement on the
        // text and misread lone `*` as italics (e.g. "100W * 50 B"). When
        // text/plain itself carries the wrapper noise, strip it first.
        if (!hasMeaningfulHtmlStructure(html)) {
          const cleanPlain = /<html[\s>]/i.test(plainText) || /<sc-clipboard\b/i.test(plainText)
            ? stripClipboardHtmlNoise(plainText)
            : plainText
          if (cleanPlain.length > 0) {
            editor.pasteHTML(convertMarkdownWithMathToHtml(cleanPlain))
            return true
          }
        }

        // 使用混合模式解析，处理 HTML 内部的 Markdown 和公式，修复残缺的代码块等
        editor.pasteHTML(convertMixedHtmlToHtml(html))
        return true
      }

      // 4. 纯文本情况 (如记事本、Ctrl+Shift+V 无格式粘贴)
      if (hasMath || hasMarkdown) {
        editor.pasteHTML(convertMarkdownWithMathToHtml(plainText))
        return true
      }

      return defaultPasteHandler()
    },
    // 用项目自管的侧栏扩展替换 BlockNote 内置 sideMenu：内置实现挂在 document
    // 捕获阶段监听 mousemove 且用 elementsFromPoint 穿透上层浮层找块，是块菜单
    // 穿透浮窗的根因（详见 model/smartSideMenuExtension.ts）。拖拽能力随扩展迁出。
    disableExtensions: ['sideMenu'],
    extensions: [
      SmartDocumentSideMenuExtension(),
      mathBlockShortcutExtension(),
      currentBlockHighlightExtension(),
      quoteEnterExtension(),
      blockLastModifiedExtension(),
      editorDestroyFastPathExtension(),
    ],
    _tiptapOptions: {
      // `[[` 触发文档双链选择器；与行内公式输入规则并列，互不干扰。
      extensions: [inlineMathInputRuleExtension, docLinkInputRuleExtension],
    },
    // 链接点击：默认 BlockNote 在可编辑模式下会直接 window.open 跳转。
    // 通过 links.onClick 钩子在跳转前拦截，转交给编辑器组件弹出“打开/复制”菜单。
    // 返回 true 表示已处理，BlockNote 不再执行默认跳转。
    links: {
      onClick: (event: MouseEvent) => {
        const target = event.target
        if (!(target instanceof Element)) return false
        const anchor = target.closest('a[href]')
        if (!anchor) return false
        const href = anchor.getAttribute('href') ?? ''
        // 与 editorRoot 的 DOM 捕获兜底用同一套判定：不该拦截的链接不能被
        // 「return true = 已处理」吞掉，否则页内锚点 / 内部协议链接点了没反应。
        if (!shouldInterceptLink(href)) return false
        event.preventDefault()
        const rect = anchor.getBoundingClientRect()
        emitEditorLinkClick({ href, rect })
        return true
      },
    },
  })

  const updateStatsAndTocRef = useRef<number | null>(null)
  const idleUpdateStatsAndTocRef = useRef<number | null>(null)
  const lastPublishedTocRef = useRef<TocItem[] | null>(null)
  const lastPublishedStatsRef = useRef<{ characters: number; words: number; blocks: number } | null>(null)
  const derivedBlockCacheRef = useRef<SmartDocumentDerivedBlockCache>(new Map())
  // 标题编号（blockId → 显示文本）。正文的 ::before 规则与右侧目录共用这一份结果。
  const [headingNumbers, setHeadingNumbers] = useState<Record<string, string>>({})

  const clearScheduledStatsAndToc = useCallback(() => {
    if (updateStatsAndTocRef.current !== null) {
      window.clearTimeout(updateStatsAndTocRef.current)
      updateStatsAndTocRef.current = null
    }

    if (idleUpdateStatsAndTocRef.current !== null) {
      const idleWindow = window as Window & {
        cancelIdleCallback?: (handle: number) => void
      }
      if (typeof idleWindow.cancelIdleCallback === 'function') {
        idleWindow.cancelIdleCallback(idleUpdateStatsAndTocRef.current)
      } else {
        window.clearTimeout(idleUpdateStatsAndTocRef.current)
      }
      idleUpdateStatsAndTocRef.current = null
    }
  }, [])

  const updateStatsAndToc = useCallback((isImmediate = false) => {
    clearScheduledStatsAndToc()

    const runDerivedCalculation = () => {
      const { toc, stats } = getSmartDocumentOutlineAndStats(
        editor,
        derivedBlockCacheRef.current,
      )

      // 编号与目录同批计算、同源发布：正文不会比目录更新，也不会出现两边序号不一致。
      const numberingConfig = headingNumberingRef.current
      const nextHeadingNumbers = computeHeadingNumbers(toc, numberingConfig)
      setHeadingNumbers((previous) => (
        isSameHeadingNumbers(previous, nextHeadingNumbers) ? previous : nextHeadingNumbers
      ))
      const numberedToc = numberingConfig.enabled
        ? toc.map((item) => (
          nextHeadingNumbers[item.id] ? { ...item, number: nextHeadingNumbers[item.id] } : item
        ))
        : toc

      if (!isSameSmartDocumentToc(lastPublishedTocRef.current, numberedToc)) {
        lastPublishedTocRef.current = numberedToc
        onTocChangeRef.current?.(numberedToc)
      }

      if (!isSameSmartDocumentStats(lastPublishedStatsRef.current, stats)) {
        lastPublishedStatsRef.current = stats
        onWordCountChangeRef.current?.(stats)
      }
    }

    const scheduleDerivedCalculation = () => {
      const idleWindow = window as Window & {
        requestIdleCallback?: (
          callback: () => void,
          options?: { timeout: number }
        ) => number
      }

      if (typeof idleWindow.requestIdleCallback === 'function') {
        idleUpdateStatsAndTocRef.current = idleWindow.requestIdleCallback(() => {
          idleUpdateStatsAndTocRef.current = null
          runDerivedCalculation()
        }, { timeout: 300 })
        return
      }

      idleUpdateStatsAndTocRef.current = window.setTimeout(() => {
        idleUpdateStatsAndTocRef.current = null
        runDerivedCalculation()
      }, 0)
    }

    updateStatsAndTocRef.current = window.setTimeout(
      scheduleDerivedCalculation,
      isImmediate ? 0 : 700
    )
  }, [clearScheduledStatsAndToc, editor])

  const lastDocumentRef = useRef<SmartDocumentEditor['document'] | null>(null)

  const handleChange = useCallback(() => {
    const currentValue = valueRef.current
    const currentDoc = editor.document

    // BlockNote emits change notifications for the same document snapshot in
    // some compound operations. Reference equality is a cheap and sufficient
    // guard here; defer structural comparison to the save/session layer.
    if (currentDoc === lastDocumentRef.current) return
    lastDocumentRef.current = currentDoc

    const nextValue = withSmartDocumentUpdatedAt({
      ...currentValue,
      blocks: currentDoc,
    })
    // SmartDocumentEditor 的 memo 会跳过正文编辑引起的重渲染，valueRef 若不在这里同步，
    // 之后点「标题编号」开关就会把旧 blocks 写回父组件、丢掉刚输入的内容。
    valueRef.current = nextValue
    onChangeRef.current(nextValue)
    updateStatsAndToc(false)
  }, [editor, updateStatsAndToc])

  // 找到标题所在、真正可滚动的祖先容器（即 scroll-spy 监听的那个 overflow 容器），
  // 这样点击跳转与滚动联动操作的是同一个容器，二者算出的 active id 才能一致。
  const findScrollParent = (node: HTMLElement): HTMLElement | null => {
    let el: HTMLElement | null = node
    while (el) {
      const style = getComputedStyle(el)
      const overflowY = style.overflowY
      if ((overflowY === 'auto' || overflowY === 'scroll') && el.scrollHeight > el.clientHeight) {
        return el
      }
      el = el.parentElement
    }
    return null
  }

  const handleTocItemClick = useCallback((item: TocItem) => {
    // 设置光标位置（编辑上下文），失败不致命
    try {
      editor.setTextCursorPosition(item.id, 'start')
    } catch {
      /* 光标定位失败不影响跳转滚动 */
    }

    // 直接把标题块对齐到滚动容器的内容区顶部：与 scroll-spy 的阈值线（容器 paddingTop 处）
    // 完全一致，点击后滚动联动算出的 active id 即为此项，不会回退到上一个标题。
    // 直接设置 scrollTop 比 scrollIntoView 更可靠——后者可能滚动到错误的祖先容器，
    // 导致 scroll-spy 监听的容器没动、判定不一致。
    let tries = 0
    const scrollToHeading = () => {
      const root = editor.domElement
      const el = root?.querySelector<HTMLElement>(`[data-id="${CSS.escape(item.id)}"]`)
      if (!el) {
        // dom 尚未挂载或元素未就绪：下一帧重试，最多约 20 帧
        if (tries++ < 20) requestAnimationFrame(scrollToHeading)
        return
      }
      const scroller = findScrollParent(el)
      if (scroller) {
        const scRect = scroller.getBoundingClientRect()
        const elRect = el.getBoundingClientRect()
        // 顶部留白在 .bn-editor（24px），滚动容器自身 paddingTop 是 0。按后者算会
        // 把首块标题顶到容器上沿，吃掉留白并让字顶看起来被裁；这个 scrollTop 还会被
        // 「记住阅读位置」持久化，之后每次打开都复现。两处统一取编辑器顶部留白。
        const padTop = getEditorTopInset(root)
        const targetTop = Math.max(0, scroller.scrollTop + (elRect.top - scRect.top) - padTop)
        scroller.scrollTo({ top: targetTop, behavior: 'auto' })
      }
      // 找不到可滚容器时不兜底调用 scrollIntoView：它会滚动祖先链上的任何容器
      // （html/body、图谱页、内容区），导致整页漂移且无法滚回。宁可不动。
    }
    requestAnimationFrame(scrollToHeading)

    try {
      editor.focus()
    } catch {
      /* focus 失败不影响跳转滚动 */
    }
  }, [editor])

  useEffect(() => {
    updateStatsAndToc(true)
    onTocItemClickReadyRef.current?.(handleTocItemClick)
    return () => {
      clearScheduledStatsAndToc()
      onTocItemClickReadyRef.current?.(null)
    }
  }, [clearScheduledStatsAndToc, editor, handleTocItemClick, updateStatsAndToc])

  // 改编号设置时立即重算：派生块缓存的 key 只含 content/type/level，不含编号配置，
  // 不主动触发的话开关要等到下一次正文编辑才生效。
  useEffect(() => {
    updateStatsAndToc(true)
  }, [headingNumbering.enabled, headingNumbering.style, headingNumbering.depth, updateStatsAndToc])

  /** 工具栏写入口：只改文档级配置，不动 blocks，因此不进 BlockNote 撤销栈、不重建编辑器。 */
  const updateNumbering = useCallback((patch: Partial<HeadingNumberingConfig>) => {
    const current = valueRef.current
    onChangeRef.current({
      ...current,
      numbering: normalizeHeadingNumbering({ ...current.numbering, ...patch }),
    })
  }, [])

  /**
   * 版面配置的「一次提交」入口：全局配置，走 graphUiStore + writeConfig。
   * 拖动期间由 setLayoutPreview 走纯 CSS 预览，绝不能每帧调用本函数（writeConfig 无 debounce，
   * 每帧写盘会卡；且每帧 set store 会让所有订阅者重渲染）。
   */
  const commitEditorLayout = useCallback((draft: EditorLayout) => {
    const next = normalizeEditorLayout(draft)
    const patch = {
      contentWidth: next.maxWidth,
      contentMarginRatio: next.marginRatio,
    }
    const current = useGraphUiStore.getState().defaultEditorStyle
    useGraphUiStore.getState().setDefaultEditorStyle(patch)
    void storage.writeConfig({ defaultEditorStyle: { ...current, ...patch } })
      .catch((e) => { logger.warn('SmartDocumentEditor', '[editor-layout] 保存版面配置失败', e) })
    setLayoutPreview(null)
  }, [storage])

  /**
   * 顶部工具栏「样式」浮层的一次提交入口：写全局 defaultEditorStyle。
   * 与 commitEditorLayout 共用 graphUiStore + writeConfig，不另建存储链路。
   * 预设会完整覆盖（含 contentWidth / contentMarginRatio），所以顺手清掉拖动预览，
   * 避免残留的预览值盖住刚提交的版面。
   */
  const commitEditorStyle = useCallback((patch: Partial<DefaultEditorStyle>) => {
    const current = useGraphUiStore.getState().defaultEditorStyle
    useGraphUiStore.getState().setDefaultEditorStyle(patch)
    void storage.writeConfig({ defaultEditorStyle: { ...current, ...patch } })
      .catch((e) => { logger.warn('SmartDocumentEditor', '[editor-style] 保存编辑器样式失败', e) })
    setLayoutPreview(null)
  }, [storage])

  // 当前选中块的「最后修改时间」：随光标移动 / 文档变化同步给底部状态栏展示。
  // 只从块属性里读取、不做任何 DOM 操作，因此不会干扰编辑、光标与输入法。
  useEffect(() => {
    let lastPublished: number | null | undefined
    let lastSelectionKey = ''

    const publish = () => {
      const next = readCurrentBlockLastModified(editor)
      // 值没变就不上抛，避免无谓的父组件更新
      if (next !== lastPublished) {
        lastPublished = next
        onBlockLastModifiedChangeRef.current?.(next)
      }
      // 选中态通道：光标 / 选区块 id 上抛给 aiSelectionStore，
      // 让 AI 能凭 blockId 精确定位，而不是靠标题或位置猜。
      const selection = readEditorSelection(editor)
      const key = `${selection.blockIds.join(',')}|${selection.hasTextSelection}|${selection.excerpt}`
      if (key !== lastSelectionKey) {
        lastSelectionKey = key
        onSelectionChangeRef.current?.(selection)
      }
    }

    publish()
    const unsubscribeSelection = editor.onSelectionChange(publish)
    const unsubscribeChange = editor.onChange(publish)
    return () => {
      unsubscribeSelection?.()
      unsubscribeChange?.()
      // 不在这里回传空选中：切文档时旧实例的 cleanup 会覆盖新实例刚上抛的值，
      // 文档级清空统一由 aiSelectionStore.setActiveDocument 负责。
      onBlockLastModifiedChangeRef.current?.(null)
    }
  }, [editor])

  const customTheme = useMemo(() => {
    const baseTheme = isDarkTheme(theme) ? darkDefaultTheme : lightDefaultTheme
    
    // 强制使用透明背景，文本颜色交由外部 CSS 变量控制，以确保深色模式下清晰可见
    const backgroundColor = 'transparent'

    return {
      ...baseTheme,
      fontFamily: resolvedFontFamily,
      colors: {
        ...baseTheme.colors,
        editor: {
          ...baseTheme.colors.editor,
          background: backgroundColor,
        }
      }
    }
  }, [theme, resolvedFontFamily])

  return {
    editor,
    handleChange,
    customTheme,
    defaultEditorStyle,
    headingNumbering,
    headingNumbers,
    updateNumbering,
    layoutPreview,
    setLayoutPreview,
    commitEditorLayout,
    commitEditorStyle,
  }
}
