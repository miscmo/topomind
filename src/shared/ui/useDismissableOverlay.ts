/**
 * 浮层关闭契约：**浮层自己负责「点外部 / Esc 关闭」**。
 *
 * 【为什么统一】旧实现把关闭动作散落在打开方的手势处理里（典型：组菜单只在
 * `pointerdown` 命中组的分支里 `setMenu(null)`）。手势有多个提前 return 分支，
 * 任何一条路径漏写，菜单就会留在画布上；新增浮层又各自重写 `mousedown` /
 * `touchstart` / `contextmenu` / `Escape`，行为彼此不一致。
 *
 * 【现状】本 hook 已退化为 `overlayStack.useOverlay` 的薄封装：真正的监听只有一份
 * （输入总线），关闭语义由**栈**统一裁决（只关栈顶、modal 护下层、Esc 一次一层）。
 * 这里保留原有签名，是为了让既有调用方零改动接进来；新浮层请直接用 `useOverlay`。
 *
 * 【为什么不再自己挂 DOM 监听】各自挂监听要求事件能传播到本层，而手势层在
 * window 捕获阶段 `stopPropagation` 之后，挂在 document 的监听就永远收不到 —— 这正是
 * 「组菜单点画布不消失」的根因。订阅总线后，仲裁不再受传播支配。
 *
 * 【为什么用 pointerdown 而不是 contextmenu】
 * 右键打开另一个菜单时，事件顺序是 pointerdown → contextmenu。pointerdown 收掉旧菜单，
 * 随后的 contextmenu 再开新菜单，顺序天然正确；若监听 contextmenu，旧菜单的监听器可能在
 * 新菜单已经打开后才发现「点在旧菜单外」，把新菜单一起关掉。
 *
 * 【为什么用 useEffect 而不是 useLayoutEffect】
 * 打开菜单的当次手势不应被刚挂上的判定当成「点外部」。effect 在事件派发结束后才执行，
 * 所以不会误关刚打开的浮层。
 */
import type { RefObject } from 'react'
import { useOverlay } from './overlayStack.ts'

export interface DismissableOverlayOptions {
  open: boolean
  rootRef: RefObject<HTMLElement | null>
  onDismiss: () => void
  /** 与浮层同属一套交互、但渲染在 root 之外的区域（portal 子菜单 / 面板）。 */
  ownedSelectors?: readonly string[]
  closeOnEscape?: boolean
  closeOnScroll?: boolean
  closeOnResize?: boolean
  /** default true：输入框里的 Esc 让位给控件自己。 */
  ignoreEscapeInEditable?: boolean
  /** 诊断标识，缺省自动生成。 */
  id?: string
}

/**
 * 统一处理浮层的外部按下 / Esc / 滚动 / 窗口缩放关闭。
 * 只做「何时关」，不关心浮层内容、定位与业务动作；判定真源在 `overlayDismissTarget.ts`，
 * 调度真源在 `overlayStack.ts` + `shared/input/inputBus.ts`。
 */
export function useDismissableOverlay({
  open,
  rootRef,
  onDismiss,
  ownedSelectors,
  closeOnEscape = true,
  closeOnScroll = false,
  closeOnResize = false,
  ignoreEscapeInEditable = true,
  id,
}: DismissableOverlayOptions): void {
  useOverlay({
    open,
    rootRef,
    onDismiss,
    id,
    ownedSelectors,
    closeOnEscape,
    closeOnScroll,
    closeOnResize,
    ignoreEscapeInEditable,
  })
}
