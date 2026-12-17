/**
 * 浮层栈：所有「点外部 / Esc / 滚动 / 缩放关闭」的唯一收口。
 *
 * 【为什么不是每个浮层各自挂监听】
 * 各自挂监听要求「事件能传播到我这一层」。手势层在 window 捕获阶段 `stopPropagation`
 * 之后，挂在 document 的浮层监听就永远收不到 —— 组右键菜单点画布不消失就是这个结构
 * 问题的实例。浮层栈改为订阅**输入总线**（唯一 window 捕获监听，同节点上的
 * `stopPropagation` 饿不死它），关闭判定因此不再受任何手势层支配。
 *
 * 【栈语义】
 *  - 按下落在某层内部（root 子树或 ownedSelectors）⇒ 该层及其下所有层都保留；
 *  - 从栈顶往下关掉所有「点在它外面」的层，直到遇到「拥有该目标」或 `modal` 边界；
 *  - `modal: true` 的层护住自己与下层（对话框自带 backdrop，栈不替它做外部关闭）；
 *  - Esc 一次只关栈顶一层（与「先收菜单、再按一次才退出组模态」的历史契约一致）；
 *  - 栈顶是 modal 时，Esc 只消费不关闭 —— 交给对话框自己的 Esc 处理。
 *
 * 判定仍然复用零依赖纯函数 `overlayDismissTarget.ts`，门禁可直接在 Node 里跑用例。
 */
import { useEffect, useRef, type RefObject } from 'react'
import { subscribeInput, type InputContext } from '../input/inputBus.ts'
import { isEditableEventTarget, isOverlayOwnedTarget } from './overlayDismissTarget.ts'

const NO_OWNED_SELECTORS: readonly string[] = []

export interface OverlayRegistration {
  /** 诊断标识；出现在 `ctx.consume()` 的 reason 里。 */
  id: string
  getRoot: () => Element | null
  ownedSelectors?: readonly string[]
  onDismiss: () => void
  /** 模态层：外部按下 / Esc / 滚动都不关它，也不许穿透到它下面的层。 */
  modal?: boolean
  /** 缺省 true；false = 这一层不吃 Esc（也不让 Esc 穿透到下层）。 */
  closeOnEscape?: boolean
  /** 缺省 true：输入框里的 Esc 让位给控件。 */
  ignoreEscapeInEditable?: boolean
  closeOnScroll?: boolean
  closeOnResize?: boolean
}

const stack: OverlayRegistration[] = []
let installed = false

function owns(reg: OverlayRegistration, target: EventTarget | null): boolean {
  return isOverlayOwnedTarget(target, reg.getRoot(), reg.ownedSelectors ?? NO_OWNED_SELECTORS)
}

function dismiss(reg: OverlayRegistration): void {
  reg.onDismiss()
}

/**
 * 自栈顶往下关掉所有「目标在它外面」的层；遇到拥有该目标的层或 modal 边界即停。
 * 点画布 / 节点时**不 consume**：关掉菜单之后，这一下仍然要正常作用于画布。
 */
function dismissOutside(target: EventTarget | null): void {
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    const reg = stack[i]
    if (owns(reg, target)) return
    if (reg.modal) return
    dismiss(reg)
  }
}

function onPointerDown(ctx: InputContext): void {
  if (stack.length === 0) return
  dismissOutside(ctx.event.target)
}

/**
 * 【跨源 iframe 缺口】指针落进跨源 iframe（HTML 卡片 / Excalidraw）时，宿主文档
 * **收不到任何 pointerdown** —— 事件发生在 iframe 自己的文档里。于是在卡片内部点击
 * 永远关不掉宿主上的浮层。唯一可靠的信号是焦点：宿主 document 的 `focusin` 与
 * `window blur` 会告诉我们「焦点进了哪个 iframe」（跨源 iframe 的 React onFocus
 * 不触发，所以必须用 document 级 focusin + activeElement 判定）。
 */
function onFocusShift(): void {
  if (stack.length === 0) return
  if (typeof document === 'undefined') return
  const active = document.activeElement
  // 焦点仍在宿主文档内 ⇒ 普通 pointerdown 已经覆盖，这里什么都不做（也不误关）。
  if (!(active instanceof HTMLIFrameElement)) return
  dismissOutside(active)
}

