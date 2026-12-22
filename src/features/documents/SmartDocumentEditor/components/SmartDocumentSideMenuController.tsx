import { autoUpdate, type ReferenceElement } from '@floating-ui/react'
import { useCallback, useMemo, type FC } from 'react'
import {
  BlockPopover,
  useExtensionState,
  type FloatingUIOptions,
  type SideMenuProps,
} from '@blocknote/react'
import { useSmartBlockNoteEditor } from '../smartDocumentEditorTypes'
import { SmartDocumentSideMenuExtension } from '../model/smartSideMenuExtension'

/**
 * 项目自建的侧栏浮层控制器（替代 @blocknote/react 的 SideMenuController）。
 *
 * 不能沿用内置控制器：它把状态源写死为内置 SideMenuExtension，而该扩展已被
 * `disableExtensions: ['sideMenu']` 停用（不能再让它的 document 级 mousemove
 * 状态机参与判定），任何 useExtensionState(SideMenuExtension) 都会直接抛
 * 「Extension not found」。这里只做「读新扩展状态 → 用 BlockPopover 摆浮层」，
 * 显示/隐藏判定全部在 smartSideMenuExtension 中完成。
 *
 * 浮层仍然挂到 editor.portalElement（BlockNoteView 在 document.body 上创建的
 * `.bn-root` 容器），保留主题变量与 CSS 作用域；显隐/抢占由输入总线的顶层
 * 归属判定负责，不再依赖 `isWithinEditor` 或 z-index 白名单。
 */
export function SmartDocumentSideMenuController(props: {
  sideMenu: FC<SideMenuProps>
  floatingUIOptions?: Partial<FloatingUIOptions>
  portalElement?: HTMLElement | null
}) {
  const editor = useSmartBlockNoteEditor()
  // 只订阅块 id 字符串：pointermove 热路径不会触发 React 重渲染。
  const blockId = useExtensionState(SmartDocumentSideMenuExtension, {
    editor,
    selector: (state) => (state?.show ? state.block.id : undefined),
  })
  const whileElementsMounted = useCallback(
    (reference: ReferenceElement, floating: HTMLElement, update: () => void) => autoUpdate(
      reference,
      floating,
      update,
      {
        ancestorScroll: true,
        ancestorResize: false,
        elementResize: false,
        layoutShift: false,
      },
    ),
    [],
  )
  const floatingUIOptions = useMemo<FloatingUIOptions>(
    () => ({
      ...props.floatingUIOptions,
      // 侧栏显隐是即时跟随指针的，不需要退场动画；duration 0 也能避免关闭瞬间
      // GenericPopover 用 innerHTML 快照把已卸载的命中区/旧菜单残留一帧。
      useTransitionStylesProps: {
        duration: 0,
        ...props.floatingUIOptions?.useTransitionStylesProps,
      },
      useFloatingOptions: {
        open: blockId !== undefined,
        placement: 'left-start',
        whileElementsMounted,
        ...props.floatingUIOptions?.useFloatingOptions,
      },
      useDismissProps: {
        enabled: false,
        ...props.floatingUIOptions?.useDismissProps,
      },
      focusManagerProps: {
        disabled: true,
        ...props.floatingUIOptions?.focusManagerProps,
      },
      elementProps: {
        // 与全局浮层层级对齐：编辑区浮动件（侧栏/行内浮条）统一在
        // --z-editor-float 档，低于标题栏(3000)，不再依赖各弹层互相猜 z-index。
        style: {
          zIndex: 'var(--z-editor-float, 1400)',
        },
        ...props.floatingUIOptions?.elementProps,
      },
    }),
    [props.floatingUIOptions, blockId, whileElementsMounted],
  )
  const SideMenuComponent = props.sideMenu

  return (
    <BlockPopover
      blockId={blockId}
      portalElement={props.portalElement}
      {...floatingUIOptions}
    >
      {blockId !== undefined ? <SideMenuComponent /> : null}
    </BlockPopover>
  )
}
