/**
 * 智能文档专属块侧栏扩展（替代 BlockNote 内置 SideMenuExtension 的悬停状态机）。
 *
 * 【为什么必须替换而不是继续打补丁】
 * 内置 SideMenuView 在 document 捕获阶段监听 mousemove，用 elementsFromPoint 跳过
 * 「非本编辑器」元素继续往下找块（注释直接写“probably a ui overlay”），所以任何
 * 盖在编辑器上方的浮窗都挡不住它；`menuFrozen` 又让块菜单展开期间完全免疫外部
 * 变化；`isWithinEditor` 还把整个 portal（工具条/斜杠菜单等）都当内部区域。这些
 * 都是「指针归属没有单一判据」的表现，症状级隐藏/白名单只会越补越漏。
 *
 * 这里的结构：
 *  - **唯一指针入口**：`subscribeInput` 从输入总线（全应用唯一 window 捕获监听）
 *    接收 pointermove / click / keydown / scroll，不再直接挂 document 监听；
 *  - **顶层归属判定**（smartSideMenuState.classifySideMenuPointerTarget）：用浏览器
 *    命中测试得到的真实 target 判定归属，上层浮窗天然抢占，不依赖任何 z-index
 *    或选择器白名单；
 *  - **自身浮层栈登记**：显示期间注册进 overlayStack，点外部统一由浮层栈关闭；
 *  - **拖拽能力迁出**（smartSideMenuDrag）：保持块拖动排序/多选拖动/跨列落点。
 *
 * 与内置扩展保持同形的 store 状态（show / block / referencePos）与同名的控制方法
 * （freezeMenu / unfreezeMenu / blockDragStart / blockDragEnd），上层组件只换来源。
 */
import { createExtension, createStore } from '@blocknote/core'
import { Plugin, PluginKey, type EditorState } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import { subscribeInput } from '../../../../shared/input/inputBus'
import { registerOverlay } from '../../../../shared/ui/overlayStack'
import { createSmartSideMenuDrag, type SmartSideMenuDragHandlers } from './smartSideMenuDrag'
import {
  classifySideMenuPointerTarget,
  isSideMenuAnchorWithinScroller,
  resolveEditorSurfaceRoot,
  resolveSideMenuHit,
  SIDE_MENU_OWNED_SELECTOR,
  type SmartSideMenuState,
} from './smartSideMenuState'
import type { SmartDocumentEditor } from '../smartDocumentEditorTypes'

export const smartSideMenuPluginKey = new PluginKey('SmartDocumentSideMenuPlugin')