function onKeyDown(ctx: InputContext): void {
  if (stack.length === 0) return
  const event = ctx.event as KeyboardEvent
  if (event.key !== 'Escape') return
  const top = stack[stack.length - 1]
  // 模态层自己处理 Esc（对话框有自己的关闭契约），这里只消费，不替它关。
  if (top.modal) {
    ctx.consume(`overlay-modal:${top.id}`)
    return
  }
  if (top.closeOnEscape === false) return
  if ((top.ignoreEscapeInEditable ?? true) && isEditableEventTarget(event.target)) return
  ctx.requestPreventDefault()
  ctx.consume(`overlay:${top.id}`)
  dismiss(top)
}

function onViewportChange(kind: 'scroll' | 'resize'): void {
  if (stack.length === 0) return
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    const reg = stack[i]
    if (reg.modal) return
    if (kind === 'scroll' ? reg.closeOnScroll : reg.closeOnResize) dismiss(reg)
  }
}

function ensureInstalled(): void {
  if (installed) return
  installed = true
  subscribeInput({ id: 'overlay-stack:pointerdown', types: ['pointerdown'], phase: 'overlay', handle: onPointerDown })
  subscribeInput({ id: 'overlay-stack:keydown', types: ['keydown'], phase: 'overlay', handle: onKeyDown })
  subscribeInput({
    id: 'overlay-stack:scroll', types: ['scroll'], phase: 'overlay',
    handle: () => onViewportChange('scroll'),
  })
  subscribeInput({
    id: 'overlay-stack:resize', types: ['resize'], phase: 'overlay',
    handle: () => onViewportChange('resize'),
  })
  // 跨源 iframe 内的点击宿主收不到 pointerdown：靠焦点迁移补上这一路。
  subscribeInput({
    id: 'overlay-stack:iframe-focus', types: ['focusin', 'windowblur'], phase: 'overlay',
    handle: () => onFocusShift(),
  })
}

/** 注册一层浮层（后注册的在栈顶）。返回退订函数。 */
export function registerOverlay(reg: OverlayRegistration): () => void {
  ensureInstalled()
  stack.push(reg)
  return () => {
    const index = stack.indexOf(reg)
    if (index >= 0) stack.splice(index, 1)
  }
}

/** 诊断 / 门禁用：当前栈（栈顶在数组末尾）。 */
export function getOverlayStack(): readonly OverlayRegistration[] {
  return stack.slice()
}

export function resetOverlayStackForTest(): void {
  stack.length = 0
  installed = false
}

export interface UseOverlayOptions {
  open: boolean
  rootRef: RefObject<HTMLElement | null>
  onDismiss: () => void
  id?: string
  ownedSelectors?: readonly string[]
  modal?: boolean
  closeOnEscape?: boolean
  closeOnScroll?: boolean
  closeOnResize?: boolean
  ignoreEscapeInEditable?: boolean
}

let overlaySeq = 0

/**
 * React 入口：挂载期间把自己注册进浮层栈。
 *
 * 用 `useEffect` 而不是 `useLayoutEffect`：打开浮层的那一次按下不应被刚挂上的判定
 * 当成「点外部」，effect 在事件派发结束后才执行。
 */
export function useOverlay({
  open,
  rootRef,
  onDismiss,
  id,
  ownedSelectors = NO_OWNED_SELECTORS,
  modal = false,
  closeOnEscape = true,
  closeOnScroll = false,
  closeOnResize = false,
  ignoreEscapeInEditable = true,
}: UseOverlayOptions): void {
  // 回调与白名单走 ref：调用方传内联箭头 / 字面量数组不会让注册反复重建。
  // 赋值放 effect 而不是渲染期（渲染期写 ref 会让 React 的并发语义失效）。
  const onDismissRef = useRef(onDismiss)
  const ownedSelectorsRef = useRef(ownedSelectors)
  useEffect(() => {
    onDismissRef.current = onDismiss
    ownedSelectorsRef.current = ownedSelectors
  })
  const idRef = useRef(id ?? `overlay-${overlaySeq++}`)

  useEffect(() => {
    if (!open) return
    return registerOverlay({
      id: idRef.current,
      getRoot: () => rootRef.current,
      ownedSelectors: ownedSelectorsRef.current,
      onDismiss: () => onDismissRef.current(),
      modal,
      closeOnEscape,
      closeOnScroll,
      closeOnResize,
      ignoreEscapeInEditable,
    })
  }, [open, rootRef, modal, closeOnEscape, closeOnScroll, closeOnResize, ignoreEscapeInEditable])
}
