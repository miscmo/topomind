/**
 * 智能文档块侧栏（拖拽手柄）的几何与指针归属判定——纯函数真源。
 *
 * 【为什么单独拆出来】
 * 旧实现把「鼠标是否在编辑器里」「块在哪个位置」「侧栏是否越界」全部交给 BlockNote
 * 的 SideMenuView：它挂在 document 捕获阶段的 mousemove 上用 `elementsFromPoint`
 * 逐层跳过「非本编辑器」元素再往下找块，等于把任何盖在编辑器上方的浮层都当作透明；
 * 同时 `editor.isWithinEditor(target)` 把整个 portal 容器都算作编辑器内部，块菜单
 * 冻结后更是直接 `return` 不再判断。于是上层浮窗永远挡不住块侧栏。
 *
 * 这里把判定收敛为两条显式规则，供扩展与门禁共用：
 *  1. 顶层层级归属：以真实事件目标（浏览器命中测试结果，已被 pointer-events 过滤）
 *     判定它属于「侧栏自身 / 编辑器表面 / 其它浮层」；属于其它一律视为被抢占。
 *  2. 表面判定：只有可编辑正文本身、或正文的祖先容器（正文底色 / 左侧留白槽）算
 *     编辑器表面；编辑区里的浮层（图片预览、代码工具条等）不是祖先，天然排除。
 */
import type { SmartDocumentBlock, SmartDocumentEditor } from '../smartDocumentEditorTypes'

/** 侧栏按钮边长（与 SmartDocumentEditor.css 的 .bn-button 尺寸一致）。 */
export const SIDE_MENU_BUTTON_SIZE_PX = 26
/** 按钮与正文左缘之间的防误触空白。 */
export const SIDE_MENU_TEXT_GAP_PX = 10
/**
 * 正文左侧留白槽宽度（单一真源）：必须容纳 按钮(26) + 间距(10) 再加一点内缩。
 * SmartDocumentEditor 把它写到 `.smart-document-content` 的 CSS 变量上，
 * `.bn-container` 的 padding-left 只引用这个变量，不再各自写魔法数字。
 */
export const EDITOR_LEFT_GUTTER_PX = SIDE_MENU_BUTTON_SIZE_PX + SIDE_MENU_TEXT_GAP_PX + 4

/**
 * 侧栏状态的块类型：保留 SmartDocumentBlock 的完整形状，同时把 props / content
 * 放宽为可索引读取——块菜单里按类型探测 props.textAlignment / level 等字段时
 * 不必对联合类型逐项收窄（与内置 SideMenuExtension 的松散 Block 行为一致）。
 */
export type SmartSideMenuBlock = SmartDocumentBlock & {
  props?: Record<string, unknown>
  content?: unknown
}

export interface SmartSideMenuState {
  show: boolean
  block: SmartSideMenuBlock
  /** 与 BlockNote 原 SideMenuState 同形：x 为固定操作列（非缩进）的横坐标，y 为块顶。 */
  referencePos: DOMRect
}

export type SideMenuPointerOwner = 'menu' | 'editor' | 'none'

/**
 * 侧栏自身及其展开菜单的稳定标记：命中区用 data 属性，块编辑菜单因为经 Mantine
 * portal 到 body（要真正脱离侧栏浮层的层叠上下文），用自身类名识别。
 * 浮层栈 ownedSelectors 与命中判定共用这一份，避免两边漂移。
 */
export const SIDE_MENU_OWNED_SELECTOR = [
  '[data-smart-document-side-menu]',
  '.tm-smart-block-menu',
  '.tm-smart-block-menu__sub',
].join(', ')

/** 命中测试得到的块节点（blockContainer）与其 id。 */
export interface SideMenuBlockHit {
  node: HTMLElement
  id: string
}

export interface ResolvedSideMenuHit extends SideMenuBlockHit {
  referencePos: DOMRect
}

/**
 * 判定真实事件目标属于哪一类：
 * - `menu`：侧栏命中区 / 展开的块菜单自身（含 transition 快照）；
 * - `editor`：可编辑正文，或正文的祖先表面容器（容器留白、正文底色）；
 * - `none`：其它任何元素（上层浮层、面板、标题栏、编辑区内的预览/工具条浮层等）。
 */
export function classifySideMenuPointerTarget(
  target: Element | null,
  editorRoot: Element | null,
  editable: Element | null,
): SideMenuPointerOwner {
  if (!target) return 'none'
  if (target.closest(SIDE_MENU_OWNED_SELECTOR)) return 'menu'
  if (!editorRoot || !editable) return 'none'
  if (!editorRoot.contains(target)) return 'none'
  if (editable.contains(target)) return 'editor'
  // 正文的祖先容器（.bn-container / .smart-document-content）：点的就是正文底色或
  // 左侧留白槽；编辑区内的浮层（图片预览等）与正文是兄弟关系，不会命中这条。
  if (target.contains(editable)) return 'editor'
  return 'none'
}

