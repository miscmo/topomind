/**
 * 块拖拽支持（自 BlockNote SideMenuExtension 剥离）：
 * 原生扩展不导出 dragStart / unsetDragImage，而它又把悬停状态机与拖拽/落点处理
 * 绑在同一个 PM 插件视图里。项目要接管悬停判定（见 smartSideMenuExtension），
 * 只能停用内置 sideMenu 扩展，同时把拖拽这一半能力完整迁出来，保证块拖动排序、
 * 多选块拖动、跨列/跨编辑器落点与拖拽预览行为不回退。
 */
import {
  cleanHTMLToMarkdown,
  createExternalHTMLExporter,
  getNodeById,
  getPmSchema,
  nodeToBlock,
} from '@blocknote/core'
import { DOMParser, Fragment, Slice, type Node as PMNode, type ResolvedPos } from '@tiptap/pm/model'
import { NodeSelection, Selection, TextSelection } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import type { SmartDocumentBlock, SmartDocumentEditor } from '../smartDocumentEditorTypes'

const DISTANCE_TO_CONSIDER_EDITOR_BOUNDS = 250

let dragImageElement: Element | undefined

/** 多块拖动选区（与 BlockNote 原实现一致，仅用于拖拽多块）。 */
class MultipleNodeSelection extends Selection {
  nodes: PMNode[]

  constructor($anchor: ResolvedPos, $head: ResolvedPos) {
    super($anchor, $head)
    const parentNode = $anchor.node()
    this.nodes = []
    $anchor.doc.nodesBetween($anchor.pos, $head.pos, (node, _pos, parent) => {
      if (parent !== null && parent.eq(parentNode)) {
        this.nodes.push(node)
        return false
      }
      return
    })
  }

  static create(doc: PMNode, from: number, to = from): MultipleNodeSelection {
    return new MultipleNodeSelection(doc.resolve(from), doc.resolve(to))
  }

  content(): Slice {
    return new Slice(Fragment.from(this.nodes), 0, 0)
  }

  eq(selection: Selection): boolean {
    if (!(selection instanceof MultipleNodeSelection)) return false
    if (this.nodes.length !== selection.nodes.length) return false
    if (this.from !== selection.from || this.to !== selection.to) return false
    for (let i = 0; i < this.nodes.length; i++) {
      if (!this.nodes[i].eq(selection.nodes[i])) return false
    }
    return true
  }

  map(doc: PMNode, mapping: Parameters<Selection['map']>[1]): Selection {
    const fromResult = mapping.mapResult(this.from)
    const toResult = mapping.mapResult(this.to)
    if (toResult.deleted) return Selection.near(doc.resolve(fromResult.pos))
    if (fromResult.deleted) return Selection.near(doc.resolve(toResult.pos))
    return new MultipleNodeSelection(doc.resolve(fromResult.pos), doc.resolve(toResult.pos))
  }

  toJSON(): Record<string, unknown> {
    return { type: 'tm-multiple-node', anchor: this.anchor, head: this.head }
  }
}

// BlockNote 内核在加载时已经用 'multiple-node' 注册了它自己的 MultipleNodeSelection
// （Selection.jsonID 重复注册会直接抛 RangeError，整个编辑器挂载失败）。这份移植类
// 只服务于停用内置 sideMenu 后的拖拽链路，用自己的类型 id 避免与内核冲突。
Selection.jsonID('tm-multiple-node', MultipleNodeSelection)

function fragmentToBlocks(fragment: Fragment): SmartDocumentBlock[] {
  const blocks: SmartDocumentBlock[] = []
  fragment.descendants((node) => {
    const pmSchema = getPmSchema(node)
    if (node.type.name === 'blockContainer' && node.firstChild?.type.name === 'blockGroup') {
      return true
    }
    if (node.type.name === 'columnList' && node.childCount === 1) {
      node.firstChild?.forEach((child) => {
        blocks.push(nodeToBlock(child, pmSchema) as unknown as SmartDocumentBlock)
      })
      return false
    }
    if (node.type.isInGroup('bnBlock')) {
      blocks.push(nodeToBlock(node, pmSchema) as unknown as SmartDocumentBlock)
      return false
    }
    return true
  })
  return blocks
}