export const SmartDocumentSideMenuExtension = createExtension(({ editor: rawEditor }) => {
  const editor = rawEditor as unknown as SmartDocumentEditor
  const store = createStore<SmartSideMenuState | undefined>(undefined)

  let state: SmartSideMenuState | undefined
  /** 块编辑菜单（拖拽手柄下拉）展开期间保持侧栏锚定当前块，不随悬停切换。 */
  let frozen = false
  let lastPointer: { x: number; y: number } | null = null
  let dragHandlers: SmartSideMenuDragHandlers | null = null
  let overlayCleanup: (() => void) | null = null

  const ensureOverlay = () => {
    if (overlayCleanup) return
    overlayCleanup = registerOverlay({
      id: 'smart-document-side-menu',
      getRoot: () => {
        if (editor.headless) return null
        return editor.portalElement?.querySelector('.tm-smart-side-menu-popover') ?? null
      },
      ownedSelectors: [SIDE_MENU_OWNED_SELECTOR],
      onDismiss: () => dismiss(),
      closeOnEscape: false,
      closeOnScroll: false,
      closeOnResize: false,
    })
  }

  const releaseOverlay = () => {
    if (!overlayCleanup) return
    const cleanup = overlayCleanup
    overlayCleanup = null
    // 浮层栈可能正在 dismissOutside 循环里调用 onDismiss：同步 splice 会让循环
    // 索引越出缩短后的数组（读到 undefined）。退订推迟到当前事件派发结束之后。
    queueMicrotask(cleanup)
  }

  const publish = (next: SmartSideMenuState | undefined) => {
    state = next
    if (next) {
      ensureOverlay()
    } else {
      releaseOverlay()
    }
    store.setState(next ? { ...next } : undefined)
  }

  function dismiss() {
    frozen = false
    lastPointer = null
    if (state) publish(undefined)
  }

  const updateFromPoint = (x: number, y: number, editable: HTMLElement) => {
    if (!editor.isEditable) {
      dismiss()
      return
    }
    const hit = resolveSideMenuHit(editor, editable, x, y)
    if (!hit) {
      if (state) publish(undefined)
      return
    }
    if (state && state.show && state.block.id === hit.id && !frozen) {
      // 同一块的移动不重发状态，避免每个 pointermove 都触发 React 重渲染。
      return
    }
    if (!isSideMenuAnchorWithinScroller(hit.node, editable)) {
      if (state) publish(undefined)
      return
    }
    const block = editor.getBlock(hit.id)
    if (!block) {
      if (state) publish(undefined)
      return
    }
    publish({
      show: true,
      block: block as unknown as SmartSideMenuState['block'],
      referencePos: hit.referencePos,
    })
  }

  return {
    key: 'tmSmartDocumentSideMenu',
    store,
    prosemirrorPlugins: [
      new Plugin({
        key: smartSideMenuPluginKey,
        view: (pmView) => {
          const editable = pmView.dom as HTMLElement
          const surfaceRoot = resolveEditorSurfaceRoot(editable)
          const drag = createSmartSideMenuDrag(editor, pmView)
          dragHandlers = drag
          drag.attach(pmView.root)

          const unsubscribers: Array<() => void> = []

          unsubscribers.push(subscribeInput<PointerEvent>({
            id: 'smart-document-side-menu:pointermove',
            types: ['pointermove'],
            phase: 'observer',
            handle: (ctx) => {
              // 块编辑菜单展开期间侧栏锚定当前块：指针移出编辑器也不收起，
              // 由点击外部 / 菜单关闭（unfreezeMenu）统一收起。
              if (frozen) return
              const target = ctx.target
              const owner = classifySideMenuPointerTarget(target, surfaceRoot, editable)
              if (owner === 'menu') return
              if (owner !== 'editor' || !editor.isEditable) {
                if (state) dismiss()
                lastPointer = null
                return
              }
              const event = ctx.event
              lastPointer = { x: event.clientX, y: event.clientY }
              updateFromPoint(event.clientX, event.clientY, editable)
            },
          }))

          unsubscribers.push(subscribeInput({
            id: 'smart-document-side-menu:click',
            types: ['click'],
            phase: 'observer',
            handle: (ctx) => {
              if (!state) return
              const owner = classifySideMenuPointerTarget(ctx.target, surfaceRoot, editable)
              if (owner === 'menu') return
              dismiss()
            },
          }))

          unsubscribers.push(subscribeInput<KeyboardEvent>({
            id: 'smart-document-side-menu:keydown',
            types: ['keydown'],
            phase: 'observer',
            handle: () => {
              // 菜单冻结期间的按键（含 Esc / 方向键）交给 Mantine 菜单自己处理。
              if (!state || frozen) return
              dismiss()
            },
          }))

          unsubscribers.push(subscribeInput({
            id: 'smart-document-side-menu:scroll',
            types: ['scroll'],
            phase: 'observer',
            handle: () => {
              // 冻结（块菜单展开）时保持锚定，由 floating-ui 的 autoUpdate 跟随滚动；
              // 未冻结时滚动立刻收起，避免悬空按钮停在旧位置。
              if (!state || frozen) return
              dismiss()
            },
          }))

          return {
            update(view: EditorView, prevState: EditorState) {
              if (!prevState.doc.eq(view.state.doc) || !state || frozen || !lastPointer) return
              updateFromPoint(lastPointer.x, lastPointer.y, view.dom as HTMLElement)
            },
            destroy() {
              for (const unsubscribe of unsubscribers) unsubscribe()
              drag.detach(pmView.root)
              if (dragHandlers === drag) dragHandlers = null
              dragHandlers = null
              frozen = false
              if (state) publish(undefined)
              lastPointer = null
            },
          }
        },
      }),
    ],

    blockDragStart(
      event: { dataTransfer: DataTransfer | null; clientY: number },
      block: SmartSideMenuState['block'],
    ) {
      dragHandlers?.blockDragStart(event, block)
    },

    blockDragEnd() {
      dragHandlers?.blockDragEnd()
    },

    /** 冻结侧栏：块编辑菜单展开期间锚定当前块，不随悬停切换/隐藏。 */
    freezeMenu() {
      frozen = true
    },

    /** 解冻并收起：块编辑菜单关闭后不再保留侧栏。 */
    unfreezeMenu() {
      dismiss()
    },

    hideMenuIfNotFrozen() {
      if (frozen) return
      dismiss()
    },
  } as const
})
