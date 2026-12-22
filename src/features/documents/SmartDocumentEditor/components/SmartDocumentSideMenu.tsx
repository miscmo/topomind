import { useLayoutEffect, useMemo, useRef } from 'react'
import { type SideMenuProps, useExtensionState } from '@blocknote/react'
import { useSmartBlockNoteEditor } from '../smartDocumentEditorTypes'
import { SmartDocumentSideMenuExtension } from '../model/smartSideMenuExtension'
import { SIDE_MENU_TEXT_GAP_PX } from '../model/smartSideMenuState'
import { SmartDocumentBlockMenu } from './SmartDocumentBlockMenu'
import { SmartDocumentDragHandleButton } from './SmartDocumentDragHandleButton'

export function SmartDocumentDragHandleMenu({ children }: { children?: React.ReactNode }) {
  return <SmartDocumentBlockMenu mode="edit">{children}</SmartDocumentBlockMenu>
}

// 块编辑按钮（⠿）与正文开头之间的水平缓冲。几何唯一真源在 smartSideMenuState：
// SIDE_MENU_BUTTON_SIZE_PX + SIDE_MENU_TEXT_GAP_PX + 4 = EDITOR_LEFT_GUTTER_PX，
// .bn-container 的 padding-left 引用同一个值，按钮永远落在左槽内不越界。
const SIDE_MENU_TEXT_GAP = SIDE_MENU_TEXT_GAP_PX

/** 只有「文字流」块的侧栏才对齐到第一行文字；图片/文件/表格等块仍贴块顶部，
    否则按钮会跟着 caption（它同样是 .bn-inline-content）跑到图片下方去。 */
const TEXT_FLOW_BLOCK_TYPES = new Set([
  'paragraph',
  'heading',
  'bulletListItem',
  'numberedListItem',
  'checkListItem',
  'quote',
  'toggleListItem',
])

/** 非文本块回退：沿用 BlockNote 默认侧栏槽的高度，按钮落在块顶部往下 15px。 */
const FALLBACK_SLOT_HEIGHT = 30

type LineBox = { top: number; height: number }

/**
 * 取块「第一行文字」的矩形，作为侧栏按钮要对齐的目标。
 * 用 Range 而不是元素矩形：多行段落的元素中心会落在段落中部，而按钮应该贴第一行。
 */
function getBlockFirstLineRect(
  blockElement: HTMLElement | null | undefined,
  blockType: string | undefined,
): LineBox | null {
  if (!blockElement) return null
  if (!blockType || TEXT_FLOW_BLOCK_TYPES.has(blockType)) {
    const inline = blockElement.querySelector('.bn-inline-content')
    if (inline?.firstChild) {
      try {
        const range = document.createRange()
        range.selectNodeContents(inline)
        const first = range.getClientRects()[0]
        if (first && first.height > 0) return { top: first.top, height: first.height }
      } catch {
        // Range 取不到就退回下面的整块矩形
      }
    }
  }
  const rect = blockElement.getBoundingClientRect()
  return { top: rect.top, height: Math.min(rect.height, FALLBACK_SLOT_HEIGHT) }
}

/**
 * 把侧栏按钮垂直对齐到块的「第一行文字」中心。
 *
 * 为什么必须在运行时量：侧栏是 floating-ui **portal 到 body** 的浮层，不在
 * .smart-document-content 子树里，因此拿不到编辑器容器上的字号 / 间距变量，
 * 也无法用 :has() 判断「上一块是不是标题」；而 BlockNote 默认按 data-level 写死
 * .bn-side-menu 的高度（30/108/84/67px，为旧字号阶梯设计），一旦标题间距因
 * 「首块 / 连续标题」收紧，按钮就会相对文字明显偏下（H2→H3 连续时最明显）。
 * 实测是唯一对所有级别、所有场景都成立的做法。
 *
 * 基准取 SideMenuExtension 给的 referencePos.y（浮动层的定位原点，即块的左上角），
 * 而不是菜单自身的矩形：菜单刚挂载那一帧 floating-ui 可能还没落位，量到的
 * getBoundingClientRect 是 0 附近的临时值，会算出上百像素的荒唐偏移。
 */
function useSideMenuVerticalNudge(
  referenceY: number | undefined,
  blockElement: HTMLElement | null | undefined,
  blockType: string | undefined,
  areaRef: React.RefObject<HTMLDivElement | null>,
) {
  useLayoutEffect(() => {
    const area = areaRef.current
    if (!area || referenceY == null) return
    const menu = area.querySelector<HTMLElement>('.bn-side-menu')
    if (!menu) return
    // 先清零再量高度：留着上一次的偏移会把结果累加进去。
    menu.style.marginTop = ''
    const lineRect = getBlockFirstLineRect(blockElement, blockType)
    if (!lineRect) return
    const menuHeight = menu.getBoundingClientRect().height
    const delta = lineRect.top + lineRect.height / 2 - (referenceY + menuHeight / 2)
    if (Math.abs(delta) > 0.5) {
      menu.style.marginTop = `${delta}px`
    }
    // blockElement 每次渲染重新查询，引用稳定；referenceY / blockType 随悬停块变化
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [referenceY, blockElement, blockType])
}

export function SmartDocumentSideMenu(props: SideMenuProps) {
  const editor = useSmartBlockNoteEditor()
  const sideMenuState = useExtensionState(SmartDocumentSideMenuExtension, {
    editor,
    selector: (state) => state ? {
      block: state.block,
      referenceX: state.referencePos.x,
      referenceY: state.referencePos.y,
    } : undefined,
  })
  const block = sideMenuState?.block
  const blockElement = block
    ? editor.domElement?.querySelector<HTMLElement>(
      `[data-node-type="blockContainer"][data-id="${CSS.escape(block.id)}"]`,
    )
    : undefined
  const blockIndent = blockElement && sideMenuState
    ? Math.max(0, blockElement.getBoundingClientRect().x - sideMenuState.referenceX)
    : 0

  // 与 BlockNote SideMenu 相同的数据属性：供样式与诊断按块类型/标题级别/文件块
  // 识别当前侧栏锚定的块。Root 不自带这些属性，改用受控 div 透传。
  const sideMenuAttrs = useMemo(() => {
    if (!block) return undefined
    const blockSpecs = editor.schema.blockSpecs as Record<
      string,
      { implementation?: { meta?: { fileBlockAccept?: unknown } } }
    >
    const fileBlockAccept = Boolean(blockSpecs[block.type]?.implementation?.meta?.fileBlockAccept)
    return {
      'data-block-type': block.type,
      'data-level': block.type === 'heading'
        ? String((block.props as { level?: number } | undefined)?.level ?? 1)
        : undefined,
      'data-url': fileBlockAccept
        ? ((block.props as { url?: string } | undefined)?.url ? 'true' : 'false')
        : undefined,
    } as const
  }, [block, editor.schema.blockSpecs])

  const areaRef = useRef<HTMLDivElement | null>(null)
  useSideMenuVerticalNudge(sideMenuState?.referenceY, blockElement, block?.type, areaRef)

  if (!block) {
    return null
  }

  return (
    <div
      ref={areaRef}
      className="tm-smart-side-menu-hit-area"
      data-smart-document-side-menu
      style={{ paddingRight: `${blockIndent + SIDE_MENU_TEXT_GAP}px` }}
    >
      <div className="bn-side-menu" {...sideMenuAttrs}>
        <SmartDocumentDragHandleButton {...props} dragHandleMenu={SmartDocumentDragHandleMenu} />
      </div>
    </div>
  )
}