function blockPositionsFromSelection(selection: Selection, doc: PMNode) {
  let beforeFirstBlockPos: number
  let afterLastBlockPos: number
  const selectionStartInBlockContent = doc.resolve(selection.from).node().type.spec.group === 'blockContent'
  const selectionEndInBlockContent = doc.resolve(selection.to).node().type.spec.group === 'blockContent'
  const minDepth = Math.min(selection.$anchor.depth, selection.$head.depth)
  if (selectionStartInBlockContent && selectionEndInBlockContent) {
    const startFirstBlockPos = selection.$from.start(minDepth - 1)
    const endLastBlockPos = selection.$to.end(minDepth - 1)
    beforeFirstBlockPos = doc.resolve(startFirstBlockPos - 1).pos
    afterLastBlockPos = doc.resolve(endLastBlockPos + 1).pos
  } else {
    beforeFirstBlockPos = selection.from
    afterLastBlockPos = selection.to
  }
  return { from: beforeFirstBlockPos, to: afterLastBlockPos }
}

function unsetDragImage(rootEl: Document | ShadowRoot) {
  if (dragImageElement === undefined) return
  if (rootEl instanceof ShadowRoot) {
    if (dragImageElement.parentNode === rootEl) rootEl.removeChild(dragImageElement)
  } else if (dragImageElement.parentNode === rootEl.body) {
    rootEl.body.removeChild(dragImageElement)
  }
  dragImageElement = undefined
}

function setDragImage(view: EditorView, from: number, to = from) {
  if (from === to) {
    to += view.state.doc.resolve(from + 1).node().nodeSize
  }
  const parent = view.domAtPos(from).node as Element
  const parentClone = parent.cloneNode(true) as Element
  const getElementIndex = (parentElement: Element, targetElement: Element) =>
    Array.prototype.indexOf.call(parentElement.children, targetElement)
  const firstSelectedBlockIndex = getElementIndex(parent, view.domAtPos(from + 1).node.parentElement!)
  const lastSelectedBlockIndex = getElementIndex(parent, view.domAtPos(to - 1).node.parentElement!)
  for (let i = parent.childElementCount - 1; i >= 0; i--) {
    if (i > lastSelectedBlockIndex || i < firstSelectedBlockIndex) {
      if (parentClone.children[i]) parentClone.removeChild(parentClone.children[i])
    }
  }
  unsetDragImage(view.root)
  dragImageElement = parentClone
  const embeddedDocs = dragImageElement.querySelectorAll('iframe, embed, object')
  embeddedDocs.forEach((el) => el.parentElement?.removeChild(el))
  const classes = view.dom.className.split(' ')
  const inheritedClasses = classes
    .filter((className) => className !== 'ProseMirror' && className !== 'bn-root' && className !== 'bn-editor')
    .join(' ')
  dragImageElement.className = `${dragImageElement.className} bn-drag-preview ${inheritedClasses}`
  if (view.root instanceof ShadowRoot) {
    view.root.appendChild(dragImageElement)
  } else {
    view.root.body.appendChild(dragImageElement)
  }
}

export interface SmartSideMenuDragApi {
  blockDragStart(
    event: { dataTransfer: DataTransfer | null; clientY: number },
    block: SmartDocumentBlock,
  ): void
  blockDragEnd(): void
}

export interface SmartSideMenuDragHandlers extends SmartSideMenuDragApi {
  attach(root: Document | ShadowRoot): void
  detach(root: Document | ShadowRoot): void
}

/**
 * 创建某个编辑器实例的拖拽处理器。悬停状态机已由 smartSideMenuExtension 接管，
 * 这里只保留「拖拽开始写选区/剪贴板/预览」与「落点/拖拽结束」的 DOM 事件处理。
 */