function elementsFromPointAt(root: Document | ShadowRoot, x: number, y: number): Element[] {
  const host = root as Document | ShadowRoot
  if (typeof host.elementsFromPoint === 'function') {
    return host.elementsFromPoint(x, y)
  }
  return host.ownerDocument?.elementsFromPoint?.(x, y) ?? []
}

/** 与 BlockNote 的 getDraggableBlockFromElement 等价：向上找最近的 blockContainer。 */
function getDraggableBlockFromElement(
  element: Element,
  editable: HTMLElement,
): SideMenuBlockHit | undefined {
  let current: Element | null = element
  while (
    current
    && current.parentElement
    && current.parentElement !== editable
    && current.getAttribute('data-node-type') !== 'blockContainer'
  ) {
    current = current.parentElement
  }
  if (!current || current.getAttribute('data-node-type') !== 'blockContainer') {
    return undefined
  }
  const id = current.getAttribute('data-id')
  if (!id) return undefined
  return { node: current as HTMLElement, id }
}

function getBlockFromCoords(
  pmView: { root: Document | ShadowRoot },
  editable: HTMLElement,
  coords: { left: number; top: number },
  adjustForColumns: boolean,
): SideMenuBlockHit | undefined {
  const elements = elementsFromPointAt(pmView.root, coords.left, coords.top)
  for (const element of elements) {
    // 指针在左侧留白槽时坐标会被钳进正文，底下可能压着编辑器自己的浮层；
    // 只在正文 DOM 内找块，绝不把正文之外的浮层当作命中内容。
    if (!editable.contains(element)) continue
    if (adjustForColumns) {
      const column = element.closest('[data-node-type="columnList"]')
      if (column) {
        return getBlockFromCoords(
          pmView,
          editable,
          { left: coords.left + 50, top: coords.top },
          false,
        )
      }
    }
    return getDraggableBlockFromElement(element, editable)
  }
  return undefined
}

/**
 * 由指针坐标解析目标块：
 * 把 x 钳进正文块组范围（左槽留白与右侧外沿都能命中对应块），先取参考块，
 * 再用参考块右缘复查一次以命中最内层嵌套块（与 BlockNote 原逻辑一致）。
 */
export function resolveSideMenuHit(
  editor: SmartDocumentEditor,
  editable: HTMLElement,
  x: number,
  y: number,
): ResolvedSideMenuHit | undefined {
  const blockGroup = editable.firstElementChild as HTMLElement | null
  if (!blockGroup) return undefined
  const pmView = editor.prosemirrorView
  if (!pmView) return undefined
  const editorBox = blockGroup.getBoundingClientRect()
  if (editorBox.width <= 0 || editorBox.height <= 0) return undefined
  const clampedX = Math.min(Math.max(editorBox.left + 10, x), editorBox.right - 10)
  const referenceBlock = getBlockFromCoords(pmView, editable, { left: clampedX, top: y }, true)
  if (!referenceBlock) return undefined
  const referenceBox = referenceBlock.node.getBoundingClientRect()
  const block = getBlockFromCoords(
    pmView,
    editable,
    { left: referenceBox.right - 10, top: y },
    false,
  )
  if (!block) return undefined

  const contentBox = block.node.getBoundingClientRect()
  if (contentBox.height <= 0) return undefined
  const column = block.node.closest('[data-node-type="column"]')
  const columnX = column?.firstElementChild?.getBoundingClientRect().x
  const referenceX = columnX ?? editorBox.x
  return {
    node: block.node,
    id: block.id,
    referencePos: new DOMRect(referenceX, contentBox.y, contentBox.width, contentBox.height),
  }
}

/**
 * 锚点仍在正文滚动区上边界以内才允许显示侧栏：
 * 贴顶/滚出顶部的块手柄本来会压到滚动区上方的层级栏；旧实现用 rAF 逐帧量矩形 +
 * 150ms 去抖 + CSS 标记打补丁，现在只在状态更新时做一次几何判断（滚动本身会隐藏）。
 */
export function isSideMenuAnchorWithinScroller(
  blockNode: HTMLElement,
  editable: HTMLElement,
): boolean {
  const scroller = editable.closest<HTMLElement>('.tm-smart-editor-scroll')
  if (!scroller) return true
  const scrollerRect = scroller.getBoundingClientRect()
  const blockRect = blockNode.getBoundingClientRect()
  return blockRect.height > 0 && blockRect.top >= scrollerRect.top - 1
}

/** 正文的编辑表面根：优先项目编辑器容器，回退到可编辑节点的父节点。 */
export function resolveEditorSurfaceRoot(editable: HTMLElement): Element | null {
  return editable.closest('.smart-document-content') ?? editable.parentElement
}