export function createSmartSideMenuDrag(
  editor: SmartDocumentEditor,
  pmView: EditorView,
): SmartSideMenuDragHandlers {
  let isDragOrigin = false

  const dispatchSyntheticEvent = (event: DragEvent) => {
    const evt = new Event(event.type as 'dragover', event) as Event & {
      clientX: number
      clientY: number
      dataTransfer: DataTransfer | null
      synthetic: boolean
    }
    const dropPointBoundingBox = (pmView.dom.firstChild as HTMLElement).getBoundingClientRect()
    evt.clientX = Math.min(
      Math.max(event.clientX, dropPointBoundingBox.left),
      dropPointBoundingBox.left + dropPointBoundingBox.width,
    )
    evt.clientY = Math.min(
      Math.max(event.clientY, dropPointBoundingBox.top),
      dropPointBoundingBox.top + dropPointBoundingBox.height,
    )
    evt.dataTransfer = event.dataTransfer
    evt.preventDefault = () => event.preventDefault()
    evt.synthetic = true
    pmView.dom.dispatchEvent(evt)
  }

  const closeDropCursor = () => {
    const evt = new Event('dragleave', { bubbles: false }) as Event & { synthetic?: boolean }
    evt.synthetic = true
    pmView.dom.dispatchEvent(evt)
  }

  const findClosestEditorElement = (coords: { clientX: number; clientY: number }) => {
    const editors = Array.from(pmView.root.querySelectorAll<HTMLElement>('.bn-editor'))
    if (editors.length === 0) return null
    let closestEditor = editors[0]
    let minDistance = Number.MAX_VALUE
    editors.forEach((editorEl) => {
      const group = editorEl.querySelector<HTMLElement>('.bn-block-group')
      if (!group) return
      const rect = group.getBoundingClientRect()
      const distanceX = coords.clientX < rect.left
        ? rect.left - coords.clientX
        : coords.clientX > rect.right
          ? coords.clientX - rect.right
          : 0
      const distanceY = coords.clientY < rect.top
        ? rect.top - coords.clientY
        : coords.clientY > rect.bottom
          ? coords.clientY - rect.bottom
          : 0
      const distance = Math.sqrt(distanceX * distanceX + distanceY * distanceY)
      if (distance < minDistance) {
        minDistance = distance
        closestEditor = editorEl
      }
    })
    return { element: closestEditor, distance: minDistance }
  }

  const getDragEventContext = (event: DragEvent) => {
    const isBlockNoteDrag = pmView.dragging !== null
      || isDragOrigin
      || Boolean(event.dataTransfer?.types.includes('blocknote/html'))
      || (event.target instanceof Node && pmView.dom.contains(event.target))
    if (!isBlockNoteDrag) return undefined
    const textContentIsBeingDragged = !event.dataTransfer?.types.includes('blocknote/html') && Boolean(pmView.dragging)
    const sideMenuIsBeingDragged = isDragOrigin
    const dragOrigin = textContentIsBeingDragged || sideMenuIsBeingDragged
    const closestEditor = findClosestEditorElement(event)
    if (!closestEditor || closestEditor.distance > DISTANCE_TO_CONSIDER_EDITOR_BOUNDS) {
      return undefined
    }
    const isDropPoint = closestEditor.element === pmView.dom
    const isDropWithinEditorBounds = isDropPoint && closestEditor.distance === 0
    if (!isDropPoint && !dragOrigin) return undefined
    return { isDropPoint, isDropWithinEditorBounds, isDragOrigin: dragOrigin }
  }

  const onDragStart = (event: DragEvent) => {
    const html = event.dataTransfer?.getData('blocknote/html')
    if (!html || pmView.dragging) return
    const element = document.createElement('div')
    element.innerHTML = html
    const parser = DOMParser.fromSchema(pmView.state.schema)
    const node = parser.parse(element, {
      topNode: pmView.state.schema.nodes.blockGroup.create(),
    })
    pmView.dragging = { slice: new Slice(node.content, 0, 0), move: true }
  }

  const onDragOver = (event: DragEvent) => {
    if ((event as Event & { synthetic?: boolean }).synthetic) return
    const isBlockNoteDrag = pmView.dragging !== null
      || isDragOrigin
      || Boolean(event.dataTransfer?.types.includes('blocknote/html'))
      || (event.target instanceof Node && pmView.dom.contains(event.target))
    if (!isBlockNoteDrag) return
    const dragEventContext = getDragEventContext(event)
    if (!dragEventContext || !dragEventContext.isDropPoint) {
      closeDropCursor()
      return
    }
    if (!dragEventContext.isDropWithinEditorBounds) {
      dispatchSyntheticEvent(event)
    }
  }

  const onDrop = (event: DragEvent) => {
    if ((event as Event & { synthetic?: boolean }).synthetic) return
    const isBlockNoteDrag = pmView.dragging !== null
      || isDragOrigin
      || Boolean(event.dataTransfer?.types.includes('blocknote/html'))
      || (event.target instanceof Node && pmView.dom.contains(event.target))
    if (!isBlockNoteDrag) return
    const context = getDragEventContext(event)
    if (!context) {
      closeDropCursor()
      return
    }
    const { isDropPoint, isDropWithinEditorBounds, isDragOrigin: dragOrigin } = context
    if (!isDropWithinEditorBounds && isDropPoint) {
      dispatchSyntheticEvent(event)
    }
    if (isDropPoint) {
      if (pmView.dragging) return
      pmView.dispatch(
        pmView.state.tr.setSelection(
          TextSelection.create(
            pmView.state.tr.doc,
            pmView.state.tr.selection.anchor,
          ),
        ),
      )
      return
    }
    if (dragOrigin) {
      setTimeout(() => pmView.dispatch(pmView.state.tr.deleteSelection()), 0)
    }
  }

  const onDragEnd = (event: DragEvent) => {
    if ((event as Event & { synthetic?: boolean }).synthetic) return
    pmView.dragging = null
  }

  const dragStart = (
    event: { dataTransfer: DataTransfer | null; clientY: number },
    block: SmartDocumentBlock,
  ) => {
    if (!event.dataTransfer) return
    if (editor.headless) return
    const posInfo = getNodeById(block.id, pmView.state.doc)
    if (!posInfo) throw new Error(`Block with ID ${block.id} not found`)
    const pos = posInfo.posBeforeNode
    const selection = pmView.state.selection
    const doc = pmView.state.doc
    const { from, to } = blockPositionsFromSelection(selection, doc)
    const draggedBlockInSelection = from <= pos && pos < to
    const multipleBlocksSelected = selection.$anchor.node() !== selection.$head.node()
      || selection instanceof MultipleNodeSelection
    if (draggedBlockInSelection && multipleBlocksSelected) {
      pmView.dispatch(pmView.state.tr.setSelection(MultipleNodeSelection.create(doc, from, to)))
      setDragImage(pmView, from, to)
    } else {
      pmView.dispatch(pmView.state.tr.setSelection(NodeSelection.create(doc, pos)))
      setDragImage(pmView, pos)
    }
    const selectedSlice = pmView.state.selection.content()
    const clipboardHTML = pmView.serializeForClipboard(selectedSlice).dom.innerHTML
    const externalHTMLExporter = createExternalHTMLExporter(editor.pmSchema, editor)
    const blocks = fragmentToBlocks(selectedSlice.content)
    const externalHTML = externalHTMLExporter.exportBlocks(blocks, {})
    const plainText = cleanHTMLToMarkdown(externalHTML)
    event.dataTransfer.clearData()
    event.dataTransfer.setData('blocknote/html', clipboardHTML)
    event.dataTransfer.setData('text/html', externalHTML)
    event.dataTransfer.setData('text/plain', plainText)
    event.dataTransfer.effectAllowed = 'move'
    if (dragImageElement) event.dataTransfer.setDragImage(dragImageElement, 0, 0)
  }

  return {
    attach(root) {
      root.addEventListener('dragstart', onDragStart as EventListener)
      root.addEventListener('dragover', onDragOver as EventListener)
      root.addEventListener('drop', onDrop as EventListener, true)
      root.addEventListener('dragend', onDragEnd as EventListener, true)
    },
    detach(root) {
      root.removeEventListener('dragstart', onDragStart as EventListener)
      root.removeEventListener('dragover', onDragOver as EventListener)
      root.removeEventListener('drop', onDrop as EventListener, true)
      root.removeEventListener('dragend', onDragEnd as EventListener, true)
    },
    blockDragStart(event, block) {
      isDragOrigin = true
      dragStart(event, block)
    },
    blockDragEnd() {
      unsetDragImage(pmView.root)
      isDragOrigin = false
      editor.blur()
    },
  }
}
